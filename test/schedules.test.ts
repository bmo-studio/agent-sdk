import { beforeEach, describe, expect, it } from "vitest";
import { echoAgent } from "../examples/echo/agent.js";
import { defineAgent, NOTHING_TO_REPORT, type ScheduleDefinition } from "../src/index.js";
import { callTool, createHarness, nodeSqliteStore, reply, scriptedModel, type Harness, type ScriptedModel } from "../src/testing/index.js";

const channel = echoAgent.access.channels[0]!;
const weekly: ScheduleDefinition = {
  key: "weekly-echo",
  name: "Weekly echo",
  cron: "0 9 * * 1",
  channel,
  prompt: "Echo what needs a plan.",
  tools: ["echo", "write_note"],
  quiet: true,
};

function opsAgent(definitions: ScheduleDefinition[] = [weekly]) {
  return defineAgent({
    ...echoAgent,
    schedules: { enabled: true, tools: ["echo", "big_list", "write_note"], timezone: "Asia/Ho_Chi_Minh", maxRunsPerDay: 2, definitions },
  });
}

// 2026-01-05 is a Monday; 09:00 in Ho Chi Minh City is 02:00 UTC.
const MONDAY_9 = Date.UTC(2026, 0, 5, 2);
const WEEK = 7 * 24 * 3600_000;

let model: ScriptedModel;
let h: Harness;

async function setup(agent = opsAgent(), store = nodeSqliteStore()) {
  model = scriptedModel();
  h = await createHarness({ agent, model, store });
  await h.start();
  return store;
}

beforeEach(async () => {
  await setup();
});

