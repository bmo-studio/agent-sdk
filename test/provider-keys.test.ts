import { beforeEach, describe, expect, it } from "vitest";
import { echoAgent } from "../examples/echo/agent.js";
import { createAdminApi, defineAgent, defineTool, type AdminApi, type ModelView, type Tracer } from "../src/index.js";
import { switchableModel } from "../src/models/index.js";
import { secretsFrom } from "../src/ports.js";
import { createVault } from "../src/runtime/vault.js";
import { createHarness, nodeSqliteStore, reply, scriptedModel, type Harness } from "../src/testing/index.js";
import { z } from "zod";

const ADMIN_TOKEN = "t".repeat(40);
const OPENAI_KEY = "made-up-openai-0123456789";
const KEY = "made-up-anthropic-first-0123456789";
const KEY_2 = "made-up-anthropic-second-0123456789";
const VARS = { MODEL_PROVIDER: "openai", MODEL_NAME: "gpt-6-luna" };
const SONNET = { provider: "claude", model: "claude-sonnet-5-6", effort: null };

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let store: ReturnType<typeof nodeSqliteStore>;
let accepted: Set<string>;
let sent: { url: string; key: string }[];
let responses: string[];
let spans: string[];

/** Anthropic's and OpenAI's APIs; the first quotes a refused key back in full. */
const providers = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  const headers = new Headers(init?.headers);
  const key = headers.get("x-api-key") ?? headers.get("authorization")!.replace("Bearer ", "");
  sent.push({ url: `${url.hostname}${url.pathname}`, key });
  if (url.hostname === "api.openai.com") {
    if (url.pathname === "/v1/models") return json(200, { data: [{ id: "gpt-6-luna", created: 1 }] });
    return json(200, { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "from openai" }] }] });
  }
  if (!accepted.has(key)) return json(url.pathname === "/v1/models" ? 401 : 400, { type: "error", error: { type: "invalid_request_error", message: `Bad key ${key}` } });
  if (url.pathname === "/v1/models") {
    const yes = { supported: true };
    const capabilities = { image_input: yes, thinking: { supported: true, types: { adaptive: yes, enabled: yes } }, effort: { supported: true, low: yes, max: yes } };
    return json(200, { data: [{ type: "model", id: `for-${key.includes("second") ? "second" : "first"}`, created_at: "2026-12-01T00:00:00Z", lifecycle: "active", capabilities }], has_more: false });
  }
  const events = [
    { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "x", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "from claude" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}) as typeof fetch;

const tracer: Tracer = {
  span: async (name, attributes, run) => {
    spans.push(JSON.stringify({ name, attributes }));
    return run();
  },
  event: (name, attributes) => void spans.push(JSON.stringify({ name, attributes })),
};

interface Isolate {
  h: Harness;
  call(method: string, path: string, body?: unknown, token?: string): Promise<{ status: number; body: any }>; // eslint-disable-line @typescript-eslint/no-explicit-any
  ask(): Promise<string | undefined>;
}
const isolates: Harness[] = [];

