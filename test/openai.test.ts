import { describe, expect, it } from "vitest";
import { openai, toChatMessages } from "../src/models/openai/index.js";

function fakeFetch(responses: { status: number; body: unknown }[]) {
  const sent: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    sent.push({ url: String(url), init: init ?? {} });
    const next = responses.shift();
    if (!next) throw new Error("no response left");
    return new Response(JSON.stringify(next.body), { status: next.status });
  }) as typeof globalThis.fetch;
  return { fetch, sent };
}

const completion = (message: Record<string, unknown>, finish: string) => ({
  choices: [{ finish_reason: finish, message: { content: null, ...message } }],
  usage: { prompt_tokens: 12, completion_tokens: 3 },
});

const empty = { system: "", messages: [], tools: [], maxTokens: 10 };

describe("the OpenAI model client", () => {
  it("sends the system prompt, history, images and tools as Chat Completions", async () => {
    const { fetch, sent } = fakeFetch([{ status: 200, body: completion({ content: "Five." }, "stop") }]);
    const model = openai({ apiKey: "k", model: "test-model", effort: "medium", fetch });
    expect(model.id).toBe("test-model");
    const response = await model.complete({
      system: "sys",
      messages: [
        { role: "user", content: [{ type: "image", url: "https://cdn.test/a.png" }, { type: "text", text: "how many?" }] },
        { role: "assistant", content: [{ type: "text", text: "Checking." }, { type: "tool_call", id: "c1", name: "query", input: { sql: "SELECT 1" } }] },
        { role: "user", content: [{ type: "tool_result", toolCallId: "c1", content: "5" }] },
      ],
      tools: [{ name: "query", description: "d", inputSchema: { type: "object" } }],
      maxTokens: 1000,
    });
    expect(response).toEqual({ content: [{ type: "text", text: "Five." }], stop: "end", usage: { inputTokens: 12, outputTokens: 3 } });
    const body = JSON.parse(sent[0]!.init.body as string);
    expect(sent[0]!.url).toBe("https://api.openai.com/v1/chat/completions");
    expect((sent[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer k");
    expect(body).toMatchObject({ model: "test-model", max_completion_tokens: 1000, reasoning_effort: "medium" });
    expect(body.tools).toEqual([{ type: "function", function: { name: "query", description: "d", parameters: { type: "object" } } }]);
    expect(body.messages).toEqual([
      { role: "system", content: "sys" },
      {
        role: "user",
        content: [
          { type: "image_url", image_url: { url: "https://cdn.test/a.png" } },
          { type: "text", text: "how many?" },
        ],
      },
      { role: "assistant", content: "Checking.", tool_calls: [{ id: "c1", type: "function", function: { name: "query", arguments: '{"sql":"SELECT 1"}' } }] },
      { role: "tool", tool_call_id: "c1", content: "5" },
    ]);
  });

  it("leaves out reasoning_effort and tools when unset, and honours baseURL", async () => {
    const { fetch, sent } = fakeFetch([{ status: 200, body: completion({ content: "ok" }, "stop") }]);
    await openai({ apiKey: "k", model: "m", baseURL: "https://proxy.test/v1/", fetch }).complete(empty);
    const body = JSON.parse(sent[0]!.init.body as string);
    expect(sent[0]!.url).toBe("https://proxy.test/v1/chat/completions");
    expect(body).not.toHaveProperty("reasoning_effort");
    expect(body).not.toHaveProperty("tools");
  });

  it("returns tool calls with parsed arguments", async () => {
    const { fetch } = fakeFetch([
      {
        status: 200,
        body: completion(
          {
            tool_calls: [
              { id: "c2", type: "function", function: { name: "list_issues", arguments: '{"state":"open"}' } },
              { id: "c3", type: "function", function: { name: "broken", arguments: "{oops" } },
            ],
          },
          "tool_calls",
        ),
      },
    ]);
    const response = await openai({ apiKey: "k", model: "m", fetch }).complete(empty);
    expect(response.stop).toBe("tool_calls");
    expect(response.content).toEqual([
      { type: "tool_call", id: "c2", name: "list_issues", input: { state: "open" } },
      { type: "tool_call", id: "c3", name: "broken", input: { _unparsed_arguments: "{oops" } },
    ]);
  });

  it("maps refusals, content filters and length cut-offs", async () => {
    const { fetch } = fakeFetch([
      { status: 200, body: completion({ refusal: "no" }, "stop") },
      { status: 200, body: completion({ content: "" }, "content_filter") },
      { status: 200, body: completion({ content: "…" }, "length") },
    ]);
    const model = openai({ apiKey: "k", model: "m", fetch });
    expect((await model.complete(empty)).stop).toBe("refusal");
    expect((await model.complete(empty)).stop).toBe("refusal");
    expect((await model.complete(empty)).stop).toBe("max_tokens");
  });

  it("retries rate limits and server errors, then reports the error", async () => {
    const ok = fakeFetch([
      { status: 429, body: { error: "slow down" } },
      { status: 503, body: { error: "busy" } },
      { status: 200, body: completion({ content: "ok" }, "stop") },
    ]);
    const response = await openai({ apiKey: "k", model: "m", fetch: ok.fetch, retryDelayMs: 0 }).complete(empty);
    expect(response.content).toEqual([{ type: "text", text: "ok" }]);
    expect(ok.sent).toHaveLength(3);

    const bad = fakeFetch([{ status: 401, body: { error: "bad key" } }]);
    await expect(openai({ apiKey: "k", model: "m", fetch: bad.fetch }).complete(empty)).rejects.toThrow(/OpenAI 401/);
    expect(bad.sent).toHaveLength(1);

    const down = fakeFetch([
      { status: 500, body: {} },
      { status: 500, body: {} },
    ]);
    await expect(openai({ apiKey: "k", model: "m", fetch: down.fetch, retries: 1, retryDelayMs: 0 }).complete(empty)).rejects.toThrow(/OpenAI 500/);
    expect(down.sent).toHaveLength(2);
  });

  it("puts tool results before the user's next words and marks errors", () => {
    const messages = toChatMessages("s", [
      {
        role: "user",
        content: [
          { type: "tool_result", toolCallId: "a", content: "permission denied", isError: true },
          { type: "text", text: "try again" },
        ],
      },
    ]);
    expect(messages.slice(1)).toEqual([
      { role: "tool", tool_call_id: "a", content: "Error: permission denied" },
      { role: "user", content: [{ type: "text", text: "try again" }] },
    ]);
  });
});
