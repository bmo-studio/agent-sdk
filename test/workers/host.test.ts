import { createExecutionContext, createMessageBatch, createScheduledController, env, runInDurableObject, SELF, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { echoAgent } from "../../examples/echo/agent.js";
import type { Job } from "../../src/runtime/jobs.js";
import { FakeDiscord, nextSnowflake } from "../../src/testing/kit.js";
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

describe("the Cloudflare host", () => {
  it("answers health checks and nothing else", async () => {
    expect(await (await SELF.fetch("https://agent/health")).json()).toEqual({ agent: "echo", ok: true });
    expect((await SELF.fetch("https://agent/anything")).status).toBe(404);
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
    expect(state).toEqual({ status: "ready", failure: null, connected: true });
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