/** One running copy of the agent; several share the store as Worker isolates share D1. */
async function isolate(options: { vars?: Record<string, string>; adminToken?: string; encryptionKey?: string; fixed?: boolean; agent?: typeof echoAgent } = {}): Promise<Isolate> {
  const h = await createHarness({
    agent: options.agent ?? echoAgent,
    model: options.fixed ? scriptedModel(reply("ok")) : switchableModel(secretsFrom(options.vars ?? VARS), undefined, { fetch: providers }),
    store,
    tracer,
    fallbackEncryptionKey: options.adminToken ?? ADMIN_TOKEN,
    ...(options.encryptionKey ? { encryptionKey: options.encryptionKey } : {}),
  });
  await h.start();
  isolates.push(h);
  const api: AdminApi = createAdminApi(h.runtime, { token: ADMIN_TOKEN, log: (line) => h.log.push(line) });
  return {
    h,
    async call(method, path, body, token = ADMIN_TOKEN) {
      const response = await api(
        new Request(`https://agent.test/api/v1/model${path}`, {
          method,
          headers: { authorization: `Bearer ${token}`, "x-agent-actor": "Lan" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
      const text = await response!.text();
      responses.push(text);
      return { status: response!.status, body: JSON.parse(text) };
    },
    async ask() {
      const question = await h.say("hi", { as: h.staff });
      return h.repliesAfter(question)[0]?.content;
    },
  };
}

const save = (on: Isolate, key = KEY) => on.call("PUT", "/keys/claude", { key });
const choose = (on: Isolate, choice: unknown, version: number) => on.call("PUT", "", { choice, version });
const claudeOf = (view: ModelView) => view.providers.find(({ id }) => id === "claude")!;
const modelsOf = async (on: Isolate) => (await on.call("GET", "/options")).body.providers[1].models.map((m: { id: string }) => m.id);
const saveOpenai = (on: Isolate) => on.call("PUT", "/keys/openai", { key: OPENAI_KEY });
const rows = () => store.all("SELECT * FROM agent_provider_keys WHERE provider = 'claude'");

let a: Isolate;

beforeEach(async () => {
  store = nodeSqliteStore();
  accepted = new Set([KEY, KEY_2]);
  sent = [];
  responses = [];
  spans = [];
  isolates.length = 0;
  a = await isolate();
  const sealed = await createVault(ADMIN_TOKEN, "provider keys")!.seal(OPENAI_KEY, [echoAgent.name, "openai"]);
  await store.run("INSERT INTO agent_provider_keys VALUES (?, 'openai', ?, 0, 'x')", [echoAgent.name, sealed]);
});

describe("saving a provider key", () => {
  it("checks it, connects the provider and lists its models", async () => {
    const saved = await save(a, `  ${KEY}\n`);
    expect(saved.status).toBe(200);
    expect(claudeOf(saved.body)).toMatchObject({ connected: true, savedKey: { savedBy: "Lan", savedAt: "2026-01-01T00:00:00.000Z", readable: true } });
    expect(sent).toEqual([{ url: "api.anthropic.com/v1/models", key: KEY }]);
    expect(await modelsOf(a)).toEqual(["for-first"]);
    expect(sent.filter(({ url }) => url.startsWith("api.anthropic.com"))).toHaveLength(1);
  });

  it("saves nothing when the provider refuses it, and does not quote it", async () => {
    const refused = await save(a, "made-up-wrong-0123456789");
    expect(refused).toMatchObject({ status: 422, body: { error: { code: "check_failed", message: "Anthropic does not accept the key" } } });
    expect(await rows()).toEqual([]);
    expect(await a.h.audit()).toEqual([]);
  });

  it("keeps the old key when its replacement is refused", async () => {
    await save(a);
    expect((await save(a, "made-up-wrong-0123456789")).status).toBe(422);
    await choose(a, SONNET, 0);
    expect(await a.ask()).toBe("from claude");
    expect(sent.at(-1)!.key).toBe(KEY);
  });

  it.each([
    ["nothing", {}],
    ["a short key", { key: "abc" }],
    ["a key with a space", { key: "made-up key-0123456789" }],
    ["another field", { key: KEY, provider: "openai" }],
  ])("refuses %s before asking the provider", async (_, body) => {
    expect((await a.call("PUT", "/keys/claude", body)).status).toBe(422);
    expect(sent).toEqual([]);
  });

  it("needs the admin token and a known provider", async () => {
    expect((await a.call("PUT", "/keys/claude", { key: KEY }, "x".repeat(40))).status).toBe(401);
    expect((await a.call("DELETE", "/keys/claude", undefined, "x".repeat(40))).status).toBe(401);
    expect((await a.call("PUT", "/keys/gemini", { key: KEY })).status).toBe(404);
    expect((await a.call("GET", "/keys/claude")).status).toBe(405);
    expect(sent).toEqual([]);
  });

  it("is off for a model built in code", async () => {
    const fixed = await isolate({ fixed: true });
    expect((await fixed.call("GET", "")).body).toMatchObject({ editable: false, canSaveKeys: false });
    expect((await save(fixed)).status).toBe(409);
    expect((await fixed.call("DELETE", "/keys/claude")).status).toBe(409);
    expect(await rows()).toEqual([]);
  });

  it("is off without anything to encrypt it with", async () => {
    const short = await isolate({ adminToken: "short" });
    expect((await short.call("GET", "")).body.canSaveKeys).toBe(false);
    expect((await save(short)).status).toBe(409);
    expect(sent).toEqual([]);
  });
});

describe("a deployment's API key secrets", () => {
  const secrets = { ...VARS, MODEL_API_KEY_SECRET: "OPEN_AI_KEY", OPEN_AI_KEY: "made-up-secret-1", OPENAI_API_KEY: "made-up-secret-2", ANTHROPIC_API_KEY: "made-up-secret-3" };

  it("are never used: a provider needs a key saved here", async () => {
    await store.run("DELETE FROM agent_provider_keys");
    const b = await isolate({ vars: secrets });
    expect((await b.call("GET", "")).body.providers).toMatchObject([{ id: "openai", connected: false, savedKey: null }, { id: "claude", connected: false, savedKey: null }]);
    expect((await b.call("GET", "/options")).body.providers).toMatchObject([{ connected: false, models: [{ id: "gpt-6-luna" }] }, { connected: false, models: [] }]);
    expect((await choose(b, SONNET, 0)).status).toBe(422);
    expect(await b.ask()).toMatch(/went wrong/);
    expect(JSON.stringify(await b.h.audit())).toContain("no OpenAI API key; enter one on the admin UI's Model page");
    expect(sent).toEqual([]);

    expect((await b.call("PUT", "/keys/openai", { key: OPENAI_KEY })).body.providers).toMatchObject([{ connected: true }, { connected: false }]);
    expect(await b.ask()).toBe("from openai");
    expect(new Set(sent.map(({ key }) => key))).toEqual(new Set([OPENAI_KEY]));
    expect((await b.call("DELETE", "/keys/openai")).status).toBe(409);
  });
});

describe("a saved key", () => {
  it("is used, replaced and removed from the next question in every isolate", async () => {
    const b = await isolate();
    expect(await modelsOf(b)).toEqual([]);
    await save(a);
    expect(await modelsOf(b)).toEqual(["for-first"]);
    expect((await choose(b, SONNET, 0)).status).toBe(200);
    expect(await a.ask()).toBe("from claude");
    expect(sent.at(-1)!.key).toBe(KEY);

    await save(a, KEY_2);
    expect(await b.ask()).toBe("from claude");
    expect(sent.at(-1)!.key).toBe(KEY_2);
    expect(await modelsOf(b)).toEqual([SONNET.model, "for-second"]);

    await choose(a, null, 1);
    expect((await a.call("DELETE", "/keys/claude")).status).toBe(200);
    expect(claudeOf((await b.call("GET", "")).body)).toMatchObject({ connected: false, savedKey: null });
    expect(await modelsOf(b)).toEqual([]);
    expect((await choose(b, SONNET, 2)).status).toBe(422);
    expect(await b.ask()).toBe("from openai");
  });

  it("cannot be removed while the model in use needs it", async () => {
    await save(a);
    await choose(a, SONNET, 0);
    expect(await a.call("DELETE", "/keys/claude")).toMatchObject({ status: 409, body: { error: { message: expect.stringContaining("in use") } } });
    expect(await a.ask()).toBe("from claude");
    await choose(a, null, 1);
    expect((await a.call("DELETE", "/keys/claude")).status).toBe(200);
    expect((await a.call("DELETE", "/keys/claude")).status).toBe(404);
  });

  it("has to be entered again after the admin token changes, without breaking anything else", async () => {
    await save(a);
    const b = await isolate({ adminToken: "n".repeat(40) });
    expect(claudeOf((await b.call("GET", "")).body)).toMatchObject({ connected: false, savedKey: { savedBy: "Lan", readable: false } });
    expect((await b.call("GET", "/options")).body.providers).toMatchObject([{ connected: false, error: null }, { connected: false, models: [], error: null }]);
    expect(await b.ask()).toMatch(/went wrong/);
    expect((await saveOpenai(b)).body.providers).toMatchObject([{ connected: true }, { connected: false }]);
    expect(await b.ask()).toBe("from openai");
    expect(claudeOf((await save(b, KEY_2)).body)).toMatchObject({ connected: true, savedKey: { readable: true } });
    await choose(b, SONNET, 0);
    expect(await b.ask()).toBe("from claude");
  });

  it("fails a question clearly when the provider in use has lost it, and never switches provider", async () => {
    await save(a);
    await choose(a, SONNET, 0);
    const b = await isolate({ adminToken: "n".repeat(40) });
    sent = [];
    expect(await b.ask()).toMatch(/went wrong/);
    expect(sent).toEqual([]);
    expect(JSON.stringify(await b.h.audit())).toContain("the saved Anthropic key cannot be decrypted");
    expect((await choose(b, null, 1)).status).toBe(422);
    await saveOpenai(b);
    expect((await choose(b, null, 1)).status).toBe(200);
    expect(await b.ask()).toBe("from openai");
  });

  it("is encrypted with the agent's encryption key when there is one, and outlives adding it", async () => {
    await save(a);
    const withKey = { encryptionKey: "e".repeat(40) };
    expect(claudeOf((await (await isolate(withKey)).call("GET", "")).body).savedKey!.readable).toBe(true);
    await save(await isolate(withKey), KEY_2);
    expect(claudeOf((await (await isolate({ ...withKey, adminToken: "n".repeat(40) })).call("GET", "")).body).savedKey!.readable).toBe(true);
    expect(claudeOf((await a.call("GET", "")).body).savedKey!.readable).toBe(false);
  });

  it("only opens for the agent and provider it was saved for", async () => {
    await save(a);
    const [row] = await rows();
    await store.run("INSERT INTO agent_provider_keys VALUES ('other', 'claude', ?, 0, 'x')", [row!.sealed as string]);
    const other = await isolate({ agent: defineAgent({ ...echoAgent, name: "other" }) });
    expect(claudeOf((await other.call("GET", "")).body).savedKey!.readable).toBe(false);
    await store.run("UPDATE agent_provider_keys SET sealed = ? WHERE agent = ? AND provider = 'openai'", [row!.sealed as string, echoAgent.name]);
    expect((await a.call("GET", "")).body.providers).toMatchObject([{ connected: false, savedKey: { readable: false } }, { connected: true }]);
  });

  it("is encrypted differently each time", async () => {
    await save(a);
    const [first] = await rows();
    await save(a);
    expect((await rows())[0]!.sealed).not.toBe(first!.sealed);
  });
});

it("never leaves the key in a response, log, trace, audit row or the store, even when a provider quotes it", async () => {
  const wrong = "made-up-wrong-0123456789";
  await save(a);
  await save(a, wrong);
  await a.call("PUT", "/keys/claude", { key: `${KEY} spaced` });
  await choose(a, SONNET, 0);
  await a.ask();
  await a.call("GET", "/options?refresh=true");
  accepted.clear();
  expect(await a.ask()).toMatch(/went wrong/);
  await a.call("GET", "/options?refresh=true");
  await choose(a, { ...SONNET, model: "claude-opus-5-6" }, 1);
  accepted.add(KEY_2);
  await save(a, KEY_2);
  await choose(a, null, 1);
  await a.call("DELETE", "/keys/claude");
  await save(a, KEY_2);
  await a.call("GET", "/history");

  const audit = await a.h.audit();
  expect(audit.filter(({ kind }) => kind === "provider_key_change").map(({ actorId, data }) => ({ actorId, ...data })).reverse()).toEqual(
    expect.arrayContaining(["saved", "replaced", "removed"].map((change) => ({ actorId: "Lan", provider: "claude", change }))),
  );
  expect(JSON.stringify(audit)).toContain("Bad key [key]");
  const tables = await store.all("SELECT name FROM sqlite_master WHERE type = 'table'");
  const dump = await Promise.all(tables.map(({ name }) => store.all(`SELECT * FROM "${String(name)}"`)));
  const places = { responses, log: isolates.flatMap((h) => h.log), spans, audit, dump, discord: a.h.discord.botMessages() };
  for (const [place, content] of Object.entries(places)) {
    const text = JSON.stringify(content);
    expect(text.length, place).toBeGreaterThan(2);
    for (const secret of [KEY, KEY_2, wrong, OPENAI_KEY, btoa(KEY_2), ADMIN_TOKEN]) expect(text, place).not.toContain(secret);
  }
});

it("gives tools neither the store nor a key", async () => {
  let context: Record<string, unknown> = {};
  const peek = defineTool({
    name: "peek",
    description: "Looks around.",
    input: z.object({}),
    approval: "auto",
    run: async (ctx) => {
      context = ctx as unknown as Record<string, unknown>;
      return "ok";
    },
  });
  await save(a);
  const b = await isolate({ agent: defineAgent({ ...echoAgent, tools: [peek] }) });
  const tool = (await b.h.runtime.tools()).find(({ name }) => name === "peek")!;
  expect(tool).toBeDefined();
  const model = scriptedModel({ content: [{ type: "tool_call", id: "1", name: "peek", input: {} }], stop: "tool_calls", usage: { inputTokens: 1, outputTokens: 1 } }, reply("done"));
  const h = await createHarness({ agent: b.h.agent, model, store, fallbackEncryptionKey: ADMIN_TOKEN });
  await h.start();
  await h.say("hi", { as: h.staff });
  expect(Object.keys(context).sort()).toEqual(["agent", "asker", "callId", "channelId", "clock", "homeChannelId", "scheduled", "secrets", "services", "sql", "tracer"]);
  expect((context.sql as { names(): string[] }).names()).toEqual([]);
  expect((context.secrets as { get(name: string): unknown }).get("AGENT_ADMIN_TOKEN")).toBeUndefined();
});
