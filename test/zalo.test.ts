import { beforeEach, describe, expect, it } from "vitest";
import { echoAgent } from "../examples/echo/agent.js";
import { toZaloMarkdown, ZaloApi, zaloChannel, zaloChat } from "../src/channels/zalo/index.js";
import { defineAgent, secretsFrom, type AgentDefinition } from "../src/index.js";
import { createHarness, FakeZalo, nodeSqliteStore, reply, scriptedModel, type Harness, type ScriptedModel, type ZaloEventOptions } from "../src/testing/index.js";

const GROUP = "zgr-1";
const MINUTE = 60_000;
let zalo: FakeZalo;
let model: ScriptedModel;
let h: Harness;

async function setup(more: Partial<AgentDefinition> = {}, secrets?: Record<string, string>) {
  zalo = new FakeZalo();
  model = scriptedModel();
  const agent = defineAgent({ ...echoAgent, access: { ...echoAgent.access, platforms: { zalo: { channels: ["user-1", GROUP] } } }, policy: { limits: { ...echoAgent.policy.limits, questionsPerHour: 100 } }, ...more });
  h = await createHarness({ agent, model, store: nodeSqliteStore(), secrets: secrets ?? zalo.secrets, webhooks: [zaloChannel({ fetch: zalo.fetch })] });
  await h.start();
}
beforeEach(() => setup());

const deliver = (text: string, options?: ZaloEventOptions) => h.deliver("zalo", zalo.event(text, options));
async function ask(text: string, options?: ZaloEventOptions, answer = "ok") {
  model.push(reply(answer));
  await deliver(text, options);
  const content = model.requests.at(-1)!.messages[0]!.content as { type: string; text?: string; url?: string }[];
  return { text: content.find((part) => part.type === "text")!.text!, images: content.filter((part) => part.type === "image").map((part) => part.url) };
}

describe("the Zalo webhook", () => {
  it("answers a private message, typing first", async () => {
    const { text } = await ask("có bao nhiêu người dùng?", {}, "**90** người");
    expect(text).toBe("<question>\nLan: có bao nhiêu người dùng?\n</question>");
    expect(zalo.calls.map((call) => call.method)).toEqual(["sendChatAction", "sendMessage"]);
    expect(zalo.sent).toEqual([{ chat: "user-1", text: "**90** người", markdown: true }]);
  });

  it("answers in a group without its own mention in the question", async () => {
    // Zalo's clients can send the accents decomposed.
    const { text } = await ask(`@${zalo.bot.display_name.normalize("NFD")} có bao nhiêu người dùng?`, { group: GROUP });
    expect(text).toContain("Lan: có bao nhiêu người dùng?\n");
    await ask(`thêm @${zalo.bot.display_name} nữa`, { group: GROUP });
    expect(zalo.sent.map((m) => m.chat)).toEqual([GROUP, GROUP]);
    expect(zalo.calls.filter((call) => call.method === "getMe")).toHaveLength(1);
  });

  it("still answers in a group while the bot's name is unknown", async () => {
    zalo.failNext = { method: "getMe", code: 500 };
    expect((await ask("@Bot hi", { group: GROUP })).text).toContain("Lan: @Bot hi");
    expect(h.log.join()).toContain("the Zalo bot's name is unknown");
  });

  it("refuses a request without Zalo's secret", async () => {
    expect((await deliver("hi", { secret: "wrong" })).status).toBe(403);
    expect((await h.deliver("zalo", new Request("https://agent.test/channels/zalo", { method: "POST", body: "{}" }))).status).toBe(403);
    expect(h.jobs).toEqual([]);
    await setup({}, { ZALO_BOT_TOKEN: "x" });
    await expect(deliver("hi", { secret: "" })).rejects.toThrow("missing secret ZALO_WEBHOOK_SECRET");
  });

  it("does not answer chats that are not listed, and logs their id", async () => {
    await deliver("hi", { as: { id: "stranger", display_name: "X" } });
    await deliver("hi", { group: "zgr-other" });
    expect(zalo.sent).toEqual([]);
    expect((await h.audit()).map((row) => [row.kind, row.channelId])).toEqual([["refusal", "zalo:stranger"], ["refusal", "zalo:zgr-other"]]);
  });

  it("takes anything else without a job", async () => {
    const post = (body: string) => h.deliver("zalo", new Request("https://agent.test/channels/zalo", { method: "POST", headers: { "x-bot-api-secret-token": zalo.secret }, body }));
    for (const body of ["", "no json", "null", "[]", '{"event_name":"bot.changed"}', '{"event_name":"message.text.received","message":{}}']) expect((await post(body)).status).toBe(200);
    for (const event of ["message.sticker.received", "message.voice.received", "message.file.received", "message.unsupported.received"]) expect((await deliver("", { event })).status).toBe(200);
    await deliver("hi", { as: { id: "user-1", is_bot: true } });
    expect(h.jobs).toEqual([]);
  });

  it("reads a link message", async () => {
    const { text } = await ask("", { event: "message.link.received", message: { caption: "xem", title: "Tin", link_url: "https://a.vn/x" } });
    expect(text).toContain("Lan: xem\nTin\nhttps://a.vn/x");
  });
});

