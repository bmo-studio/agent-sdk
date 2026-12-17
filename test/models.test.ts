import { describe, expect, it } from "vitest";
import { modelFromConfig, resolveModelConfig } from "../src/models/index.js";
import { secretsFrom } from "../src/ports.js";

function recorder(body: unknown, headers: Record<string, string> = {}) {
  const sent: {
    url: string;
    body: Record<string, unknown>;
    headers: Headers;
  }[] = [];
  const fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    sent.push({
      url: String(url),
      body: JSON.parse(String(init?.body)),
      headers: new Headers(init?.headers),
    });
    return new Response(
      typeof body === "string" ? body : JSON.stringify(body),
      { headers: { "content-type": "application/json", ...headers } },
    );
  }) as typeof globalThis.fetch;
  return { fetch, sent };
}

const openaiReply = {
  status: "completed",
  output: [
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "hi" }],
    },
  ],
  usage: { input_tokens: 1, output_tokens: 1 },
};

function claudeReply(): string {
  const events = [
    {
      type: "message_start",
      message: {
        id: "m",
        type: "message",
        role: "assistant",
        model: "x",
        content: [],
        stop_reason: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "hi" },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ];
  return events
    .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
    .join("");
}

const request = {
  system: "s",
  messages: [
    { role: "user" as const, content: [{ type: "text" as const, text: "q" }] },
  ],
  tools: [],
  maxTokens: 100,
};

describe("choosing a model by config", () => {
  it("builds an OpenAI client from a config, with the key from the named secret and effort mapped", async () => {
    const { fetch, sent } = recorder(openaiReply);
    const secrets = secretsFrom({ OPEN_AI_KEY: "sk-test" });
    const model = modelFromConfig(
      secrets,
      {
        provider: "openai",
        model: "gpt-6-luna",
        effort: "max",
        apiKeySecret: "OPEN_AI_KEY",
      },
      { fetch },
    );
    expect(model.id).toBe("gpt-6-luna");
    expect((await model.complete(request)).content).toEqual([
      { type: "text", text: "hi" },
    ]);
    expect(sent[0]!.headers.get("authorization")).toBe("Bearer sk-test");
    expect(sent[0]!.body).toMatchObject({
      model: "gpt-6-luna",
      reasoning: { effort: "high" },
    });
  });

  it("builds a Claude client with its defaults and maps minimal effort to low", async () => {
    const response = claudeReply();
    const sent: Record<string, unknown>[] = [];
    const fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(response, {
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof globalThis.fetch;
    const model = modelFromConfig(
      secretsFrom({ ANTHROPIC_API_KEY: "a" }),
      { provider: "claude", effort: "minimal" },
      { fetch },
    );
    expect(model.id).toBe("claude-opus-5-5");
    expect((await model.complete(request)).content).toEqual([
      { type: "text", text: "hi" },
    ]);
    expect(sent[0]).toMatchObject({
      model: "claude-opus-5-5",
      output_config: { effort: "low" },
    });
  });

  it("lets the MODEL_* vars choose or override the model", () => {
    const vars = secretsFrom({
      MODEL_PROVIDER: "openai",
      MODEL_NAME: "gpt-6-luna",
      MODEL_EFFORT: "low",
      MODEL_API_KEY_SECRET: "OPEN_AI_KEY",
    });
    expect(resolveModelConfig(vars)).toEqual({
      provider: "openai",
      model: "gpt-6-luna",
      effort: "low",
      apiKeySecret: "OPEN_AI_KEY",
    });
    expect(
      resolveModelConfig(secretsFrom({ MODEL_NAME: "claude-sonnet-5-5" }), {
        provider: "claude",
        effort: "high",
      }),
    ).toEqual({
      provider: "claude",
      model: "claude-sonnet-5-5",
      effort: "high",
    });
  });

  it("drops the config's provider-specific fields when the vars switch provider", () => {
    const config = {
      provider: "openai" as const,
      model: "gpt-6-luna",
      effort: "high" as const,
      apiKeySecret: "OPEN_AI_KEY",
      baseURL: "https://proxy.test",
    };
    expect(
      resolveModelConfig(secretsFrom({ MODEL_PROVIDER: "claude" }), config),
    ).toEqual({ provider: "claude", effort: "high" });
    expect(
      resolveModelConfig(secretsFrom({ MODEL_PROVIDER: "openai" }), config),
    ).toEqual(config);
  });

  it("refuses an unknown provider or effort, a missing provider, OpenAI without a model, and a missing key", () => {
    expect(() =>
      resolveModelConfig(secretsFrom({ MODEL_PROVIDER: "gemini" })),
    ).toThrow(/unknown model provider "gemini"/);
    expect(() =>
      resolveModelConfig(secretsFrom({ MODEL_EFFORT: "huge" }), {
        provider: "claude",
      }),
    ).toThrow(/unknown model effort/);
    expect(() => resolveModelConfig(secretsFrom({}))).toThrow(
      /no model provider/,
    );
    expect(() =>
      modelFromConfig(secretsFrom({ OPENAI_API_KEY: "k" }), {
        provider: "openai",
      }),
    ).toThrow(/needs a model/);
    expect(() =>
      modelFromConfig(secretsFrom({}), { provider: "openai", model: "m" }),
    ).toThrow(/missing secret OPENAI_API_KEY/);
  });
});
