import { createExecutionContext, createMessageBatch, createScheduledController, env, runInDurableObject, SELF, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { echoAgent } from "../../examples/echo/agent.js";
import { discordChannel } from "../../src/channels/discord/index.js";
import { createWorker, hostConfig } from "../../src/hosts/cloudflare/index.js";
import { MAX_WEBHOOK_BYTES } from "../../src/hosts/cloudflare/body.js";
import { cloudflareComponents, gatewayStatus } from "../../src/hosts/cloudflare/host.js";
import type { RuntimeView } from "../../src/runtime/host.js";
import { defineAgent } from "../../src/index.js";
import { d1Store } from "../../src/hosts/cloudflare/adapters.js";
import { AgentStore } from "../../src/store-sql/index.js";
import type { Job } from "../../src/runtime/jobs.js";
import { FakeDiscord, nextSnowflake } from "../../src/testing/kit/index.js";
import { fakePager, pagerEvent } from "../support/fake-pager.js";
import { model, worker } from "./worker.js";

let discord: FakeDiscord;
let gatewayFrames: Record<string, unknown>[];
let serverSocket: WebSocket | undefined;

beforeEach(() => {
  discord = new FakeDiscord(echoAgent.access.workspace);
  for (const id of echoAgent.access.channels) discord.addChannel(id);
  gatewayFrames = [];
  serverSocket = undefined;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const upgrade = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get("upgrade");
    if (upgrade === "websocket") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      server.accept();
      serverSocket = server;
      server.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as { op: number };
        gatewayFrames.push(frame);
        if (frame.op === 2) {
          server.send(JSON.stringify({ op: 0, t: "READY", s: 1, d: { session_id: "s1", resume_gateway_url: "wss://resume.discord.test", user: discord.bot } }));
        }
      });
      queueMicrotask(() => server.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 41_250 } })));
      return new Response(null, { status: 101, webSocket: client });
    }
    if (url.startsWith("https://discord.test/")) return discord.fetch(url, init);
    throw new Error(`unexpected fetch ${url}`);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function until<T>(check: () => T | undefined, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function question(text: string) {
  const staff = { id: nextSnowflake(), username: "staff" };
  return discord.post(echoAgent.access.channels[0]!, staff, `<@${discord.bot.id}> ${text}`, {
    member: { roles: [echoAgent.access.roles[0]!] },
    mentions: [discord.bot],
  });
}

async function runtimeView() {
  const response = await SELF.fetch("https://agent/api/v1/runtime", { headers: { authorization: `Bearer ${env.AGENT_ADMIN_TOKEN}` } });
  expect(response.status).toBe(200);
  return response.json<RuntimeView>();
}

describe("the Cloudflare host", () => {
  it("describes itself without connecting the gateway", async () => {
    expect(await runtimeView()).toEqual({
      host: {
        kind: "cloudflare",
        label: "Cloudflare Workers",
        components: [
          { role: "connection", provider: "Durable Object", binding: "GATEWAY" },
          { role: "queue", provider: "Queues", binding: "JOBS" },
          { role: "store", provider: "D1", binding: "DB" },
          { role: "clock", provider: "Cron trigger" },
        ],
      },
      channels: [{ name: "discord", connection: "connecting", failure: null }],
      lastTickAt: null,
      checkedAt: expect.any(String),
    });
    expect(gatewayFrames).toEqual([]);
    expect(serverSocket).toBeUndefined();
  });

  it("names its sources and services, never their addresses, and maps the gateway's state", () => {
    const bindings = { db: "STORE", sources: { app: "APP_DB" }, services: { gitea: "GITEA_MCP", other: "OTHER" }, secrets: ["API_KEY"] };
    const config = hostConfig(
      { STORE: {}, JOBS: {}, GATEWAY: {}, APP_DB: { connectionString: "postgres://u:hidden@db" }, GITEA_MCP: { idFromName: () => "" }, OTHER: {}, API_KEY: "hidden" },
      bindings,
    );
    const components = cloudflareComponents(config, bindings);
    expect(components).toContainEqual({ role: "store", provider: "D1", binding: "STORE" });
    expect(components.slice(4)).toEqual([
      { role: "source", provider: "Hyperdrive", name: "app", binding: "APP_DB" },
      { role: "service", provider: "Container", name: "gitea", binding: "GITEA_MCP" },
      { role: "service", provider: "Service binding", name: "other", binding: "OTHER" },
    ]);
    expect(JSON.stringify(components)).not.toContain("hidden");

    const state = { failure: null, connected: false, lastTickAt: null };
    expect(gatewayStatus({ ...state, status: "ready", connected: true }).connection).toBe("connected");
    expect(gatewayStatus({ ...state, status: "ready" }).connection).toBe("reconnecting");
    expect(gatewayStatus({ ...state, status: "waiting" }).connection).toBe("reconnecting");
    expect(gatewayStatus({ ...state, status: "idle" }).connection).toBe("connecting");
    expect(gatewayStatus({ ...state, status: "failed", failure: "refused", lastTickAt: 5 })).toEqual({ connection: "failed", failure: "refused" });
  });

  describe("with a webhook channel next to Discord", () => {
    const discordOnly = discordChannel({ api: "https://discord.test/api/v10" });
    const agent = defineAgent({ ...echoAgent, access: { ...echoAgent.access, platforms: { pager: { channels: ["42"] } } } });
    const two = (status?: () => Promise<{ connection: "connected" }>) =>
      createWorker(agent, { channel: [discordOnly, fakePager({ ...(status ? { status } : {}) }).channel], model: () => model, log: () => {} });
    const sent: Job[] = [];
    const vars = { ...env, PAGER_SECRET: "pager-secret", JOBS: { send: async (job: Job) => void sent.push(job) } };
    const post = (request: Request, bindings: object = vars) => two().fetch(request, bindings, createExecutionContext());

    beforeEach(() => void (sent.length = 0));

    it("queues its events with the platform's name on the ids", async () => {
      expect((await post(pagerEvent({ id: "m1", chat: "42", from: "7", text: "ping" }))).status).toBe(200);
      expect(sent).toEqual([{ kind: "message", message: expect.objectContaining({ id: "pager:m1", channelId: "pager:42", homeChannelId: "pager:42", author: { id: "pager:7", name: "7" } }) }]);
    });

    it("refuses forged, oversized and misaddressed requests, and queues nothing", async () => {
      const event = { id: "m1", chat: "42", from: "7", text: "ping" };
      expect((await post(pagerEvent(event, "wrong"))).status).toBe(403);
      expect((await post(pagerEvent({ ...event, text: "x".repeat(MAX_WEBHOOK_BYTES) }))).status).toBe(413);
      expect((await post(new Request("https://agent/channels/pager"))).status).toBe(405);
      for (const path of ["/channels/discord", "/channels/other", "/channels/pager/more", "/channels/"]) {
        expect((await post(new Request(`https://agent${path}`, { method: "POST" }), {})).status).toBe(404);
      }
      expect(sent).toEqual([]);
    });

    it("answers 500 without details when the event could not be queued", async () => {
      const broken = { ...vars, JOBS: { send: async () => Promise.reject(new Error("queue down")) } };
      const response = await post(pagerEvent({ id: "m1", chat: "42", from: "7", text: "ping" }), broken);
      expect(response.status).toBe(500);
      expect(await response.text()).not.toContain("queue down");
    });

    it("shows each channel's connection", async () => {
      const view = async (status?: () => Promise<{ connection: "connected" }>) => {
        const request = new Request("https://agent/api/v1/runtime", { headers: { authorization: `Bearer ${env.AGENT_ADMIN_TOKEN}` } });
        return (await two(status).fetch(request, vars, createExecutionContext())).json<RuntimeView>();
      };
      expect((await view()).channels.map((c) => [c.name, c.connection])).toEqual([["discord", "connecting"], ["pager", "unknown"]]);
      expect((await view(async () => ({ connection: "connected" }))).channels[1]).toEqual({ name: "pager", connection: "connected", failure: null });
    });

    it("needs exactly one socket channel, and access for every other one", () => {
      const pager = fakePager().channel;
      expect(() => createWorker(echoAgent, { channel: [discordOnly, pager] })).toThrow("access.platforms has no entry for the channel pager");
      expect(() => createWorker(agent, { channel: discordOnly })).toThrow("access.platforms.pager has no channel");
      expect(() => createWorker(echoAgent, { channel: pager })).toThrow("exactly one channel must be a socket channel");
      expect(() => createWorker(echoAgent, { channel: [] })).toThrow("no channel");
    });
  });

  it("answers health checks and nothing else", async () => {
    expect(await (await SELF.fetch("https://agent/health")).json()).toEqual({ agent: "echo", ok: true });
    expect((await SELF.fetch("https://agent/anything")).status).toBe(404);
    // Without its bindings the runtime can't be built, so a 404 shows that it was not.
    for (const path of ["/anything", "/api/v10", "/administrator"]) {
      expect((await worker.fetch(new Request(`https://agent${path}`), {}, createExecutionContext())).status).toBe(404);
    }
  });

  it("serves the admin API on D1 behind the bearer token", async () => {
    const auth = { authorization: `Bearer ${env.AGENT_ADMIN_TOKEN}`, "content-type": "application/json" };
    expect((await SELF.fetch("https://agent/api/v1/agent")).status).toBe(401);
    const info = await (await SELF.fetch("https://agent/api/v1/agent", { headers: auth })).json<{ name: string }>();
    expect(info.name).toBe("echo");

    const body = { name: "Weekly", channelId: echoAgent.access.channels[0], prompt: "echo hi", tools: ["echo"], cron: "0 9 * * 1", timezone: "Asia/Ho_Chi_Minh" };
    const created = await SELF.fetch("https://agent/api/v1/schedules", { method: "POST", headers: auth, body: JSON.stringify(body) });
    expect(created.status).toBe(201);
    const { id } = await created.json<{ id: string }>();
    const patched = await SELF.fetch(`https://agent/api/v1/schedules/${id}`, { method: "PATCH", headers: auth, body: JSON.stringify({ quiet: true }) });
    expect(await patched.json()).toMatchObject({ id, quiet: true, cron: "0 9 * * 1" });
    await SELF.fetch(`https://agent/api/v1/schedules/${id}/pause`, { method: "POST", headers: auth });
    const list = await (await SELF.fetch("https://agent/api/v1/schedules", { headers: auth })).json<{ schedules: { id: string; enabled: boolean }[] }>();
    expect(list.schedules).toEqual([expect.objectContaining({ id, enabled: false })]);
    expect((await SELF.fetch(`https://agent/api/v1/schedules/${id}/runs`, { headers: auth })).status).toBe(200);
    expect((await SELF.fetch(`https://agent/api/v1/schedules/${id}`, { method: "DELETE", headers: auth })).status).toBe(204);
    // D1 is shared by the tests in this file.
    await env.DB.prepare("DELETE FROM agent_audit").run();
  });

  it("lets the admin API change the model on D1 when the host's config names one", async () => {
    const vars = { ...env, MODEL_PROVIDER: "openai", MODEL_NAME: "gpt-6-luna" };
    const configured = createWorker(echoAgent, { channel: discordChannel({ api: "https://discord.test/api/v10" }), log: () => {} });
    const send = (method: string, body?: unknown, path = "") =>
      configured.fetch(
        new Request(`https://agent/api/v1/model${path}`, { method, headers: { authorization: `Bearer ${env.AGENT_ADMIN_TOKEN}` }, ...(body ? { body: JSON.stringify(body) } : {}) }),
        vars,
        createExecutionContext(),
      );
    expect(await (await send("GET")).json()).toMatchObject({ model: "gpt-6-luna", editable: true, version: 0 });
    expect((await send("PUT", { choice: { provider: "claude", model: "claude-sonnet-5-6" }, version: 0 })).status).toBe(422);
    vi.stubGlobal("fetch", async () => Response.json({ data: [] }));
    expect((await send("PUT", { key: "made-up-openai-0123456789" }, "/keys/openai")).status).toBe(200);
    expect(await (await send("PUT", { choice: null, version: 0 })).json()).toMatchObject({ model: "gpt-6-luna", version: 1, isDefault: true });
    expect((await send("PUT", { choice: null, version: 0 })).status).toBe(409);
    const readOnly = await SELF.fetch("https://agent/api/v1/model", { headers: { authorization: `Bearer ${env.AGENT_ADMIN_TOKEN}` } });
    expect(await readOnly.json()).toMatchObject({ model: "scripted", editable: false });
    await env.DB.prepare("DELETE FROM agent_provider_keys").run();
    await env.DB.prepare("DELETE FROM agent_audit").run();
  });

  it("keeps a provider's key on D1, encrypted with the admin token, for every isolate", async () => {
    const key = "made-up-anthropic-0123456789";
    const used: (string | null)[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(new URL(String(input)).hostname).toBe("api.anthropic.com");
      const headers = new Headers(init?.headers);
      used.push(headers.get("x-api-key") ?? headers.get("authorization"));
      return Response.json({ data: [], has_more: false });
    });
    const vars = { ...env, MODEL_PROVIDER: "openai", MODEL_NAME: "gpt-6-luna", OPENAI_API_KEY: "never-used" };
    const isolate = (more: object = {}) => {
      const copy = createWorker(echoAgent, { channel: discordChannel({ api: "https://discord.test/api/v10" }), log: () => {} });
      const bindings = { ...vars, ...more };
      return async (method: string, path = "", body?: unknown) => {
        const init = { method, headers: { authorization: `Bearer ${bindings.AGENT_ADMIN_TOKEN}` }, ...(body ? { body: JSON.stringify(body) } : {}) };
        return (await copy.fetch(new Request(`https://agent/api/v1/model${path}`, init), bindings, createExecutionContext())).json();
      };
    };
    const [first, second] = [isolate(), isolate()];
    expect(await second("GET")).toMatchObject({ providers: [{}, { connected: false }] });
    expect(await first("PUT", "/keys/claude", { key })).toMatchObject({ providers: [{}, { connected: true }] });
    expect(await second("GET")).toMatchObject({ providers: [{}, { connected: true }] });
    expect(used.every((sent) => sent?.includes(key))).toBe(true);
    const { results } = await env.DB.prepare("SELECT * FROM agent_provider_keys").all();
    expect(results).toHaveLength(1);
    expect(JSON.stringify(results)).not.toContain(key);
    expect(await isolate({ AGENT_ADMIN_TOKEN: "n".repeat(40) })("GET")).toMatchObject({ providers: [{ connected: false }, { connected: false, savedKey: { readable: false } }] });
    expect(await second("DELETE", "/keys/claude")).toMatchObject({ providers: [{}, { connected: false, savedKey: null }] });
    expect(await first("GET")).toMatchObject({ providers: [{}, { connected: false }] });
    await env.DB.prepare("DELETE FROM agent_audit").run();
  });

  it("reads the key from its secret when there is no admin page to enter it on", async () => {
    const vars = { ...env, MODEL_PROVIDER: "openai", MODEL_NAME: "gpt-6-luna" };
    const health = (options: object, bindings: object) =>
      createWorker(echoAgent, { channel: discordChannel({ api: "https://discord.test/api/v10" }), log: () => {}, ...options }).queue(
        { queue: "q", messages: [], ackAll() {}, retryAll() {} } as unknown as MessageBatch<Job>,
        { ...vars, ...bindings },
        createExecutionContext(),
      );
    await expect(health({ api: false }, {})).rejects.toThrow("missing secret OPENAI_API_KEY");
    await expect(health({ api: false }, { OPENAI_API_KEY: "made-up" })).resolves.toBeUndefined();
    await expect(health({}, {})).resolves.toBeUndefined();
  });

  it("keeps the memory's size limit on D1", async () => {
    const store = new AgentStore(d1Store(env.DB), "notes");
    await store.migrate();
    const note = { text: "ớ".repeat(6), savedAt: 1, link: null, excerpt: [] };
    expect(await store.addNote({ id: "a", source: "agent", ...note }, 10)).toBe(true);
    expect(await store.addNote({ id: "b", source: "agent", ...note }, 10)).toBe(false);
    expect(await store.replaceNote("a", 1, { ...note, text: "x".repeat(11) }, 10)).toBe(false);
    expect(await store.replaceNote("a", 1, { ...note, text: "x".repeat(10) }, 10)).toBe(true);
    expect(await store.editNote("a", 2, "y", 2, 10)).toBe(true);
    expect(await store.replaceNote("a", 3, note, 10)).toBe(false);
    expect(await store.notes()).toMatchObject([{ id: "a", text: "y", version: 3, editedAt: 2 }]);
  });

  it("serves the admin UI, which holds nothing secret", async () => {
    const page = await SELF.fetch("https://agent/admin");
    expect(page.url).toBe("https://agent/admin/");
    const html = await page.text();
    expect(html).toContain('content="/api/v1"');
    expect(html).not.toContain(env.AGENT_ADMIN_TOKEN);
    expect((await SELF.fetch("https://agent/admin/app.js")).headers.get("content-type")).toContain("text/javascript");
  });

  it("streams an answer of the admin chat", async () => {
    const response = await SELF.fetch("https://agent/api/v1/chat", {
      method: "POST",
      headers: { authorization: `Bearer ${env.AGENT_ADMIN_TOKEN}` },
      body: JSON.stringify({ messages: [{ role: "user", text: "ping" }] }),
    });
    expect(await response.text()).toBe('data: {"type":"text","text":"pong"}\n\ndata: {"type":"done"}\n\n');
    expect(discord.botMessages()).toEqual([]);
    await env.DB.prepare("DELETE FROM agent_audit").run();
  });

  it("runs a queued job on D1: thread, reply and audit", async () => {
    const message = question("ping");
    const job: Job = {
      kind: "message",
      message: {
        id: message.id,
        channelId: message.channel_id,
        workspaceId: echoAgent.access.workspace,
        homeChannelId: message.channel_id,
        inThread: false,
        author: { id: message.author!.id, name: "staff" },
        roles: [echoAgent.access.roles[0]!],
        text: "ping",
        images: [],
        attachments: [],
      },
    };
    const batch = createMessageBatch<Job>("test-jobs", [{ id: "1", timestamp: new Date(), body: job, attempts: 1 }]);
    const ctx = createExecutionContext();
    await worker.queue(batch, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(discord.botMessages().map((m) => m.content)).toEqual(["pong"]);
    expect(discord.channels.get(message.id)?.type).toBe(11);
    const audit = await env.DB.prepare("SELECT kind FROM agent_audit WHERE agent = 'echo' ORDER BY id").all<{ kind: string }>();
    expect(audit.results.map((r) => r.kind)).toEqual(["message", "reply"]);
  });

  it("tells the runtime how often the queue has delivered a job: the fourth time, it gives up", async () => {
    const message = question("ping again");
    const job: Job = {
      kind: "message",
      message: {
        id: message.id,
        channelId: message.channel_id,
        workspaceId: echoAgent.access.workspace,
        homeChannelId: message.channel_id,
        inThread: false,
        author: { id: message.author!.id, name: "staff" },
        roles: [echoAgent.access.roles[0]!],
        text: "ping again",
        images: [],
        attachments: [],
      },
    };
    const before = discord.botMessages().length;
    const batch = createMessageBatch<Job>("test-jobs", [{ id: "2", timestamp: new Date(), body: job, attempts: 4 }]);
    const ctx = createExecutionContext();
    await worker.queue(batch, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(discord.botMessages().slice(before).map((m) => m.content)).toEqual(["Something went wrong while answering; please try again."]);
    const holds = await env.DB.prepare("SELECT COUNT(*) AS n FROM agent_job_holds").first<{ n: number }>();
    expect(holds?.n).toBe(0);
  });

  it("connects the gateway from the cron and routes a mention through the queue to an answer", async () => {
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ cron: "* * * * *", scheduledTime: Date.now() }), env, ctx);
    await waitOnExecutionContext(ctx);
    const identify = await until(() => gatewayFrames.find((f) => f.op === 2));
    expect(identify).toMatchObject({ d: { token: "test-token" } });

    const stub = env.GATEWAY.get(env.GATEWAY.idFromName("echo"));
    await until(() => serverSocket);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const state = await (await stub.fetch("https://gateway/status")).json<{ status: string; connected: boolean }>();
    expect(state).toEqual({ status: "ready", failure: null, connected: true, lastTickAt: expect.any(Number) });
    expect(await runtimeView()).toMatchObject({ channels: [{ name: "discord", connection: "connected", failure: null }], lastTickAt: expect.any(String) });
    const saved = await runInDurableObject(stub, async (_instance, durable) => durable.storage.get<{ sessionId: string; botId: string }>("gateway"));
    expect(saved).toMatchObject({ sessionId: "s1", botId: discord.bot.id });

    const before = model.remaining;
    const message = question("ping over the gateway");
    await runInDurableObject(stub, () => serverSocket!.send(JSON.stringify({ op: 0, t: "MESSAGE_CREATE", s: 2, d: message })));
    const answer = await until(() => discord.botMessages().find((m) => m.channel_id === message.id), 5000);
    expect(answer.content).toBe("pong");
    expect(model.remaining).toBe(before - 1);
    await runInDurableObject(stub, () => serverSocket!.close(4000, "test over"));
  });
});
