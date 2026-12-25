import { describe, expect, it } from "vitest";
import { openai, toInputItems } from "../src/models/openai/index.js";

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

const answer = (output: unknown[], extra: Record<string, unknown> = {}) => ({
  status: "completed",
  output,
  usage: { input_tokens: 12, output_tokens: 3 },
  ...extra,
});
const text = (value: string) => ({
  type: "message",
  role: "assistant",
  content: [{ type: "output_text", text: value }],
});

const empty = { system: "", messages: [], tools: [], maxTokens: 10 };

describe("the OpenAI model client", () => {
  it("sends instructions, history, images and tools to the Responses API, storing nothing", async () => {
    const { fetch, sent } = fakeFetch([
      { status: 200, body: answer([text("Five.")]) },
    ]);
    const model = openai({
      apiKey: "k",
      model: "test-model",
      effort: "medium",
      fetch,
    });
    expect(model.id).toBe("test-model");
    const response = await model.complete({
      system: "sys",
      messages: [
        {
          role: "user",
          content: [
            { type: "image", url: "https://cdn.test/a.png" },
            { type: "text", text: "how many?" },
          ],
        },
        {
          role: "assistant",
          content: [
            { type: "text", text: "Checking." },
            {
              type: "tool_call",
              id: "c1",
              name: "query",
              input: { sql: "SELECT 1" },
            },
          ],
        },
        {
          role: "user",
          content: [{ type: "tool_result", toolCallId: "c1", content: "5" }],
        },
      ],
      tools: [
        { name: "query", description: "d", inputSchema: { type: "object" } },
      ],
      maxTokens: 1000,
    });
    expect(response).toEqual({
      content: [{ type: "text", text: "Five." }],
      raw: [text("Five.")],
      stop: "end",
      usage: { inputTokens: 12, outputTokens: 3 },
    });
    const body = JSON.parse(sent[0]!.init.body as string);
    expect(sent[0]!.url).toBe("https://api.openai.com/v1/responses");
    expect(
      (sent[0]!.init.headers as Record<string, string>).authorization,
    ).toBe("Bearer k");
    expect(body).toMatchObject({
      model: "test-model",
      instructions: "sys",
      max_output_tokens: 1000,
      reasoning: { effort: "medium" },
      store: false,
      include: ["reasoning.encrypted_content"],
    });
    expect(body.tools).toEqual([
      {
        type: "function",
        name: "query",
        description: "d",
        parameters: { type: "object" },
      },
    ]);
    expect(body.input).toEqual([
      {
        type: "message",
        role: "user",
        content: [
          { type: "input_image", image_url: "https://cdn.test/a.png" },
          { type: "input_text", text: "how many?" },
        ],
      },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Checking." }],
      },
      {
        type: "function_call",
        call_id: "c1",
        name: "query",
        arguments: '{"sql":"SELECT 1"}',
      },
      { type: "function_call_output", call_id: "c1", output: "5" },
    ]);
  });

  it("leaves out reasoning and tools when unset, and honours baseURL", async () => {
    const { fetch, sent } = fakeFetch([
      { status: 200, body: answer([text("ok")]) },
    ]);
    await openai({
      apiKey: "k",
      model: "m",
      baseURL: "https://proxy.test/v1/",
      fetch,
    }).complete(empty);
    const body = JSON.parse(sent[0]!.init.body as string);
    expect(sent[0]!.url).toBe("https://proxy.test/v1/responses");
    expect(body).not.toHaveProperty("reasoning");
    expect(body).not.toHaveProperty("tools");
  });

  it("returns tool calls with parsed arguments, and replays the raw output with its reasoning", async () => {
    const reasoning = {
      type: "reasoning",
      id: "rs_1",
      summary: [],
      encrypted_content: "enc",
    };
    const output = [
      reasoning,
      {
        type: "function_call",
        id: "fc_1",
        call_id: "c2",
        name: "list_issues",
        arguments: '{"state":"open"}',
      },
      {
        type: "function_call",
        id: "fc_2",
        call_id: "c3",
        name: "broken",
        arguments: "{oops",
      },
    ];
    const { fetch, sent } = fakeFetch([
      { status: 200, body: answer(output) },
      { status: 200, body: answer([text("Done.")]) },
    ]);
    const model = openai({ apiKey: "k", model: "m", fetch });
    const first = await model.complete(empty);
    expect(first.stop).toBe("tool_calls");
    expect(first.content).toEqual([
      {
        type: "tool_call",
        id: "c2",
        name: "list_issues",
        input: { state: "open" },
      },
      {
        type: "tool_call",
        id: "c3",
        name: "broken",
        input: { _unparsed_arguments: "{oops" },
      },
    ]);
    await model.complete({
      ...empty,
      messages: [
        { role: "user", content: [{ type: "text", text: "open issues?" }] },
        { role: "assistant", content: first.content, raw: first.raw },
        {
          role: "user",
          content: [
            { type: "tool_result", toolCallId: "c2", content: "[]" },
            {
              type: "tool_result",
              toolCallId: "c3",
              content: "bad input",
              isError: true,
            },
          ],
        },
      ],
    });
    const input = JSON.parse(sent[1]!.init.body as string).input;
    expect(input).toEqual([
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "open issues?" }],
      },
      ...output,
      { type: "function_call_output", call_id: "c2", output: "[]" },
      {
        type: "function_call_output",
        call_id: "c3",
        output: "Error: bad input",
      },
    ]);
  });

  it("maps refusals, content filters and length cut-offs", async () => {
    const { fetch } = fakeFetch([
      {
        status: 200,
        body: answer([
          {
            type: "message",
            role: "assistant",
            content: [{ type: "refusal", refusal: "no" }],
          },
        ]),
      },
      {
        status: 200,
        body: answer([], {
          status: "incomplete",
          incomplete_details: { reason: "content_filter" },
        }),
      },
      {
        status: 200,
        body: answer([text("…")], {
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
        }),
      },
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
      { status: 200, body: answer([text("ok")]) },
    ]);
    const response = await openai({
      apiKey: "k",
      model: "m",
      fetch: ok.fetch,
      retryDelayMs: 0,
    }).complete(empty);
    expect(response.content).toEqual([{ type: "text", text: "ok" }]);
    expect(ok.sent).toHaveLength(3);

    const bad = fakeFetch([{ status: 401, body: { error: "bad key" } }]);
    await expect(
      openai({ apiKey: "k", model: "m", fetch: bad.fetch }).complete(empty),
    ).rejects.toThrow(/OpenAI 401/);
    expect(bad.sent).toHaveLength(1);

    const down = fakeFetch([
      { status: 500, body: {} },
      { status: 500, body: {} },
    ]);
    await expect(
      openai({
        apiKey: "k",
        model: "m",
        fetch: down.fetch,
        retries: 1,
        retryDelayMs: 0,
      }).complete(empty),
    ).rejects.toThrow(/OpenAI 500/);
    expect(down.sent).toHaveLength(2);
  });

  it("puts tool results before the user's next words and marks errors", () => {
    const items = toInputItems([
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            toolCallId: "a",
            content: "permission denied",
            isError: true,
          },
          { type: "text", text: "try again" },
        ],
      },
    ]);
    expect(items).toEqual([
      {
        type: "function_call_output",
        call_id: "a",
        output: "Error: permission denied",
      },
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "try again" }],
      },
    ]);
  });

  it("streams the text to a caller that takes it, and still returns the whole response", async () => {
    const whole = answer([text("Năm người.")]);
    const stream = (...events: unknown[]) => {
      const bytes = new TextEncoder().encode(
        events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""),
      );
      const sent: Record<string, unknown>[] = [];
      const model = openai({
        apiKey: "k",
        model: "m",
        fetch: (async (_url: RequestInfo | URL, init?: RequestInit) => {
          sent.push(JSON.parse(init!.body as string));
          // One byte at a time, so events and letters are cut in the middle.
          return new Response(
            new ReadableStream({
              start(controller) {
                for (const byte of bytes)
                  controller.enqueue(new Uint8Array([byte]));
                controller.close();
              },
            }),
          );
        }) as typeof fetch,
      });
      return { model, sent };
    };
    const seen: string[] = [];
    const onText = (part: string) => void seen.push(part);
    const { model, sent } = stream(
      { type: "response.created", response: { status: "in_progress" } },
      { type: "response.output_text.delta", delta: "Năm " },
      { type: "response.output_text.delta", delta: "người." },
      { type: "response.completed", response: whole },
    );
    expect(await model.complete({ ...empty, onText })).toMatchObject({
      content: [{ type: "text", text: "Năm người." }],
      raw: whole.output,
      stop: "end",
      usage: { inputTokens: 12, outputTokens: 3 },
    });
    expect(sent[0]).toMatchObject({ stream: true, store: false });
    expect(seen).toEqual(["Năm ", "người."]);

    const failed = stream({
      type: "response.failed",
      response: { error: { message: "overloaded" } },
    });
    await expect(failed.model.complete({ ...empty, onText })).rejects.toThrow(
      "overloaded",
    );
    await expect(
      stream({ type: "response.created" }).model.complete({ ...empty, onText }),
    ).rejects.toThrow("ended before");
  });
});
