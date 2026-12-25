import { beforeEach, describe, expect, it, vi } from "vitest";
import { echoAgent } from "../examples/echo/agent.js";
import { AgentStore, createAdminApi, defineAgent, type AdminApi, type ModelOptionsView, type SwitchableModel } from "../src/index.js";
import { claude, switchableModel, type ModelConfig } from "../src/models/index.js";
import { secretsFrom } from "../src/ports.js";
import { createVault } from "../src/runtime/vault.js";
import { createHarness, nodeSqliteStore, reply, scriptedModel, type Harness } from "../src/testing/index.js";

const TOKEN = "t".repeat(40);
const OPENAI_KEY = "sk-proj-openai0123456789";
const CLAUDE_KEY = "sk-ant-claude0123456789";
const VARS = { MODEL_PROVIDER: "openai", MODEL_NAME: "gpt-6-luna" };
const BOTH = { openai: OPENAI_KEY, claude: CLAUDE_KEY };

const supported = (value: boolean) => ({ supported: value });
function claudeModel(id: string, created_at: string, options: { image?: boolean; adaptive?: boolean; levels?: string[]; lifecycle?: string } = {}) {
  const levels = options.levels ?? ["low", "medium", "high", "xhigh", "max"];
  return {
    type: "model",
    id,
    display_name: id,
    created_at,
    lifecycle: options.lifecycle ?? "active",
    capabilities: {
      image_input: supported(options.image ?? true),
      thinking: { supported: true, types: { adaptive: supported(options.adaptive ?? true), enabled: supported(false) } },
      effort: { supported: levels.length > 0, ...Object.fromEntries(["low", "medium", "high", "xhigh", "max"].map((level) => [level, supported(levels.includes(level))])) },
    },
  };
}

const OPENAI_MODELS = [
  { id: "gpt-6-luna", created: 100 },
  { id: "gpt-6.3-astra", created: 400 },
  { id: "gpt-6.2-sol", created: 300 },
  ...["gpt-6.2-sol-2026-08-01", "gpt-4-0613", "gpt-3.5-turbo-0125", "gpt-6-audio", "gpt-image-3", "gpt-realtime-2", "gpt-5-transcribe", "gpt-5-mini-tts", "gpt-5-search-api", "gpt-live-1.2", "gpt-6-live", "gpt-6.1-codex", "gpt-6.1-codex-mini", "gpt-5-chat-latest", "gpt-oss-120b"].map((id) => ({ id, created: 500 })),
  { id: "o3", created: 500 },
  { id: "text-embedding-3-large", created: 500 },
  { id: "gpt-5.1", created: 500, shutdown_date: "2026-01-01" },
  { id: "gpt-5.2", created: 50, shutdown_date: "2999-01-01" },
];

interface Sent {
  url: string;
  method: string;
  key: string | null;
  body: Record<string, unknown>;
}

