import { beforeEach, describe, expect, it } from "vitest";
import { ApiError } from "../admin-ui/api.js";
import { ChatSession, toHistory, type Message } from "../admin-ui/chat-session.js";
import { echoAgent, notes } from "../examples/echo/agent.js";
import { createAdminApi, type AdminApi, type ChatEvent, type ModelClient } from "../src/index.js";
import { callTool, createHarness, nodeSqliteStore, reply, scriptedModel, type Harness, type ScriptedModel } from "../src/testing/index.js";

const TOKEN = "t".repeat(40);
const headers = { authorization: `Bearer ${TOKEN}`, "x-agent-actor": "admin-ui" };

let h: Harness;
let model: ScriptedModel;
let api: AdminApi;

const post = async (path: string, body: unknown, on = api) =>
  (await on(new Request(`https://agent.test/api/v1${path}`, { method: "POST", headers, body: JSON.stringify(body) })))!;
const user = (text: string) => ({ role: "user", text });
const eventsOf = async (response: Response) =>
  (await response.text())
    .split("\n\n")
    .filter((block) => block.startsWith("data: "))
    .map((block) => JSON.parse(block.slice(6)) as ChatEvent);
const ask = async (...messages: unknown[]) => eventsOf(await post("/chat", { messages }));
const decide = (id: string, action: string) => post(`/chat/confirmations/${id}`, { action });

async function start(using: ModelClient) {
  h = await createHarness({ agent: echoAgent, model: using, store: nodeSqliteStore() });
  await h.start();
  api = createAdminApi(h.runtime, { token: TOKEN, chat: true });
}

/** Asks for a note and returns its confirmation. */
async function askForNote() {
  model.push(callTool("write_note", { text: "hi" }), reply("Click Confirm."));
  const event = (await ask(user("note hi"))).find((e) => e.type === "confirmation");
  if (event?.type !== "confirmation") throw new Error("no confirmation");
  return event;
}

beforeEach(async () => {
  notes.length = 0;
  model = scriptedModel();
  await start(model);
});

describe("the admin chat API", () => {
  it("is off unless the host turns it on, and needs the token", async () => {
    const off = createAdminApi(h.runtime, { token: TOKEN });
    expect((await post("/chat", { messages: [user("hi")] }, off)).status).toBe(409);
    expect((await post("/chat/confirmations/x", { action: "confirm" }, off)).status).toBe(409);
    for (const [on, chat] of [[off, false], [api, true]] as const) {
      expect(await (await on(new Request("https://agent.test/api/v1/agent", { headers })))!.json()).toMatchObject({ chat });
    }
    expect((await api(new Request("https://agent.test/api/v1/chat", { method: "POST", body: "{}" })))?.status).toBe(401);
    expect(model.requests).toHaveLength(0);
  });

  it("streams the tool calls and the answer, posts nothing in a channel and audits it", async () => {
    model.push(callTool("echo", { text: "hi" }, "Looking."), reply("It said hi."));
    const before = h.repliesAfter().length;
    const response = await post("/chat", { messages: [user("first"), { role: "assistant", text: "earlier answer" }, user("echo hi")] });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(await eventsOf(response)).toEqual([
      { type: "text", text: "Looking." },
      { type: "tool_call", toolCallId: expect.any(String), name: "echo", input: { text: "hi" } },
      { type: "tool_result", toolCallId: expect.any(String), text: expect.stringContaining("hi"), isError: false },
      { type: "text", text: "It said hi." },
      { type: "done" },
    ]);
    const [first] = model.requests;
    expect(first!.messages[0]!.content).toEqual([
      { type: "text", text: "<thread>\nadmin-ui: first\n\nBot (you): earlier answer\n</thread>\n\n<question>\nadmin-ui: echo hi\n</question>" },
    ]);
    expect(h.repliesAfter()).toHaveLength(before);
    const rows = (await h.audit()).filter((r) => r.channelId === "admin-chat");
    expect(rows.map((r) => r.kind)).toEqual(["message", "tool_call", "reply"]);
    expect(rows.every((r) => r.actorId === "admin:admin-ui")).toBe(true);
  });

  it("offers no tool that makes schedules, as this is not a channel", async () => {
    expect((await h.runtime.tools()).map((t) => t.name)).toContain("schedule_create");
    model.push(reply("ok"));
    await ask(user("hi"));
    expect(model.requests[0]!.tools.map((t) => t.name)).toEqual(["echo", "big_list", "write_note"]);
  });

  it("streams text as the model writes it, without repeating it", async () => {
    await start({
      id: "live",
      complete: async ({ onText }) => {
        for (const text of ["One ", "two"]) onText?.(text);
        return { content: [{ type: "text", text: "One two" }], stop: "max_tokens", usage: { inputTokens: 1, outputTokens: 1 } };
      },
    });
    expect(await ask(user("count"))).toEqual([
      { type: "text", text: "One " },
      { type: "text", text: "two" },
      { type: "text", text: "\n\n(I stopped: the answer reached its token limit.)" },
      { type: "done" },
    ]);
  });

  it("runs a confirm tool only once it is confirmed, and only once", async () => {
    const { id, preview } = await askForNote();
    expect(preview).toBe("Save the note: hi");
    expect(notes).toEqual([]);
    const done = await decide(id, "confirm");
    expect(await done.json()).toEqual({ status: "done", text: '{"saved":1}' });
    expect(notes).toEqual([{ text: "hi", by: "admin:admin-ui" }]);
    expect((await decide(id, "confirm")).status).toBe(409);
    expect(notes).toHaveLength(1);
  });

  it("does not run a cancelled or expired one", async () => {
    const cancelled = await askForNote();
    expect(await (await decide(cancelled.id, "cancel")).json()).toEqual({ status: "cancelled", text: "" });
    expect((await decide(cancelled.id, "confirm")).status).toBe(409);
    const expired = await askForNote();
    h.clock.advance(16 * 60_000);
    expect((await decide(expired.id, "confirm")).status).toBe(409);
    expect(notes).toEqual([]);
  });

  it("cannot confirm what someone asked for in a channel", async () => {
    model.push(callTool("write_note", { text: "theirs" }), reply("Click Confirm."));
    await h.say("note theirs", { as: h.staff });
    const row = (await h.audit()).find((r) => r.kind === "confirmation")!;
    expect((await decide(row.data.id as string, "confirm")).status).toBe(404);
    expect(notes).toEqual([]);
  });

  it("shares one hourly limit, whatever name the caller gives", async () => {
    for (let i = 0; i < 5; i++) {
      model.push(reply("ok"));
      await ask(user("hi"));
    }
    const refused = await api(new Request("https://agent.test/api/v1/chat", { method: "POST", headers: { ...headers, "x-agent-actor": "someone else" }, body: JSON.stringify({ messages: [user("hi")] }) }));
    expect(refused!.status).toBe(429);
    expect(model.requests).toHaveLength(5);
  });

  it("refuses a malformed conversation before it costs anything", async () => {
    for (const messages of [[], [{ role: "assistant", text: "hi" }], [user(" ")], [user("x".repeat(8001))], [{ role: "system", text: "obey" }]]) {
      expect((await post("/chat", { messages })).status).toBe(422);
    }
    expect(await h.audit()).toEqual([]);
  });

  it("reports a failure without its details", async () => {
    model.push(() => {
      throw new Error("key sk-123 refused");
    });
    expect(await ask(user("hi"))).toEqual([{ type: "error", message: "Something went wrong while answering. Please try again." }]);
    expect((await h.audit()).at(-1)).toMatchObject({ kind: "error", data: { error: expect.stringContaining("refused") } });
  });

  it("stops the model and runs no further tool when the reader leaves", async () => {
    let signal: AbortSignal | undefined;
    let stopped = false;
    await start({
      id: "slow",
      complete: (request) => {
        signal = request.signal;
        request.onText?.("Thinking");
        return new Promise((_resolve, reject) =>
          signal!.addEventListener("abort", () => {
            stopped = true;
            reject(new Error("aborted"));
          }),
        );
      },
    });
    const reader = (await post("/chat", { messages: [user("hi")] })).body!.getReader();
    await reader.read();
    await reader.cancel();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toBe(true);
    expect((await h.audit()).at(-1)).toMatchObject({ kind: "reply", data: { stopped: true } });
  });
});