describe("a chat without threads", () => {
  it("gives a follow-up the last exchanges of its own chat", async () => {
    expect((await ask("bao nhiêu người mới tháng này?", {}, "12 người")).text).not.toContain("<thread>");
    await ask("chuyện nhóm", { group: GROUP });
    const { text } = await ask("còn tháng trước?");
    expect(text).toBe("<thread>\nLan: bao nhiêu người mới tháng này?\n\nBot (you): 12 người\n</thread>\n\n<question>\nLan: còn tháng trước?\n</question>");
    h.clock.advance(121 * MINUTE);
    expect((await ask("câu khác")).text).not.toContain("<thread>");
  });

  it("keeps the names of a group's members and at most 20 messages", async () => {
    const mention = `@${zalo.bot.display_name}`;
    for (let i = 0; i < 12; i++) await ask(`${mention} câu ${i}.`, { group: GROUP, as: { id: `u${i}`, display_name: `Bạn ${i}` } });
    const { text } = await ask(`${mention} hết`, { group: GROUP });
    expect(text.match(/^Bạn \d+: /gm)).toHaveLength(10);
    expect(text).toContain("Bạn 11: câu 11.");
    expect(text).not.toContain("câu 1.");
  });

  it("holds a photo without a caption for the next question", async () => {
    await deliver("", { photo: "https://photo.test/1.jpg" });
    expect(model.requests).toHaveLength(0);
    expect(zalo.calls).toEqual([]);
    const { text, images } = await ask("lỗi gì đây?");
    expect(images).toEqual(["https://photo.test/1.jpg"]);
    expect(text).toContain("Lan: (photo)");
    expect((await ask("sao?", { photo: "https://photo.test/2.jpg" })).images).toEqual(["https://photo.test/2.jpg", "https://photo.test/1.jpg"]);
  });

  it("keeps the newest photos when there are too many", async () => {
    for (let i = 1; i <= 6; i++) await deliver("", { photo: `https://photo.test/${i}.jpg` });
    expect((await ask("so sánh")).images).toEqual([3, 4, 5, 6].map((i) => `https://photo.test/${i}.jpg`));
  });

  it("offers no tool that needs Confirm, there only", async () => {
    await ask("ghi chú");
    const { tools, system } = model.requests.at(-1)!;
    expect(tools!.map((tool) => tool.name)).toContain("echo");
    expect(tools!.map((tool) => tool.name)).not.toContain("write_note");
    expect(system).not.toContain("Confirm");
    model.push(reply("ok"));
    await h.say("note", { as: h.staff });
    expect(model.requests.at(-1)!.tools!.map((tool) => tool.name)).toContain("write_note");
  });

  it("posts scheduled answers, and leaves quiet runs out of the context", async () => {
    const definition = { name: "Daily", cron: "0 9 * * *", channel: "zalo:user-1", prompt: "report", tools: ["echo"] };
    await setup({ schedules: { enabled: true, tools: ["echo"], definitions: [{ ...definition, key: "loud" }, { ...definition, key: "quiet", cron: "30 9 * * *", quiet: true }] } });
    model.push(reply("Báo cáo: 5"), reply("NOTHING_TO_REPORT"));
    await h.tick();
    await h.tick(9 * 60 * MINUTE);
    await h.tick(30 * MINUTE);
    expect(zalo.sent.map((m) => m.text)).toEqual(["Báo cáo: 5"]);
    expect((await ask("là sao?")).text).toContain("<thread>\nBot (you): Báo cáo: 5\n</thread>");
  });
});

