import { beforeEach, describe, expect, it } from "vitest";
import { echo, echoAgent, notes } from "../examples/echo/agent.js";
import { defineAgent, defineTool, z } from "../src/index.js";
import {
  callTool,
  createHarness,
  defineScenario,
  lastToolResult,
  nodeSqliteStore,
  reply,
  runScenarios,
  scriptedModel,
  type Harness,
  type ScriptedModel,
} from "../src/testing/index.js";

let model: ScriptedModel;
let h: Harness;

async function setup(agent = echoAgent) {
  model = scriptedModel();
  h = await createHarness({ agent, model, store: nodeSqliteStore() });
  await h.start();
}

beforeEach(async () => {
  notes.length = 0;
  await setup();
});

const kinds = async () => (await h.audit()).map((row) => row.kind);

describe("scenarios", () => {
  it("answers a question in a new thread, with a tool call", async () => {
    model.push(callTool("echo", { text: "hello" }), (request) => reply(`You said: ${JSON.parse(lastToolResult(request)!).text}`));
    const question = await h.say("please echo hello", { as: h.staff });

    const [answer] = h.repliesAfter(question);
    expect(answer?.content).toBe("You said: hello");
    const thread = h.discord.channels.get(answer!.channel_id)!;
    expect(thread.type).toBe(11);
    expect(thread.id).toBe(question.id);
    expect(thread.parent_id).toBe(echoAgent.access.channels[0]);

    const request = model.requests[0]!;
    expect(request.system).toContain("You are Echo");
    expect(request.system).toMatch(/do not run when you call them: write_note, schedule_create, schedule_cancel\./);
    expect(request.system).not.toMatch(/call them:[^.]*\becho\b/);
    const text = JSON.stringify(request.messages);
    expect(text).toContain("please echo hello");
    expect(text).not.toContain("test-token");
    expect(text).not.toContain(echoAgent.access.workspace);
    expect(await kinds()).toEqual(["message", "tool_call", "reply"]);
    const toolRow = (await h.audit()).find((r) => r.kind === "tool_call")!;
    expect(toolRow.data).toMatchObject({ tool: "echo", input: { text: "hello" } });
  });

  it("leaves the Confirm rule out when every tool runs at once", async () => {
    await setup(defineAgent({ ...echoAgent, tools: [echo], schedules: undefined }));
    model.push(reply("ok"));
    await h.say("hi", { as: h.staff });
    expect(model.requests[0]!.system).not.toContain("Confirm");
  });

  it("tells a tool the thread its answer goes to", async () => {
    const seen: string[] = [];
    const agent = defineAgent({
      ...echoAgent,
      tools: [
        defineTool({
          name: "where",
          description: "Says where the answer goes.",
          input: z.object({}),
          approval: "auto",
          run: async (ctx) => {
            seen.push(ctx.channelId);
            return "ok";
          },
        }),
      ],
    });
    await setup(agent);
    model.push(callTool("where", {}), reply("first"), callTool("where", {}), reply("second"));
    const question = await h.say("where?", { as: h.staff });
    const threadId = h.repliesAfter(question)[0]!.channel_id;
    await h.say("and now?", { as: h.staff, channel: threadId, mention: false });
    expect(threadId).not.toBe(echoAgent.access.channels[0]);
    expect(seen).toEqual([threadId, threadId]);
  });

  it("follows up in the bot's thread without a mention, with the thread as context", async () => {
    model.push(reply("First answer"));
    const question = await h.say("first question", { as: h.staff });
    const threadId = h.repliesAfter(question)[0]!.channel_id;

    model.push(reply("Second answer"));
    const followUp = await h.say("and a follow-up", { as: h.staff, channel: threadId, mention: false });

    const [answer] = h.repliesAfter(followUp);
    expect(answer?.content).toBe("Second answer");
    expect(answer?.channel_id).toBe(threadId);
    const context = JSON.stringify(model.requests[1]!.messages);
    expect(context).toContain("<thread>");
    expect(context).toContain("first question");
    expect(context).toContain("Bot (you): First answer");
  });

  it("answers a reply to one of its messages, with the replied-to message as context", async () => {
    model.push(reply("Answer one"));
    const question = await h.say("q1", { as: h.staff });
    const botMessage = h.repliesAfter(question)[0]!;

    model.push(reply("Answer two"));
    await h.say("why?", { as: h.staff, channel: botMessage.channel_id, replyTo: botMessage });
    expect(JSON.stringify(model.requests[1]!.messages)).toContain("<replied_to>");
  });

  it("sends up to four images to the model", async () => {
    model.push(reply("Nice pictures"));
    await h.say("look", { as: h.staff, images: ["https://cdn.test/a.png", "https://cdn.test/b.png", "https://cdn.test/c.png", "https://cdn.test/d.png", "https://cdn.test/e.png"] });
    const images = model.requests[0]!.messages[0]!.content.filter((p) => p.type === "image");
    expect(images).toHaveLength(4);
  });

  it("ignores messages not for the bot", async () => {
    await h.say("chatting among ourselves", { as: h.staff, mention: false });
    expect(h.jobs).toHaveLength(0);
    expect(model.requests).toHaveLength(0);
  });

  it("refuses a non-staff asker before any model call, and logs it", async () => {
    const visitor = h.user("visitor", ["999999999999999999"]);
    await h.say("give me the data", { as: visitor });
    expect(model.requests).toHaveLength(0);
    expect(h.discord.botMessages()).toHaveLength(0);
    const [row] = await h.audit();
    expect(row).toMatchObject({ kind: "refusal", actorId: visitor.user.id, data: { reason: "role" } });
  });

  it("lets anyone in the listed channels in when no roles are listed, and still checks the channel and the asker", async () => {
    await setup(defineAgent({ ...echoAgent, access: { workspace: echoAgent.access.workspace, channels: echoAgent.access.channels } }));
    const anyone = h.user("anyone");
    model.push(reply("Hi"));
    const question = await h.say("hello", { as: anyone });
    expect(h.repliesAfter(question)[0]?.content).toBe("Hi");

    await h.say("hello", { as: anyone, channel: "200000000000000001" });
    expect((await h.audit()).find((row) => row.kind === "refusal")).toMatchObject({ data: { reason: "channel" } });

    model.push(callTool("write_note", { text: "ship it" }), reply("Please confirm."));
    const write = await h.say("save a note: ship it", { as: anyone });
    const [preview] = h.repliesAfter(write);
    await h.click(preview!.id, "Confirm", h.user("someone else"));
    expect(notes).toHaveLength(0);
    expect(h.discord.whispers.at(-1)?.content).toContain("Only anyone");
    await h.click(preview!.id, "Confirm", anyone);
    expect(notes).toEqual([{ text: "ship it", by: anyone.user.id }]);
  });

  it("refuses a channel that is not listed, and a thread under one", async () => {
    await h.say("hello", { as: h.staff, channel: "200000000000000001" });
    expect(model.requests).toHaveLength(0);
    expect((await h.audit())[0]).toMatchObject({ kind: "refusal", data: { reason: "channel" } });
  });

  it("refuses another workspace", async () => {
    h.discord.addChannel("300000000000000001", "300000000000000000");
    await h.say("hello", { as: h.staff, channel: "300000000000000001", workspace: "300000000000000000" });
    expect(model.requests).toHaveLength(0);
    expect((await h.audit())[0]).toMatchObject({ kind: "refusal", data: { reason: "workspace" } });
  });

  it("limits questions per asker per hour", async () => {
    for (let i = 0; i < echoAgent.policy.limits.questionsPerHour; i++) {
      model.push(reply(`answer ${i}`));
      await h.say(`question ${i}`, { as: h.staff });
    }
    const over = await h.say("one too many", { as: h.staff });
    expect(model.remaining).toBe(0);
    expect(h.repliesAfter(over)[0]?.content).toContain("try again later");

    h.clock.advance(3600_000 + 1);
    model.push(reply("back again"));
    const later = await h.say("an hour later", { as: h.staff });
    expect(h.repliesAfter(later)[0]?.content).toBe("back again");
  });

  it("cuts a large tool result to the row and byte limits", async () => {
    model.push(callTool("big_list", { n: 5000 }), reply("Done"));
    await h.say("list everything", { as: h.staff });
    const result = lastToolResult(model.requests[1])!;
    expect(result).toContain("[truncated:");
    expect(result).toContain("4950 more rows were cut");
    expect(new TextEncoder().encode(result.split("\n[truncated")[0]!).length).toBeLessThanOrEqual(4096);
    expect((await h.audit()).find((r) => r.kind === "tool_call")?.data.truncated).toBe(true);
  });

  it("stops at the step limit", async () => {
    for (let i = 0; i < 10; i++) model.push(callTool("echo", { text: `${i}` }, `step ${i}`));
    const question = await h.say("loop forever", { as: h.staff });
    expect(model.requests).toHaveLength(echoAgent.policy.limits.steps);
    expect(h.repliesAfter(question)[0]?.content).toContain(`stopped after ${echoAgent.policy.limits.steps} steps`);
  });

  it("stops at the token limit", async () => {
    model.push(callTool("echo", { text: "a" }, undefined, { inputTokens: 49_000, outputTokens: 1_500 }), reply("never"));
    const question = await h.say("expensive", { as: h.staff });
    expect(model.requests).toHaveLength(1);
    expect(h.repliesAfter(question)[0]?.content).toContain("token limit");
  });

  it("runs a write only after the asker confirms", async () => {
    model.push(callTool("write_note", { text: "ship it" }), (request) => {
      expect(lastToolResult(request)).toContain("Not run yet");
      return reply("Please confirm the note.");
    });
    const question = await h.say("save a note: ship it", { as: h.staff });
    const [preview, answer] = h.repliesAfter(question);
    expect(preview?.content).toContain("Save the note: ship it");
    expect(answer?.content).toBe("Please confirm the note.");
    expect(notes).toHaveLength(0);

    const other = h.user("other staff", [echoAgent.access.roles[0]!]);
    await h.click(preview!.id, "Confirm", other);
    expect(notes).toHaveLength(0);
    expect(h.discord.whispers.at(-1)).toMatchObject({ ephemeral: true, content: expect.stringContaining("Only staff") });

    await h.click(preview!.id, "Confirm", h.staff);
    expect(notes).toEqual([{ text: "ship it", by: h.staff.user.id }]);
    expect(h.discord.acks.length).toBe(2);
    expect(h.discord.findMessage(preview!.id)?.content).toContain("done");
    expect(h.discord.buttons(preview!.id)).toEqual({});
    expect(h.discord.botMessages().at(-1)?.content).toContain("Done: write_note");

    await h.click(preview!.id, "Confirm", h.staff).catch(() => {});
    expect(notes).toHaveLength(1);
    const statuses = (await h.audit()).filter((r) => r.kind === "confirmation").map((r) => r.data.status);
    expect(statuses).toEqual(["requested", "confirmed"]);
  });

  it("does not run a cancelled write", async () => {
    model.push(callTool("write_note", { text: "nope" }), reply("Confirm?"));
    const question = await h.say("save nope", { as: h.staff });
    const preview = h.repliesAfter(question)[0]!;
    const id = h.discord.buttons(preview.id).Cancel!.split(":")[2]!;
    await h.click(preview.id, "Cancel", h.staff);
    expect(notes).toHaveLength(0);
    expect(h.discord.findMessage(preview.id)?.content).toContain("Cancelled by staff");
    expect((await h.store.getConfirmation(id))?.status).toBe("cancelled");
  });

  it("does not run an expired write, on click or on the cron", async () => {
    model.push(callTool("write_note", { text: "late" }), reply("Confirm?"));
    const question = await h.say("save late", { as: h.staff });
    const preview = h.repliesAfter(question)[0]!;
    h.clock.advance(16 * 60_000);
    await h.click(preview.id, "Confirm", h.staff);
    expect(notes).toHaveLength(0);
    expect(h.discord.whispers.at(-1)?.content).toContain("expired");

    model.push(callTool("write_note", { text: "later" }), reply("Confirm?"));
    const second = await h.say("save later", { as: h.staff });
    const preview2 = h.repliesAfter(second)[0]!;
    await h.tick(16 * 60_000);
    expect(h.discord.findMessage(preview2.id)?.content).toContain("Expired.");
    expect(h.discord.buttons(preview2.id)).toEqual({});
  });

  it("creates a schedule on confirm and runs it hourly with only its tools", async () => {
    model.push(callTool("schedule_create", { prompt: "echo the time", everyHours: 1, tools: ["echo"] }), reply("Confirm the schedule."));
    const question = await h.say("every hour, echo the time", { as: h.staff });
    const preview = h.repliesAfter(question)[0]!;
    await h.click(preview.id, "Confirm", h.staff);
    const [schedule] = await h.store.schedulesBy(h.staff.user.id);
    expect(schedule).toMatchObject({ prompt: "echo the time", tools: ["echo"], everyMinutes: 60 });
    expect(schedule!.expiresAt - schedule!.createdAt).toBe(30 * 24 * 3600_000);

    model.push((request) => {
      expect(request.tools.map((t) => t.name)).toEqual(["echo"]);
      // Its prompt came from a channel member, so it stays out of the system prompt.
      expect(request.system).not.toContain("echo the time");
      expect(JSON.stringify(request.messages)).toMatch(/<question>.*echo the time.*<\/question>/);
      return reply("It is time.");
    });
    await h.tick(30 * 60_000);
    expect(h.jobs.filter((j) => j.kind === "schedule")).toHaveLength(0);
    await h.tick(31 * 60_000);
    expect(h.jobs.filter((j) => j.kind === "schedule")).toHaveLength(1);
    expect(h.discord.botMessages().at(-1)?.content).toBe("It is time.");
    expect(h.discord.botMessages().at(-1)?.channel_id).toBe(preview.channel_id);
    await h.tick(0);
    expect(h.jobs.filter((j) => j.kind === "schedule")).toHaveLength(1);
    expect(await kinds()).toContain("schedule");
  });

  it("rejects schedules more often than hourly, and tools not listed for schedules", async () => {
    const tool = (await h.runtime.tools()).find((t) => t.name === "schedule_create")!;
    expect(tool.parse({ prompt: "x", everyHours: 0.5, tools: ["echo"] }).ok).toBe(false);
    expect(tool.parse({ prompt: "x", everyHours: 1, tools: ["write_note"] }).ok).toBe(false);
    expect(tool.parse({ prompt: "x", everyHours: 1, tools: ["echo"] }).ok).toBe(true);
  });

  it("expires schedules after 30 days and counts runs against the creator's limit", async () => {
    const now = h.clock.now();
    await h.store.createSchedule({
      id: "s1",
      creatorId: h.staff.user.id,
      creatorName: "staff",
      channelId: echoAgent.access.channels[0]!,
      prompt: "ping",
      tools: ["echo"],
      everyMinutes: 60,
      nextRunAt: now,
      expiresAt: now + 30 * 24 * 3600_000,
      createdAt: now,
    });
    for (let i = 0; i < echoAgent.policy.limits.questionsPerHour; i++) await h.store.recordQuestion(h.staff.user.id, now);
    await h.tick(1);
    expect(model.requests).toHaveLength(0);
    expect((await h.audit()).at(-1)).toMatchObject({ kind: "refusal", data: { reason: "rate", schedule: "s1" } });

    await h.tick(31 * 24 * 3600_000);
    expect(await h.store.getSchedule("s1")).toBeUndefined();
  });

  it("does not offer schedule tools to a scheduled run", async () => {
    const now = h.clock.now();
    await h.store.createSchedule({
      id: "s2",
      creatorId: h.staff.user.id,
      creatorName: "staff",
      channelId: echoAgent.access.channels[0]!,
      prompt: "make another schedule",
      tools: ["echo", "schedule_create"],
      everyMinutes: 60,
      nextRunAt: now,
      expiresAt: now + 3600_000 * 24,
      createdAt: now,
    });
    model.push((request) => {
      expect(request.tools.map((t) => t.name)).toEqual(["echo"]);
      return callTool("schedule_create", { prompt: "x", everyHours: 1, tools: ["echo"] });
    }, (request) => {
      expect(lastToolResult(request)).toContain("There is no tool named schedule_create");
      return reply("I can't.");
    });
    await h.tick(1);
    expect(model.remaining).toBe(0);
  });

  it("sends with allowed_mentions parse [] and defuses @everyone", async () => {
    model.push(reply("Hey @everyone and <@&123456789012345678> and <@123456789012345678>"));
    const question = await h.say("ping everyone", { as: h.staff });
    const sends = h.discord.requests.filter((r) => r.method === "POST" && /\/channels\/\d+\/messages$/.test(r.path));
    expect(sends.length).toBeGreaterThan(0);
    for (const send of sends) expect(send.body?.allowed_mentions).toEqual({ parse: [], replied_user: false });
    expect(h.repliesAfter(question)[0]?.content).toContain("@​everyone");
  });

  it("deduplicates a redelivered message", async () => {
    model.push(reply("once"));
    const question = await h.say("hello", { as: h.staff });
    await h.runtime.handle(h.jobs[0]!);
    expect(h.repliesAfter(question)).toHaveLength(1);
  });
});

describe("the scenario runner", () => {
  it("runs scenarios on fresh harnesses and reports each", async () => {
    const results = await runScenarios(
      [
        defineScenario("answers", async (harness) => {
          await harness.say("hi", { as: harness.staff });
          if (!harness.repliesAfter()[0]?.content?.includes("hello")) throw new Error("no hello");
        }),
        defineScenario("fails on purpose", async () => {
          throw new Error("boom");
        }),
      ],
      () => createHarness({ agent: echoAgent, model: scriptedModel(reply("hello")), store: nodeSqliteStore() }),
    );
    expect(results.map((r) => [r.name, r.passed, r.error])).toEqual([
      ["answers", true, undefined],
      ["fails on purpose", false, "boom"],
    ]);
  });
});