/** Both providers' APIs. A handler for a path replaces its normal answer. */
function fakeProviders() {
  const sent: Sent[] = [];
  const override: Record<string, (request: Sent) => Response | Promise<Response> | undefined> = {};
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const request: Sent = {
      url: String(input),
      method: init?.method ?? "GET",
      key: headers.get("authorization"),
      body: init?.body ? JSON.parse(String(init.body)) : {},
    };
    sent.push(request);
    const url = new URL(request.url);
    const special = await override[`${url.hostname}${url.pathname}`]?.(request);
    if (special) return special;
    switch (`${url.hostname}${url.pathname}`) {
      case "api.openai.com/v1/models":
        return json(200, { object: "list", data: OPENAI_MODELS });
      case "api.openai.com/v1/responses":
        return json(200, { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: `from ${String(request.body.model)}` }] }], usage: { input_tokens: 1, output_tokens: 1 } });
      case "api.anthropic.com/v1/models": {
        const second = url.searchParams.get("after_id") === "claude-text-only";
        return json(200, {
          data: second
            ? [claudeModel("claude-sonnet-5-6", "2026-12-01T00:00:00Z"), claudeModel("claude-opus-4-6", "2026-02-01T00:00:00Z", { levels: ["low", "medium", "high", "max"] }), claudeModel("claude-old", "2026-11-01T00:00:00Z", { lifecycle: "retired" })]
            : [claudeModel("claude-haiku-4-5", "2025-10-01T00:00:00Z", { adaptive: false, levels: [] }), claudeModel("claude-text-only", "2026-01-01T00:00:00Z", { image: false })],
          has_more: !second,
          first_id: "x",
          last_id: second ? "claude-old" : "claude-text-only",
        });
      }
      case "api.anthropic.com/v1/messages": {
        const events = [
          { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "x", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } },
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `from ${String(request.body.model)}` } },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
          { type: "message_stop" },
        ];
        return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
      }
      default:
        throw new Error(`unexpected fetch ${request.url}`);
    }
  }) as typeof globalThis.fetch;
  return { fetch, sent, override, json, models: () => sent.filter(({ url }) => url.includes("/models")), calls: () => sent.filter(({ method }) => method === "POST") };
}

let h: Harness;
let api: AdminApi;
let web: ReturnType<typeof fakeProviders>;
let responses: string[];

interface Setup {
  /** The saved keys by provider. */
  keys?: Record<string, string>;
  vars?: Record<string, string>;
  config?: Partial<ModelConfig>;
  store?: ReturnType<typeof nodeSqliteStore>;
}

async function setup({ keys = BOTH, vars = VARS, config, store = nodeSqliteStore() }: Setup = {}) {
  web = fakeProviders();
  await start(switchableModel(secretsFrom(vars), config, { fetch: web.fetch }), store);
  await saveKeys(store, keys);
  return store;
}

async function saveKeys(store: ReturnType<typeof nodeSqliteStore>, keys: Record<string, string>) {
  const saved = new AgentStore(store, echoAgent.name);
  for (const provider of ["openai", "claude"]) {
    await saved.deleteProviderKey(provider);
    if (keys[provider]) {
      const sealed = await createVault(TOKEN, "provider keys")!.seal(keys[provider], [echoAgent.name, provider]);
      await saved.saveProviderKey({ provider, sealed, createdAt: 0, createdBy: "Lan" });
    }
  }
}

async function start(model: Parameters<typeof createHarness>[0]["model"], store = nodeSqliteStore(), agent = echoAgent) {
  h = await createHarness({ agent, model, store, fallbackEncryptionKey: TOKEN });
  await h.start();
  api = createAdminApi(h.runtime, { token: TOKEN });
  responses = [];
}

