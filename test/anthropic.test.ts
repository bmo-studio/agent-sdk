import { describe, expect, it } from "vitest";
import { claude } from "../src/models/claude/index.js";

function sse(events: Record<string, unknown>[]): Response {
  const body = events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

const toolTurn = [
  { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 90 } } },
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "echo", input: {} } },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"text\":\"hi\"}" } },
  { type: "content_block_stop", index: 1 },
  { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } },
  { type: "message_stop" },
];

describe("the Claude model client", () => {
  it("sends adaptive thinking, caching and fallbacks, and maps the response", async () => {
    const bodies: Record<string, unknown>[] = [];
    const headers: Headers[] = [];
    const fetcher = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      headers.push(new Headers(init?.headers));
      return sse(toolTurn);
    }) as typeof fetch;
    const model = claude({ apiKey: "test-key", fetch: fetcher });
    expect(model.id).toBe("claude-opus-5-5");
    const response = await model.complete({
      system: "be brief",
      messages: [{ role: "user", content: [{ type: "image", url: "https://cdn.test/a.png" }, { type: "text", text: "hi" }] }],
      tools: [{ name: "echo", description: "echo", inputSchema: { type: "object", properties: { text: { type: "string" } } } }],
      maxTokens: 1000,
    });
    expect(response.stop).toBe("tool_calls");
    expect(response.content).toEqual([{ type: "tool_call", id: "toolu_1", name: "echo", input: { text: "hi" } }]);
    expect(response.usage).toEqual({ inputTokens: 100, outputTokens: 7 });

    const body = bodies[0]!;
    expect(body).toMatchObject({
      model: "claude-opus-5-5",
      max_tokens: 1000,
      thinking: { type: "adaptive" },
      output_config: { effort: "medium" },
      fallbacks: "default",
      stream: true,
      system: [{ type: "text", text: "be brief", cache_control: { type: "ephemeral" } }],
    });
    expect((body.tools as { cache_control?: unknown }[])[0]!.cache_control).toEqual({ type: "ephemeral" });
    expect(headers[0]!.get("anthropic-beta")).toContain("server-side-fallback-2026-07-01");
    expect((body.messages as { content: unknown[] }[])[0]!.content[0]).toEqual({ type: "image", source: { type: "url", url: "https://cdn.test/a.png" } });

    await model.complete({
      system: "be brief",
      messages: [
        { role: "user", content: [{ type: "text", text: "hi" }] },
        { role: "assistant", content: response.content, raw: response.raw },
        { role: "user", content: [{ type: "tool_result", toolCallId: "toolu_1", content: "hi" }] },
      ],
      tools: [],
      maxTokens: 1000,
    });
    const replayed = (bodies[1]!.messages as { content: { type: string }[] }[])[1]!.content;
    expect(replayed.map((b) => b.type)).toEqual(["thinking", "tool_use"]);
    expect(bodies[1]!.tools).toBeUndefined();
  });

  it("hands on the text as it arrives", async () => {
    const [start] = toolTurn;
    const turn = [
      start!,
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
      { type: "message_stop" },
    ];
    const seen: string[] = [];
    const model = claude({ apiKey: "test-key", fetch: (async () => sse(turn)) as typeof fetch });
    const response = await model.complete({ system: "", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], maxTokens: 100, onText: (text) => seen.push(text) });
    expect(seen).toEqual(["Hel", "lo"]);
    expect(response.content).toEqual([{ type: "text", text: "Hello" }]);
  });
});
