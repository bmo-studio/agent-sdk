import { describe, expect, it } from "vitest";
import { echoAgent, notes } from "../examples/echo/agent.js";
import { defineAgent, type AgentDefinition } from "../src/index.js";
import { callTool, createHarness, nodeSqliteStore, reply, scriptedModel } from "../src/testing/index.js";
import { fakePager, pagerEvent, type PagerEvent } from "./support/fake-pager.js";

const discordId = echoAgent.access.channels[0]!;
const withPager = (more: Partial<AgentDefinition> = {}) =>
  defineAgent({ ...echoAgent, access: { ...echoAgent.access, platforms: { pager: { channels: ["42"] } } }, ...more });

async function setup(options: { agent?: AgentDefinition; pager?: Parameters<typeof fakePager>[0]; replies?: Parameters<typeof scriptedModel> } = {}) {
  const pager = fakePager(options.pager);
  const model = scriptedModel(...(options.replies ?? [reply("pong")]));
  const agent = defineAgent(options.agent ?? withPager());
  const h = await createHarness({ agent, model, store: nodeSqliteStore(), secrets: { PAGER_SECRET: "pager-secret" }, webhooks: [pager.channel] });
  await h.start();
  const send = (event: Partial<PagerEvent>) => h.deliver("pager", pagerEvent({ id: "m1", chat: "42", from: "7", text: "ping", ...event }));
  const kinds = async () => (await h.audit()).map((row) => row.kind);
  return { h, pager, model, send, kinds };
}

describe("an agent on two platforms", () => {
  it("answers each question on its own platform, with that platform's plain ids", async () => {
    const { h, pager, send } = await setup({ replies: [reply("to the pager"), reply("to Discord")] });
    await send({});
    expect(pager.of("send")).toEqual([["send", "42", "to the pager", { replyTo: "m1" }]]);
    expect(pager.of("typing")).toEqual([["typing", "42"]]);
    expect(h.discord.botMessages()).toEqual([]);

    await h.say("ping", { as: h.staff });
    expect(h.discord.botMessages().map((m) => m.content)).toEqual(["to Discord"]);
    expect(pager.of("send")).toHaveLength(1);
    const channels = (await h.audit()).filter((row) => row.kind === "message").map((row) => row.channelId);
    expect(channels).toEqual(["pager:42", discordId]);
  });

  it("uses the threads, history and message length of the platform", async () => {
    const { pager, send } = await setup({ pager: { threads: true, maxLength: 10 }, replies: [reply("one two three"), reply("more")] });
    await send({});
    expect(pager.of("send").map((call) => call.slice(1, 3))).toEqual([["thread-m1", "one two"], ["thread-m1", "three"]]);
    await send({ id: "m2", thread: true });
    expect(pager.of("history")).toEqual([["history", "thread-42", "42", "m2"]]);
  });

  it("answers a redelivered event once", async () => {
    const { pager, send } = await setup();
    await send({});
    await send({});
    expect(pager.of("send")).toHaveLength(1);
  });

  it("keeps the access of the platforms apart", async () => {
    const { h, pager, send, kinds } = await setup();
    await send({ chat: "43" });
    // Discord's channel id is no pass on the other platform.
    await send({ id: "m2", chat: discordId });
    expect(await kinds()).toEqual(["refusal", "refusal"]);
    await h.say("ping", { as: h.user("no role") });
    expect(await kinds()).toEqual(["refusal", "refusal", "refusal"]);
    expect(pager.calls).toEqual([]);
  });

  it("checks a platform's own workspace and roles", async () => {
    const access = { ...echoAgent.access, platforms: { pager: { channels: ["42"], roles: ["boss"] } } };
    const roles = await setup({ agent: withPager({ access }) });
    await roles.send({});
    expect((await roles.h.audit())[0]).toMatchObject({ kind: "refusal", data: { reason: "role" } });
    const workspace = await setup({ agent: withPager({ access: { ...access, platforms: { pager: { workspace: "w", channels: ["42"] } } } }) });
    await workspace.send({});
    expect((await workspace.h.audit())[0]).toMatchObject({ kind: "refusal", data: { reason: "workspace" } });
  });

  it("confirms a tool call on the platform it was asked on", async () => {
    const before = notes.length;
    const { pager, send } = await setup({ replies: [callTool("write_note", { text: "hi" }), reply("Please confirm.")] });
    await send({});
    const [, , , options] = pager.of("send")[0] as [string, string, string, { buttons: { id: string }[] }];
    const button = options.buttons[0]!.id;
    await send({ id: "sent-1", from: "8", button });
    expect(pager.of("whisper")).toEqual([["whisper", "42", "8", "Only 7 can answer this."]]);
    expect(notes).toHaveLength(before);
    await send({ id: "sent-1b", from: "7", button });
    expect(notes.at(-1)).toEqual({ text: "hi", by: "pager:7" });
    expect(pager.of("edit").map((call) => call.slice(1, 3))).toEqual([["42", "sent-1"], ["42", "sent-1"]]);
  });

  it("links a memory to its message only where the platform has links", async () => {
    const { h, send } = await setup({ agent: withPager({ memory: { enabled: true } }), replies: [callTool("remember", { text: "The app has 5 tabs" }), reply("ok"), callTool("remember", { text: "Reports go out on Mondays" }), reply("ok")] });
    await send({});
    await h.say("keep this", { as: h.staff });
    const links = Object.fromEntries((await h.runtime.memory.list()).notes.map((note) => [note.text, note.link]));
    expect(links["The app has 5 tabs"]).toBeNull();
    expect(links["Reports go out on Mondays"]).toContain("https://discord.com/channels/");
  });

  it("runs triggers and schedules in a channel of either platform", async () => {
    const agent = withPager({
      triggers: [{ key: "pager", name: "Pager", on: "message", channels: ["pager:42"], prompt: "Be brief.", tools: ["echo"] }],
      schedules: {
        enabled: true,
        tools: ["echo"],
        definitions: [{ key: "daily", name: "Daily", cron: "0 9 * * *", channel: "pager:42", prompt: "Say hi", tools: ["echo"] }],
      },
    });
    const { h, pager, send, model } = await setup({ agent, replies: [reply("pong"), reply("daily hi")] });
    await send({});
    expect(model.requests[0]!.system).toContain("Be brief.");
    await h.tick();
    await h.tick(10 * 3600_000);
    expect(pager.of("send").map((call) => call.slice(1, 3))).toEqual([["42", "pong"], ["42", "daily hi"]]);
  });
});

describe("access.platforms", () => {
  it("adds its channels, with their prefix, once", () => {
    const agent = withPager();
    expect(agent.access.channels).toEqual([discordId, "pager:42"]);
    expect(defineAgent(agent).access).toEqual(agent.access);
    expect(echoAgent.access.platforms).toEqual({});
  });

  it.each([
    ["a bad name", { "Pager!": { channels: ["1"] } }, /the name must be lowercase/],
    ["no channels", { pager: { channels: [] } }, /access\.platforms\.pager\.channels is empty/],
    ["an empty id", { pager: { channels: [""] } }, /is not an id/],
    ["an id too long with its prefix", { pager: { channels: ["1".repeat(60)] } }, /is not an id/],
    ["a bad workspace", { pager: { workspace: "a b", channels: ["1"] } }, /workspace must be an id/],
  ])("refuses %s", (_name, platforms, error) => {
    expect(() => defineAgent({ ...echoAgent, access: { ...echoAgent.access, platforms } })).toThrow(error);
  });
});