async function call(method: string, path: string, body?: unknown) {
  const response = await api(
    new Request(`https://agent.test/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, "x-agent-actor": "Lan" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  const text = await response!.text();
  responses.push(text);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- response bodies are checked by assertions
  return { status: response!.status, body: JSON.parse(text) as any };
}

async function ask(): Promise<string | undefined> {
  const question = await h.say("hi", { as: h.staff });
  return h.repliesAfter(question)[0]?.content;
}

const SONNET = { provider: "claude", model: "claude-sonnet-5-6", effort: "max" };
const choose = (choice: unknown, version = 0) => call("PUT", "/model", { choice, version });
const optionsOf = async (provider: string, query = "") =>
  ((await call("GET", `/model/options${query}`)).body as ModelOptionsView).providers.find(({ id }) => id === provider)!;

beforeEach(async () => {
  await setup();
});

describe("the model in use", () => {
  it("is the deployment's until someone changes it, and says which providers have a key", async () => {
    expect((await call("GET", "/model")).body).toMatchObject({
      provider: "openai",
      model: "gpt-6-luna",
      effort: null,
      version: 0,
      isDefault: true,
      editable: true,
      deployment: { provider: "openai", model: "gpt-6-luna", effort: null },
      providers: [
        { id: "openai", connected: true },
        { id: "claude", connected: true },
      ],
      updatedAt: null,
    });
    expect(await ask()).toBe("from gpt-6-luna");
    expect(web.calls()[0]!.body).not.toHaveProperty("reasoning");
  });

  it("changes from the next question, after a check with a tool, and is audited", async () => {
    expect(await choose(SONNET)).toMatchObject({ status: 200, body: { ...SONNET, version: 1, isDefault: false, updatedBy: "Lan" } });
    expect(web.calls()).toHaveLength(1);
    expect(web.calls()[0]).toMatchObject({ key: `Bearer ${CLAUDE_KEY}`, body: { model: "claude-sonnet-5-6", output_config: { effort: "max" }, tools: [{ name: "ping" }] } });
    expect(await ask()).toBe("from claude-sonnet-5-6");
    const audit = await h.audit();
    expect(audit.find(({ kind }) => kind === "model_change")).toMatchObject({ actorId: "Lan", data: { version: 1, change: "edited", ...SONNET, from: { model: "gpt-6-luna" } } });
    expect(audit.find(({ kind }) => kind === "reply")).toMatchObject({ data: { provider: "claude", model: "claude-sonnet-5-6" } });
  });

  it("survives a deploy", async () => {
    const store = await setup();
    await choose(SONNET);
    await setup({ store });
    expect(await ask()).toBe("from claude-sonnet-5-6");
  });

  it("goes back to the deployment's model without a check, and keeps every change", async () => {
    await choose(SONNET);
    const before = web.sent.length;
    expect((await choose(null, 1)).body).toMatchObject({ provider: "openai", model: "gpt-6-luna", version: 2, isDefault: true });
    expect(web.sent).toHaveLength(before);
    expect(await ask()).toBe("from gpt-6-luna");
    expect((await call("GET", "/model/history")).body.versions).toMatchObject([
      { version: 2, choice: null, createdBy: "Lan" },
      { version: 1, choice: SONNET, createdBy: "Lan" },
    ]);
  });

  it("refuses a change that started from an older version, before it costs a request", async () => {
    await choose(SONNET);
    const before = web.sent.length;
    expect(await choose({ provider: "openai", model: "gpt-6.2-sol" })).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
    expect(web.sent).toHaveLength(before);
  });

  it("refuses the later of two changes that were checked at the same time", async () => {
    const results = await Promise.all([choose(SONNET), choose({ provider: "openai", model: "gpt-6.2-sol" })]);
    expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect((await call("GET", "/model/history")).body.versions).toHaveLength(1);
  });

  it("keeps one model for all the steps of a run", async () => {
    const steps = scriptedModel();
    const other = scriptedModel(reply("from the new model"));
    const source: SwitchableModel = {
      deployment: { provider: "openai", model: "one", effort: null },
      providers: () => ["openai", "claude"].map((id) => ({ id, name: id, efforts: [] })),
      client: ({ provider }) => (provider === "openai" ? steps : other),
      check: async () => {},
      list: async () => [],
    };
    const store = nodeSqliteStore();
    await start(source, store, defineAgent({ ...echoAgent, access: { ...echoAgent.access, roles: [] } }));
    await saveKeys(store, BOTH);
    steps.push(async () => {
      expect((await choose({ provider: "claude", model: "two" })).status).toBe(200);
      return { content: [{ type: "tool_call", id: "1", name: "echo", input: { text: "x" } }], stop: "tool_calls", usage: { inputTokens: 1, outputTokens: 1 } };
    }, reply("from the old model"));
    expect(await ask()).toBe("from the old model");
    expect(steps.requests).toHaveLength(2);
    expect(await ask()).toBe("from the new model");
  });

  it("is used by scheduled runs, which record it", async () => {
    const store = nodeSqliteStore();
    await start(switchableModel(secretsFrom(VARS), undefined, { fetch: web.fetch }), store, defineAgent({ ...echoAgent, schedules: { enabled: true, tools: ["echo"] } }));
    await saveKeys(store, BOTH);
    await choose(SONNET);
    const created = await call("POST", "/schedules", { name: "Weekly", channelId: echoAgent.access.channels[0], prompt: "hi", tools: ["echo"], cron: "0 9 * * 1" });
    await call("POST", `/schedules/${created.body.id}/run`);
    await h.drain();
    expect((await h.audit()).find(({ kind }) => kind === "reply")).toMatchObject({ data: { schedule: created.body.id, provider: "claude", model: "claude-sonnet-5-6" } });
  });

  it("is only shown when the host builds the client", async () => {
    await start(scriptedModel(reply("ok")));
    expect((await call("GET", "/model")).body).toMatchObject({ model: "scripted", provider: null, editable: false, deployment: null, providers: [] });
    expect((await choose(SONNET)).status).toBe(409);
    expect((await call("GET", "/model/options")).body).toEqual({ providers: [] });
    expect((await call("GET", "/model/history")).body).toEqual({ versions: [] });
    expect(await ask()).toBe("ok");
    expect((await h.audit()).find(({ kind }) => kind === "reply")!.data).toMatchObject({ model: "scripted" });
  });
});

describe("a change that cannot be used", () => {
  const refuse = (host: string, status: number, body: unknown) => (web.override[host] = () => web.json(status, body));

  it("saves nothing when the provider refuses the check, and gives its reason", async () => {
    refuse("api.anthropic.com/v1/messages", 400, { type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low." } });
    expect(await choose(SONNET)).toMatchObject({ status: 422, body: { error: { code: "check_failed", message: "Your credit balance is too low" } } });
    expect((await call("GET", "/model")).body).toMatchObject({ model: "gpt-6-luna", version: 0 });
    expect((await call("GET", "/model/history")).body.versions).toEqual([]);
    expect((await h.audit()).some(({ kind }) => kind === "model_change")).toBe(false);
  });

  it("does not retry a check", async () => {
    refuse("api.openai.com/v1/responses", 500, { error: { message: "overloaded" } });
    refuse("api.anthropic.com/v1/messages", 529, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } });
    expect((await choose({ provider: "openai", model: "gpt-6.2-sol" })).body.error.message).toBe("overloaded");
    expect((await choose(SONNET)).body.error.message).toBe("Overloaded");
    expect(web.calls()).toHaveLength(2);
  });

  it.each([
    ["the key", OPENAI_KEY],
    ["a starred key", "sk-proj-********6789"],
    ["another key", "sk-svcacct-abcdef"],
  ])("never repeats %s that the provider quotes", async (_, quoted) => {
    refuse("api.openai.com/v1/responses", 403, { error: { message: `Key ${quoted} lacks access` } });
    expect((await choose({ provider: "openai", model: "gpt-6.2-sol" })).body.error.message).toBe("Key [key] lacks access");
    refuse("api.openai.com/v1/responses", 401, { error: { message: `Incorrect API key provided: ${quoted}.` } });
    expect((await choose({ provider: "openai", model: "gpt-6.2-sol" })).body.error.message).toBe("OpenAI does not accept the key");
  });

  it("says so when the provider cannot be reached or does not answer", async () => {
    web.override["api.openai.com/v1/responses"] = () => Promise.reject(new TypeError("fetch failed"));
    expect((await choose({ provider: "openai", model: "gpt-6.2-sol" })).body.error.message).toBe("OpenAI could not be reached");
    web.override["api.openai.com/v1/responses"] = () => Promise.reject(new DOMException("timed out", "TimeoutError"));
    expect((await choose({ provider: "openai", model: "gpt-6.2-sol" })).body.error.message).toBe("OpenAI did not answer in time");
    web.override["api.anthropic.com/v1/messages"] = () => Promise.reject(new TypeError("fetch failed"));
    expect((await choose(SONNET)).body.error.message).toBe("Anthropic could not be reached");
  });

  it("refuses a provider without a key, and lists nothing for it", async () => {
    await setup({ keys: { openai: OPENAI_KEY } });
    const response = await choose(SONNET);
    expect(response).toMatchObject({ status: 422, body: { error: { message: "Anthropic has no API key; enter one on the Model page" } } });
    expect(await optionsOf("claude")).toMatchObject({ connected: false, models: [], error: null });
    expect(web.sent.some(({ url }) => url.includes("anthropic"))).toBe(false);
  });

  it.each([
    ["an unknown provider", { provider: "gemini", model: "x" }, "choice.provider"],
    ["no model", { provider: "openai" }, "choice.model"],
    ["a strange model id", { provider: "openai", model: "a b" }, "choice.model"],
    ["another provider's effort", { provider: "claude", model: "claude-sonnet-5-6", effort: "none" }, "choice.effort"],
  ])("refuses %s", async (_, choice, field) => {
    const response = await choose(choice);
    expect(response.status).toBe(422);
    expect(response.body.error.fields).toHaveProperty([field]);
    expect(web.sent).toEqual([]);
  });

  it("does not switch provider on its own when the chosen one loses its key", async () => {
    const store = await setup();
    await choose(SONNET);
    await setup({ keys: { openai: OPENAI_KEY }, store });
    expect(await ask()).toMatch(/went wrong/);
    expect(web.calls()).toEqual([]);
    expect((await call("GET", "/model")).body).toMatchObject({ provider: "claude", providers: [{ connected: true }, { connected: false }] });
  });
});

describe("effort", () => {
  it.each(["none", "low", "medium", "high", "xhigh", "max"])("sends OpenAI %s as saved", async (effort) => {
    await choose({ provider: "openai", model: "gpt-6-luna", effort });
    expect(web.calls()[0]!.body.reasoning).toEqual({ effort });
  });

  it("sends neither provider an effort for the model's default", async () => {
    await choose({ provider: "openai", model: "gpt-6.2-sol", effort: null });
    await choose({ ...SONNET, effort: null }, 1);
    await ask();
    expect(web.calls()).toHaveLength(3);
    for (const { body } of web.calls()) {
      expect(body).not.toHaveProperty("reasoning");
      expect(body).not.toHaveProperty("output_config");
    }
  });

  it("shows what a deployment on the shared scale really sends", async () => {
    await setup({ vars: {}, config: { provider: "claude", effort: "minimal" } });
    expect((await call("GET", "/model")).body).toMatchObject({ model: "claude-opus-5-5", effort: "low" });
    await setup({ vars: {}, config: { provider: "claude" } });
    expect((await call("GET", "/model")).body.effort).toBe("medium");
  });
});

describe("the models to choose from", () => {
  it("lists OpenAI's general models by name, newest first", async () => {
    expect(await optionsOf("openai")).toMatchObject({
      models: ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-luna", "gpt-5.2"].map((id) => ({ id, efforts: null })),
      efforts: ["none", "low", "medium", "high", "xhigh", "max"],
      error: null,
    });
  });

  it("shows a specialized OpenAI model only while it is in use", async () => {
    await setup({ vars: { ...VARS, MODEL_NAME: "gpt-live-1.2" } });
    expect((await optionsOf("openai")).models.map(({ id }) => id)).toEqual(["gpt-live-1.2", "gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-luna", "gpt-5.2"]);
  });

  it("lists every page of Anthropic's models that take images and adaptive thinking, with their effort levels", async () => {
    expect((await optionsOf("claude")).models).toEqual([
      { id: "claude-sonnet-5-6", efforts: ["low", "medium", "high", "xhigh", "max"] },
      { id: "claude-opus-4-6", efforts: ["low", "medium", "high", "max"] },
    ]);
  });

  it("keeps a list for an hour, unless asked to refresh", async () => {
    await optionsOf("openai");
    const once = web.models().length;
    h.clock.advance(59 * 60_000);
    await optionsOf("openai");
    expect(web.models()).toHaveLength(once);
    await optionsOf("openai", "?refresh=true");
    expect(web.models()).toHaveLength(once * 2);
    h.clock.advance(60 * 60_000);
    await optionsOf("openai");
    expect(web.models()).toHaveLength(once * 3);
  });

  it("reports one provider's failure without losing the other, the old list or the model in use", async () => {
    web.override["api.openai.com/v1/models"] = () => web.json(403, { error: { message: `No access for ${OPENAI_KEY}` } });
    expect(await optionsOf("openai")).toMatchObject({ models: [{ id: "gpt-6-luna" }], listedAt: null, error: "No access for [key]" });
    expect((await optionsOf("claude")).models).toHaveLength(2);
    delete web.override["api.openai.com/v1/models"];
    expect(await optionsOf("openai")).toMatchObject({ error: null });
    web.override["api.openai.com/v1/models"] = () => web.json(500, {});
    const stale = await optionsOf("openai", "?refresh=true");
    expect(stale).toMatchObject({ error: "HTTP 500", listedAt: expect.any(String) });
    expect(stale.models).toHaveLength(4);
    expect(await ask()).toBe("from gpt-6-luna");
  });

  it("always has the model in use", async () => {
    await setup({ vars: { ...VARS, MODEL_NAME: "gpt-custom-tts" } });
    expect((await optionsOf("openai")).models[0]).toEqual({ id: "gpt-custom-tts", efforts: null });
  });
});

it("uses the deployment's base URL for its own provider only", async () => {
  await setup({ vars: {}, config: { provider: "openai", model: "gpt-6-luna", baseURL: "https://proxy.test/v1/" } });
  web.override["proxy.test/v1/models"] = () => web.json(200, { data: [] });
  await call("GET", "/model/options");
  expect(web.models().map(({ url }) => new URL(url).hostname)).toEqual(expect.arrayContaining(["proxy.test", "api.anthropic.com"]));
  expect(web.models().some(({ url }) => url.includes("openai.com"))).toBe(false);
});

it("keeps both keys out of every response", async () => {
  for (const path of ["/model", "/model/options", "/model/history", "/agent"]) await call("GET", path);
  await choose(SONNET);
  await choose({ provider: "openai", model: "gpt-6.2-sol", effort: "low" }, 1);
  await choose(null, 2);
  for (const text of responses) {
    expect(text).not.toContain(OPENAI_KEY);
    expect(text).not.toContain(CLAUDE_KEY);
  }
});

it("sends Claude Haiku no server-side fallback", async () => {
  web = fakeProviders();
  const request = { system: "s", messages: [], tools: [], maxTokens: 10 };
  await claude({ apiKey: "k", model: "claude-haiku-5-5", fetch: web.fetch }).complete(request);
  await claude({ apiKey: "k", model: "claude-sonnet-5-6", fetch: web.fetch }).complete(request);
  expect(web.sent.map(({ body }) => body.fallbacks)).toEqual([undefined, "default"]);
});

it("gives up on a provider that never answers", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort(new DOMException("timed out", "TimeoutError")));
  try {
    const hanging = ((_: unknown, init?: RequestInit) => new Promise((_resolve, reject) => (init!.signal!.aborted ? reject(init!.signal!.reason as Error) : undefined))) as typeof fetch;
    const model = switchableModel(secretsFrom(VARS), undefined, { fetch: hanging });
    await expect(model.check(SONNET, CLAUDE_KEY)).rejects.toThrow("Anthropic did not answer in time");
    await expect(model.list("openai", OPENAI_KEY)).rejects.toThrow("OpenAI did not answer in time");
  } finally {
    timeout.mockRestore();
  }
});