describe("scheduled runs", () => {
  it("creates a code schedule and runs it at its cron time with only auto tools", async () => {
    await h.tick();
    const [view] = await h.runtime.schedules.list();
    expect(view).toMatchObject({ id: "code:weekly-echo", source: "code", cron: "0 9 * * 1", timezone: "Asia/Ho_Chi_Minh", editable: false, expiresAt: null });
    expect(view!.nextRunAt).toBe(new Date(MONDAY_9).toISOString());

    model.push((request) => {
      expect(request.tools.map((t) => t.name)).toEqual(["echo"]);
      expect(request.system).toContain(NOTHING_TO_REPORT);
      expect(JSON.stringify(request.messages)).toContain('Scheduled run \\"Weekly echo\\"');
      expect(request.system).toContain(`<task>\n${weekly.prompt}\n</task>`);
      expect(JSON.stringify(request.messages)).not.toContain(weekly.prompt);
      expect(request.system).toMatch(/now Monday,? 5 January 2026.{1,5}09:00 \(Asia\/Ho_Chi_Minh; 2026-01-05T02:00:00\.000Z\)/);
      return reply("Issue #12 needs a plan.");
    });
    h.clock.set(MONDAY_9 - 60_000);
    await h.tick();
    expect(model.requests).toHaveLength(0);
    await h.tick(60_000);
    const posted = h.discord.botMessages().at(-1)!;
    expect(posted).toMatchObject({ channel_id: channel, content: "Issue #12 needs a plan." });

    const runs = await h.runtime.schedules.runs("code:weekly-echo");
    expect(runs).toMatchObject([{ status: "posted", trigger: "cron", detail: "Issue #12 needs a plan." }]);
    const after = await h.runtime.schedules.get("code:weekly-echo");
    expect(after).toMatchObject({ lastStatus: "posted", nextRunAt: new Date(MONDAY_9 + WEEK).toISOString() });
  });

  it.each([`${NOTHING_TO_REPORT}.`, `\`${NOTHING_TO_REPORT}\``, `**${NOTHING_TO_REPORT}**`, `\`\`\`\n${NOTHING_TO_REPORT}\n\`\`\``])("posts nothing when a quiet run answers %j", async (answer) => {
    await h.tick();
    model.push(reply(answer));
    h.clock.set(MONDAY_9);
    const before = h.discord.botMessages().length;
    await h.tick();
    expect(h.discord.botMessages()).toHaveLength(before);
    expect((await h.runtime.schedules.runs("code:weekly-echo"))[0]).toMatchObject({ status: "quiet" });
    expect((await h.audit()).at(-1)).toMatchObject({ kind: "reply", data: { quiet: true } });
  });

  it("posts a quiet run's report that mentions the marker", async () => {
    await h.tick();
    model.push(reply(`Issue #12 needs a plan, so not ${NOTHING_TO_REPORT}.`));
    h.clock.set(MONDAY_9);
    await h.tick();
    expect((await h.runtime.schedules.runs("code:weekly-echo"))[0]).toMatchObject({ status: "posted" });
  });

  it("skips missed runs instead of catching up", async () => {
    await h.tick();
    model.push(reply("late"));
    h.clock.set(MONDAY_9 + 3 * WEEK + 3600_000);
    await h.tick();
    expect(model.requests).toHaveLength(1);
    expect((await h.runtime.schedules.get("code:weekly-echo")).nextRunAt).toBe(new Date(MONDAY_9 + 4 * WEEK).toISOString());
  });

  it("follows the definitions on the next deploy and keeps a pause", async () => {
    const store = nodeSqliteStore();
    await setup(opsAgent([weekly, { ...weekly, key: "daily", name: "Daily", cron: "0 8 * * *" }]), store);
    await h.tick();
    await h.runtime.schedules.setEnabled("code:weekly-echo", false, "ops");

    await setup(opsAgent([{ ...weekly, prompt: "A new prompt.", cron: "0 10 * * 1" }]), store);
    await h.tick();
    const views = await h.runtime.schedules.list();
    expect(views.map((v) => v.id)).toEqual(["code:weekly-echo"]);
    expect(views[0]).toMatchObject({ prompt: "A new prompt.", cron: "0 10 * * 1", enabled: false, nextRunAt: null });
    const changes = (await h.audit()).filter((r) => r.kind === "schedule_change").map((r) => r.data.change);
    expect(changes).toEqual(["created", "created", "paused", "updated", "deleted"]);
  });

  it("runs a code schedule with the prompt saved for it, through deploys, until it goes back to the code", async () => {
    const id = "code:weekly-echo";
    const store = await setup();
    await h.tick();
    expect(await h.runtime.schedules.get(id)).toMatchObject({ prompt: weekly.prompt, codePrompt: null });
    expect(await h.runtime.schedules.update(id, { prompt: " Echo the edited task. " }, "ops")).toMatchObject({ prompt: "Echo the edited task.", codePrompt: weekly.prompt });
    expect((await h.audit()).at(-1)).toMatchObject({ kind: "schedule_change", actorId: "ops", data: { change: "updated", fields: ["prompt"], prompt: "edited" } });

    await setup(opsAgent([{ ...weekly, name: "Renamed", prompt: "A new prompt in code." }]), store);
    await h.tick();
    await h.runtime.schedules.setEnabled(id, false, "ops");
    await h.runtime.schedules.setEnabled(id, true, "ops");
    expect(await h.runtime.schedules.get(id)).toMatchObject({ name: "Renamed", prompt: "Echo the edited task.", codePrompt: "A new prompt in code." });

    model.push((request) => {
      expect(request.system).toContain("<task>\nEcho the edited task.\n</task>");
      return reply("done");
    });
    h.clock.set(MONDAY_9);
    await h.tick();
    expect((await h.runtime.schedules.runs(id))[0]).toMatchObject({ status: "posted" });

    await setup(opsAgent([]), store);
    await h.tick();
    expect(await h.runtime.schedules.list()).toEqual([]);
    await setup(opsAgent(), store);
    await h.tick();
    expect(await h.runtime.schedules.get(id)).toMatchObject({ prompt: "Echo the edited task.", codePrompt: weekly.prompt });

    expect(await h.runtime.schedules.update(id, { prompt: null }, "ops")).toMatchObject({ prompt: weekly.prompt, codePrompt: null });
  });

  it("keeps following the code when the saved prompt is the one in code", async () => {
    await h.tick();
    expect(await h.runtime.schedules.update("code:weekly-echo", { prompt: weekly.prompt }, "ops")).toMatchObject({ prompt: weekly.prompt, codePrompt: null });
  });

  it("does not run a paused schedule on time, but runs it on request", async () => {
    await h.tick();
    await h.runtime.schedules.setEnabled("code:weekly-echo", false, "ops");
    h.clock.set(MONDAY_9);
    await h.tick();
    expect(h.jobs.filter((j) => j.kind === "schedule")).toHaveLength(0);

    model.push(reply("manual"));
    await h.runtime.schedules.runNow("code:weekly-echo", "ops");
    await h.drain();
    expect(h.discord.botMessages().at(-1)?.content).toBe("manual");
    expect((await h.runtime.schedules.runs("code:weekly-echo"))[0]).toMatchObject({ trigger: "manual", status: "posted" });
  });

  it("refuses a run whose channel left the access list", async () => {
    const now = h.clock.now();
    await h.store.createSchedule({
      id: "old",
      source: "api",
      name: "Old",
      creatorId: "api:ops",
      creatorName: "Old",
      channelId: "999999999999999999",
      prompt: "ping",
      tools: ["echo"],
      everyMinutes: 0,
      cron: "* * * * *",
      timezone: "UTC",
      nextRunAt: now,
      expiresAt: 0,
      createdAt: now,
    });
    await h.tick(1);
    expect(model.requests).toHaveLength(0);
    expect((await h.runtime.schedules.runs("old"))[0]).toMatchObject({ status: "refused", detail: expect.stringContaining("no longer") });
    expect((await h.audit()).find((r) => r.kind === "refusal")).toMatchObject({ data: { reason: "channel", schedule: "old" } });
  });

  it("caps API and code runs per day", async () => {
    await h.tick();
    model.push(reply("one"), reply("two"));
    for (let i = 0; i < 3; i++) {
      await h.runtime.schedules.runNow("code:weekly-echo", "ops");
      h.clock.advance(1000);
    }
    await h.drain();
    expect(model.requests).toHaveLength(2);
    expect((await h.runtime.schedules.runs("code:weekly-echo"))[0]).toMatchObject({ status: "refused", detail: expect.stringContaining("daily budget") });
  });

  it("keeps a chat schedule made in a thread tied to its listed channel", async () => {
    await setup(echoAgent);
    model.push(callTool("schedule_create", { prompt: "echo the time", everyHours: 1, tools: ["echo"] }), reply("Confirm."));
    const question = await h.say("every hour, echo the time", { as: h.staff });
    const preview = h.repliesAfter(question)[0]!;
    expect(preview.channel_id).not.toBe(channel);
    await h.click(preview.id, "Confirm", h.staff);
    const [schedule] = await h.store.schedulesBy(h.staff.user.id);
    expect(schedule).toMatchObject({ source: "chat", channelId: preview.channel_id, homeChannelId: channel });
  });

  it("can keep schedule tools out of chat", async () => {
    const agent = opsAgent();
    await setup(defineAgent({ ...agent, schedules: { ...agent.schedules!, chat: false } }));
    expect((await h.runtime.tools()).map((t) => t.name)).toEqual(["echo", "big_list", "write_note"]);
    await h.tick();
    expect(await h.runtime.schedules.list()).toHaveLength(1);
  });

  it("rejects bad definitions when the agent is defined", () => {
    expect(() => opsAgent([{ ...weekly, cron: "*/10 * * * *" }])).toThrow(/runs 10 minutes apart/);
    expect(() => opsAgent([{ ...weekly, channel: "1" }])).toThrow(/not in access.channels/);
    expect(() => opsAgent([{ ...weekly, tools: ["nope"] }])).toThrow(/not in schedules.tools/);
    expect(() => opsAgent([{ ...weekly, timezone: "Mars/Base" }])).toThrow(/not a time zone/);
    expect(() => opsAgent([weekly, weekly])).toThrow(/listed twice/);
  });
});
