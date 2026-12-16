import { DurableObject } from "cloudflare:workers";
import { DiscordGateway } from "../../channels/discord/gateway.js";
import { DiscordChat, DiscordRest } from "../../channels/discord/rest.js";
import { DiscordRouter } from "../../channels/discord/router.js";
import { claude, type ClaudeOptions } from "../../model/anthropic.js";
import type { ModelClient } from "../../model/types.js";
import type { ChatConnection, Tracer } from "../../ports.js";
import type { Agent } from "../../runtime/define.js";
import type { Job } from "../../runtime/jobs.js";
import { createRuntime, type Runtime } from "../../runtime/runtime.js";
import { pgSource } from "../shared/pg.js";
import { bindingServices, d1Store, durableKeyValue } from "./adapters.js";
import { hostConfig, type CloudflareBindings, type HostConfig } from "./config.js";

export interface CreateWorkerOptions {
  bindings?: CloudflareBindings;
  /** Claude settings; the API key always comes from the configured secret. */
  claude?: Omit<ClaudeOptions, "apiKey">;
  /** Replaces the Claude client, for another provider or for tests. */
  model?: (config: HostConfig) => ModelClient;
  tracer?: Tracer;
  /** Overrides the Discord API base URL, for tests. */
  discordApi?: string;
  log?: (line: string) => void;
}

export interface AgentWorker {
  fetch(request: Request, env: unknown, ctx: ExecutionContext): Promise<Response>;
  queue(batch: MessageBatch<Job>, env: unknown, ctx: ExecutionContext): Promise<void>;
  scheduled(controller: ScheduledController, env: unknown, ctx: ExecutionContext): Promise<void>;
  /** Export this class under the name the `GATEWAY` Durable Object binding uses. */
  Gateway: new (ctx: DurableObjectState, env: unknown) => DurableObject;
}

/**
 * Builds the Worker for one agent: a gateway Durable Object that keeps the Discord socket and
 * enqueues jobs, a queue consumer that runs the agent loop, and a cron that ticks schedules,
 * expiries and the audit purge.
 */
export function createWorker(agent: Agent, options: CreateWorkerOptions = {}): AgentWorker {
  const log = options.log ?? ((line: string) => console.log(`${agent.name}: ${line}`));
  let cached: { env: unknown; runtime: Runtime } | undefined;

  function runtimeFor(env: unknown): Runtime {
    if (cached && cached.env === env) return cached.runtime;
    const config = hostConfig(env, options.bindings);
    const rest = new DiscordRest({ token: config.discordToken, ...(options.discordApi ? { api: options.discordApi } : {}) });
    let botId: Promise<string> | undefined;
    const runtime = createRuntime(agent, {
      model: options.model?.(config) ?? claude({ ...options.claude, apiKey: config.anthropicKey }),
      chat: new DiscordChat(rest, () => (botId ??= rest.me().then((me) => me.id))),
      store: d1Store(config.db),
      queue: { enqueue: async (job) => void (await config.queue.send(job)) },
      clock: { now: () => Date.now() },
      sql: pgSource(config.sources),
      services: bindingServices(config.services),
      secrets: config.secrets,
      ...(options.tracer ? { tracer: options.tracer } : {}),
      log,
    });
    cached = { env, runtime };
    return runtime;
  }

  function gatewayStub(env: unknown) {
    const { gateway } = hostConfig(env, options.bindings);
    return gateway.get(gateway.idFromName(agent.name));
  }

  class Gateway extends DurableObject {
    private socket?: WebSocket;
    private readonly gateway: DiscordGateway;
    private chain: Promise<void> = Promise.resolve();

    constructor(state: DurableObjectState, env: unknown) {
      super(state, env as never);
      const config = hostConfig(env, options.bindings);
      const rest = new DiscordRest({ token: config.discordToken, ...(options.discordApi ? { api: options.discordApi } : {}) });
      const router = new DiscordRouter(agent, rest, () => this.gateway.botId, log);
      const connection: ChatConnection = {
        open: (url) => this.open(url),
        send: (data) => this.socket?.send(data),
        close: (code, reason) => {
          const socket = this.socket;
          this.socket = undefined;
          socket?.close(code, reason);
        },
        setAlarm: (at) => state.storage.setAlarm(at),
        now: () => Date.now(),
        storage: durableKeyValue(state.storage),
      };
      this.gateway = new DiscordGateway({
        token: config.discordToken,
        connection,
        gatewayUrl: async () => (await rest.gatewayUrl()).url,
        log,
        onDispatch: async (type, data) => {
          const job = await router.route(type, data);
          if (job) await config.queue.send(job);
        },
      });
    }

    private serial(task: () => Promise<void>): void {
      this.chain = this.chain.then(task).catch((error: unknown) => log(`gateway error: ${String(error)}`));
    }

    private async open(url: string): Promise<void> {
      const response = await fetch(url.replace(/^ws/, "http"), { headers: { Upgrade: "websocket" } });
      const socket = response.webSocket;
      if (!socket) throw new Error(`the gateway did not upgrade (HTTP ${response.status})`);
      socket.accept();
      this.socket = socket;
      socket.addEventListener("message", (event) => {
        if (this.socket === socket && typeof event.data === "string") this.serial(() => this.gateway.onMessage(event.data as string));
      });
      socket.addEventListener("close", (event) => {
        if (this.socket !== socket) return;
        this.socket = undefined;
        this.serial(() => this.gateway.onClose(event.code, event.reason));
      });
    }

    override async fetch(request: Request): Promise<Response> {
      if (new URL(request.url).pathname === "/ensure") {
        if (!this.socket && (this.gateway.status === "ready" || this.gateway.status === "connecting")) this.gateway.reset();
        await this.gateway.ensure();
      }
      return Response.json({ status: this.gateway.status, failure: this.gateway.failure ?? null, connected: Boolean(this.socket) });
    }

    override async alarm(): Promise<void> {
      if (!this.socket && (this.gateway.status === "ready" || this.gateway.status === "connecting")) this.gateway.reset();
      await this.gateway.onAlarm();
    }
  }

  return {
    Gateway,
    async fetch(request) {
      if (new URL(request.url).pathname === "/health") return Response.json({ agent: agent.name, ok: true });
      return new Response("Not found", { status: 404 });
    },
    async queue(batch, env) {
      const runtime = runtimeFor(env);
      for (const message of batch.messages) {
        try {
          await runtime.handle(message.body);
        } catch (error) {
          log(`job failed: ${String(error)}`);
        }
        message.ack();
      }
    },
    async scheduled(_controller, env, ctx) {
      const runtime = runtimeFor(env);
      ctx.waitUntil(
        gatewayStub(env)
          .fetch("https://gateway/ensure")
          .then((response) => response.text())
          .catch((error: unknown) => log(`gateway ensure failed: ${String(error)}`)),
      );
      await runtime.tick();
    },
  };
}