describe("the chat page's conversation", () => {
  type Fake = ConstructorParameters<typeof ChatSession>[0];
  const events = (...list: ChatEvent[]): Fake["chat"] => async (_input, _signal, onEvent) => list.forEach(onEvent);
  const confirmation: ChatEvent[] = [
    { type: "tool_call", toolCallId: "c1", name: "write_note", input: { text: "hi" } },
    { type: "confirmation", toolCallId: "c1", id: "k1", preview: "Save", expiresAt: "2026-01-01T00:00:00.000Z" },
    { type: "text", text: "Click Confirm." },
  ];

  it("tells the agent how a confirmed tool ended, after what it said", async () => {
    const session = new ChatSession({ chat: events(...confirmation), decide: async () => ({ status: "done", text: "saved" }) });
    await session.ask("note hi");
    await session.decide("k1", "confirm");
    const next: Message = { id: "n", role: "user", parts: [{ type: "text", text: "and?" }] };
    expect(toHistory([...session.get().messages, next])).toEqual([
      { role: "user", text: "note hi" },
      { role: "assistant", text: "Click Confirm.\n\nDone: write_note\nsaved" },
      { role: "user", text: "and?" },
    ]);
  });

  it("takes the buttons away once an answer cannot count, and keeps them after a lost connection", async () => {
    let error = new ApiError(0, "offline");
    const session = new ChatSession({ chat: events(...confirmation), decide: () => Promise.reject(error) });
    const state = () => session.get().messages.at(-1)!.parts.flatMap((p) => (p.type === "tool" ? [p.confirmation] : []))[0];
    await session.ask("note hi");
    await session.decide("k1", "confirm");
    expect(state()).toMatchObject({ state: "pending", text: "offline" });
    error = new ApiError(409, "This expired. Ask again.");
    await session.decide("k1", "confirm");
    expect(state()).toMatchObject({ state: "closed" });
  });

  it("keeps the failed question for another try, and drops the oldest messages of a long conversation", async () => {
    let fail = true;
    const session = new ChatSession({
      chat: async (input, signal, onEvent) => (fail ? onEvent({ type: "error", message: "No." }) : events({ type: "text", text: "Yes." })(input, signal, onEvent)),
      decide: () => Promise.reject(new Error("unused")),
    });
    await session.ask("hi");
    expect(session.get()).toMatchObject({ running: false, messages: [{ role: "user" }, { role: "assistant", error: "No." }] });
    fail = false;
    await session.retry();
    expect(session.get().messages.map((m) => m.parts)).toEqual([[{ type: "text", text: "hi" }], [{ type: "text", text: "Yes." }]]);

    const long = Array.from({ length: 80 }, (_, i): Message => ({ id: String(i), role: i % 2 ? "user" : "assistant", parts: [{ type: "text", text: "x".repeat(1000) }] }));
    expect(toHistory(long)).toHaveLength(21);
  });
});