describe("sending to Zalo", () => {
  const chat = () => zaloChat(new ZaloApi({ token: zalo.token, fetch: zalo.fetch }));

  it.each([
    ["links", "https://a.vn/?a_b=1&c_d=2", "https://a.vn/?a\\_b=1&c\\_d=2"],
    ["an escape that is there already", "a\\_b", "a\\_b"],
    ["code", "`tpc_status`\n```sql\nselect 1\n```\nxong", "tpc\\_status\nselect 1\nxong"],
    ["a named link", "xem [hồ sơ](https://a.vn/x_y) và [https://b.vn](https://b.vn)", "xem hồ sơ: https://a.vn/x\\_y và https://b.vn"],
    ["the rest as it is", "**đậm**\n- mục", "**đậm**\n- mục"],
  ])("adapts Markdown: %s", (_name, given, expected) => {
    expect(toZaloMarkdown(given)).toBe(expected);
  });

  it("sends plain text when Zalo refuses the Markdown, or when it gets too long", async () => {
    zalo.failNext = { method: "sendMessage", code: 400 };
    await chat().send("user-1", "a_b");
    await chat().send("user-1", "_".repeat(1900));
    expect(zalo.sent.map((m) => [m.text.slice(0, 4), m.markdown])).toEqual([["a\\_b", true], ["a_b", false], ["____", false]]);
  });

  it("splits a long answer", async () => {
    await ask("dài", {}, `${"a".repeat(1500)}\n${"b".repeat(1500)}`);
    expect(zalo.sent.map((m) => m.text.length)).toEqual([1500, 1500]);
  });

  it("does not retry when the quota is spent", async () => {
    zalo.failNext = { method: "sendMessage", code: 429 };
    await expect(chat().send("user-1", "hi")).rejects.toThrow("monthly message quota is spent");
    expect(zalo.sent).toHaveLength(1);
  });

  it("never shows the token in an error", async () => {
    const failing = (error: unknown) => zaloChat(new ZaloApi({ token: zalo.token, fetch: () => Promise.reject(error) })).send("u", "hi");
    const error = await failing(new TypeError(`cannot reach https://bot-api.zaloplatforms.com/bot${zalo.token}/sendMessage`)).catch(String);
    expect(error).toContain("cannot reach");
    expect(error).not.toContain(zalo.token);
  });
});

it("reports whether Zalo sends its events here", async () => {
  const status = () => zaloChannel({ fetch: zalo.fetch }).webhook({ agent: h.agent, secrets: secretsFrom(zalo.secrets), log: () => {}, enqueue: async () => {} }).status!();
  expect(await status()).toEqual({ connection: "connected" });
  zalo.webhookUrl = "";
  expect(await status()).toEqual({ connection: "failed", failure: "no webhook is set at Zalo" });
  zalo.webhookUrl = "https://old.test/zalo";
  expect(await status()).toMatchObject({ connection: "failed" });
});
