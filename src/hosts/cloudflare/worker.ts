import { DurableObject } from "cloudflare:workers";
import { modelFromConfig, switchableModel, type ModelConfig } from "../../models/index.js";
import type { ModelClient } from "../../models/types.js";
import { httpsOutbound, type ChatConnection, type Secrets, type Tracer } from "../../ports.js";
import type { Channel, ChannelSession, ChannelWebhook, Enqueue, WebhookChannel } from "../../runtime/channel.js";
import type { Agent } from "../../runtime/define.js";
import type { ChannelStatus } from "../../runtime/host.js";
import type { Job } from "../../runtime/jobs.js";
import { checkChannels, prefixedJob } from "../../runtime/platforms.js";
import { createAdminUi, type AdminUi } from "../../admin/index.js";
import { createAdminApi, MIN_TOKEN_LENGTH, type AdminApi } from "../../api/index.js";
import { createEvalRunner, type EvalRunner } from "../../evals/runner.js";
import { createEvalService, type EvalService } from "../../evals/service.js";
import type { EvalSuite } from "../../evals/suite.js";
import { createModelService, type ModelService } from "../../runtime/model-service.js";
import { ScheduleError, type ScheduleErrorCode } from "../../runtime/schedule-service.js";
import { AgentStore } from "../../store-sql/index.js";
import { createRuntime, type Runtime } from "../../runtime/runtime.js";
import { pgSource } from "../shared/pg.js";
import { bindingServices, d1Store, durableKeyValue, emptyDurableObjectStore } from "./adapters.js";
import { boundedRequest } from "./body.js";
import { evalConfig, hostConfig, type CloudflareBindings, type HostConfig } from "./config.js";
import { cloudflareComponents, gatewayStatus, type GatewayState } from "./host.js";

/** The platform stops an alarm after 15 minutes. */
const MAX_EVAL_TRY_MS = 12 * 60_000;
const LAST_TICK = "host:lastTickAt";
const WEBHOOKS = "/channels/";

export interface CreateWorkerOptions {
  /**
   * The chat platform the agent answers on, or a list of them. The ids directly under the agent's `access` are the first
   * one's; each further one has its ids in `access.platforms`. Exactly one must be a socket channel (such as Discord):
   * the gateway keeps one socket. The others receive their events at `/channels/<name>`.
   */
  channel: Channel | Channel[];
  /**
   * The model: a `ModelConfig` (any `MODEL_*` var overrides it; left out, the vars alone choose), which
   * people can change in the admin UI, where they also enter the provider's API key, or a function of the
   * Worker's own secrets that builds a `ModelClient`, which they cannot. With `api: false` there is nowhere to
   * enter a key, so a `ModelConfig` reads it from its `apiKeySecret`.
   */
  model?: ModelConfig | ((secrets: Secrets) => ModelClient);
  bindings?: CloudflareBindings;
  /**
   * The management REST API under `/api/v1` (see `createAdminApi`). It is on when the secret named by
   * `tokenSecret` (default `AGENT_ADMIN_TOKEN`) holds a token of at least 32 characters; `false` turns it off.
   * With it comes the admin UI under `/admin`, unless `ui` is `false`. Whoever holds the token can
   * talk to the agent there, with all its tools.
   */
  api?: false | { tokenSecret?: string; corsOrigins?: string[]; ui?: boolean };
  /**
   * The secret whose value encrypts the tokens of MCP servers added in the admin UI. Default `AGENT_ENCRYPTION_KEY`;
   * without at least 32 characters in it, such a token cannot be saved. Changing it makes the saved ones unreadable.
   * It also encrypts the model providers' keys entered there; without it, the admin token does.
   */
  encryptionKeySecret?: string;
  /**
   * The questions people can put to the agent from the admin API to test it (see `defineEvals`). They run in the
   * `Evals` Durable Object against the suite's fakes and the test databases of `bindings.evalSources`.
   */
  evals?: EvalSuite;
  tracer?: Tracer;
  log?: (line: string) => void;
}

export interface AgentWorker {
  fetch(request: Request, env: unknown, ctx: ExecutionContext): Promise<Response>;
  queue(batch: MessageBatch<Job>, env: unknown, ctx: ExecutionContext): Promise<void>;
  scheduled(controller: ScheduledController, env: unknown, ctx: ExecutionContext): Promise<void>;
  /** Export this class under the name the `GATEWAY` Durable Object binding uses. */
  Gateway: new (ctx: DurableObjectState, env: unknown) => DurableObject;
  /** With `evals`, export this class under the name the `EVALS` Durable Object binding uses; it needs SQLite storage. */
  Evals: new (ctx: DurableObjectState, env: unknown) => DurableObject;
}

/** A refusal as data: an error's class and fields do not survive a call to a Durable Object. */
type StartReply = { ok: true; id: string } | { ok: false; code: ScheduleErrorCode; message: string; fields?: Record<string, string> };

interface EvalsStub {
  start(input: unknown, actor: string): Promise<StartReply>;
  active(): Promise<string | null>;
}

/**
 * Builds the Worker for one agent: a gateway Durable Object that keeps the socket channel's socket and
 * enqueues jobs, webhooks for the other channels, a queue consumer that runs the agent loop, and a cron that ticks schedules,
 * expiries and the audit purge.
 */
export function createWorker(agent: Agent, options: CreateWorkerOptions): AgentWorker {
  const log = options.log ?? ((line: string) => console.log(`${agent.name}: ${line}`));
  if ((options.evals?.tryTimeoutMs ?? 0) > MAX_EVAL_TRY_MS) throw new Error(`createWorker(${agent.name}): evals.tryTimeoutMs can be at most ${MAX_EVAL_TRY_MS} on Cloudflare`);
  const channels = [options.channel].flat();
  const { first, others } = checkChannels(agent, channels);
  const sockets = channels.filter((channel) => "session" in channel);
  if (sockets.length !== 1) throw new Error(`createWorker(${agent.name}): exactly one channel must be a socket channel`);
  const socketChannel = sockets[0]!;
  const webhookChannels = new Map(channels.filter((channel) => "webhook" in channel).map((channel) => [channel.name, channel]));
  let cached: { env: unknown; runtime: Runtime; api: AdminApi | undefined; ui: AdminUi | undefined } | undefined;

  function modelFor(config: HostConfig) {
    if (typeof options.model === "function") return options.model(config.hostSecrets);
    return options.api === false ? modelFromConfig(config.hostSecrets, options.model) : switchableModel(config.hostSecrets, options.model);
  }

  function encryptionFor(config: HostConfig) {
    return {
      token: options.api === false ? undefined : config.hostSecrets.get(options.api?.tokenSecret ?? "AGENT_ADMIN_TOKEN"),
      encryptionKey: config.hostSecrets.get(options.encryptionKeySecret ?? "AGENT_ENCRYPTION_KEY"),
    };
  }

  function evalsFor(env: unknown, config: HostConfig, model: ModelService): EvalService | undefined {
    const suite = options.evals;
    if (!suite) return undefined;
    const { namespace, problem } = evalConfig(env, options.bindings ?? {}, Object.keys(suite.databases ?? {}));
    const stub = () => namespace!.get(namespace!.idFromName(agent.name)) as unknown as EvalsStub;
    const store = new AgentStore(d1Store(config.db), agent.name);
    return createEvalService({
      suite,
      store,
      clock: { now: () => Date.now() },
      problem,
      model,
      runner: {
        active: () => stub().active(),
        async start(input, actor) {
          const reply = await stub().start(input, actor);
          if (!reply.ok) throw new ScheduleError(reply.code, reply.message, reply.fields);
          return reply.id;
        },
      },
    });
  }

  /** Where a channel puts its jobs; those of a further platform get its name on their ids. */
  function enqueueFor(channel: Channel, config: HostConfig): Enqueue {
    return async (job) => void (await config.queue.send(channel === first ? job : prefixedJob(channel.name, job)));
  }

  function webhookFor(channel: WebhookChannel, config: HostConfig): ChannelWebhook {
    return channel.webhook({ agent, secrets: config.hostSecrets, log, enqueue: enqueueFor(channel, config) });
  }

  async function receive(channel: WebhookChannel, request: Request, env: unknown): Promise<Response> {
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
    try {
      const bounded = await boundedRequest(request);
      if (!bounded) return new Response("Payload too large", { status: 413 });
      return await webhookFor(channel, hostConfig(env, options.bindings)).handle(bounded);
    } catch (error) {
      log(`the ${channel.name} webhook failed: ${String(error)}`);
      return new Response("Internal error", { status: 500 });
    }
  }

  function runtimeFor(env: unknown): Runtime {
    return hostFor(env).runtime;
  }

  function hostFor(env: unknown): { runtime: Runtime; api: AdminApi | undefined; ui: AdminUi | undefined } {
    if (cached && cached.env === env) return cached;
    const config = hostConfig(env, options.bindings);
    const { token, encryptionKey } = encryptionFor(config);
    const context = { agent, secrets: config.hostSecrets, log };
    const gatewayState = async () => (await gatewayStub(env).fetch("https://gateway/status")).json<GatewayState>();
    const statusOf = async (channel: Channel): Promise<ChannelStatus> =>
      "session" in channel ? gatewayStatus(await gatewayState()) : ((await webhookFor(channel, config).status?.()) ?? { connection: "unknown" });
    const runtime = createRuntime(agent, {
      model: modelFor(config),
      chat: first.chat(context),
      chats: Object.fromEntries(others.map((channel) => [channel.name, channel.chat(context)])),
      store: d1Store(config.db),
      queue: { enqueue: async (job) => void (await config.queue.send(job)) },
      clock: { now: () => Date.now() },
      sql: pgSource(config.sources),
      services: bindingServices(config.services),
      secrets: config.secrets,
      outbound: httpsOutbound((request) => fetch(request)),
      encryptionKey,
      fallbackEncryptionKey: token,
      host: {
        kind: "cloudflare",
        label: "Cloudflare Workers",
        channels: channels.map((channel) => ({ name: channel.name, status: () => statusOf(channel) })),
        components: cloudflareComponents(config, options.bindings),
        lastTickAt: async () => (await gatewayState()).lastTickAt ?? undefined,
      },
      ...(options.tracer ? { tracer: options.tracer } : {}),
      log,
    });
    const evals = options.api === false ? undefined : evalsFor(env, config, runtime.model);
    const api =
      options.api === false
        ? undefined
        : createAdminApi(runtime, {
            token,
            ...(options.api?.corsOrigins ? { corsOrigins: options.api.corsOrigins } : {}),
            ...(evals ? { evals } : {}),
            log,
          });
    const ui = options.api !== false && options.api?.ui !== false && (token?.length ?? 0) >= MIN_TOKEN_LENGTH ? createAdminUi() : undefined;
    cached = { env, runtime, api, ui };
    return cached;
  }

  function gatewayStub(env: unknown) {
    const { gateway } = hostConfig(env, options.bindings);
    return gateway.get(gateway.idFromName(agent.name));
  }

  class Gateway extends DurableObject {
    private socket?: WebSocket;
    private readonly session: ChannelSession;
    private chain: Promise<void> = Promise.resolve();

    constructor(state: DurableObjectState, env: unknown) {
      super(state, env as never);
      const config = hostConfig(env, options.bindings);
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
      this.session = socketChannel.session({
        agent,
        secrets: config.hostSecrets,
        log,
        connection,
        enqueue: enqueueFor(socketChannel, config),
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
        if (this.socket === socket && typeof event.data === "string") this.serial(() => this.session.onMessage(event.data as string));
      });
      socket.addEventListener("close", (event) => {
        if (this.socket !== socket) return;
        this.socket = undefined;
        this.serial(() => this.session.onClose(event.code, event.reason));
      });
    }

    private forgetLostSocket(): void {
      if (!this.socket && (this.session.status === "ready" || this.session.status === "connecting")) this.session.reset();
    }

    override async fetch(request: Request): Promise<Response> {
      if (new URL(request.url).pathname === "/ensure") {
        await this.ctx.storage.put(LAST_TICK, Date.now());
        this.forgetLostSocket();
        await this.session.ensure();
      }
      const lastTickAt = (await this.ctx.storage.get<number>(LAST_TICK)) ?? null;
      const state: GatewayState = { status: this.session.status, failure: this.session.failure ?? null, connected: Boolean(this.socket), lastTickAt };
      return Response.json(state);
    }

    override async alarm(): Promise<void> {
      this.forgetLostSocket();
      await this.session.onAlarm();
    }
  }

  /**
   * Hosts the eval runner: one try per alarm, apart from the staff's queue. It is given the test databases and the suite's
   * fakes, never the live SQL sources, services, tool secrets or chat.
   */
  class Evals extends DurableObject {
    private readonly runner: EvalRunner | undefined;

    constructor(state: DurableObjectState, env: unknown) {
      super(state, env as never);
      const suite = options.evals;
      if (!suite || options.api === false) return;
      const config = hostConfig(env, options.bindings);
      const evals = evalConfig(env, options.bindings ?? {}, Object.keys(suite.databases ?? {}));
      const { token, encryptionKey } = encryptionFor(config);
      const store = new AgentStore(d1Store(config.db), agent.name);
      const clock = { now: () => Date.now() };
      this.runner = createEvalRunner({
        agent,
        suite,
        model: createModelService({ model: modelFor(config), store, clock, agent: agent.name, encryptionKeys: [encryptionKey, token], audit: async () => {} }),
        store,
        sql: pgSource(evals.sources),
        liveSources: Object.keys(config.sources),
        host: {
          state: durableKeyValue(state.storage),
          wakeAt: (at) => state.storage.setAlarm(at),
          tryStore: () => emptyDurableObjectStore(state.storage),
        },
        clock,
        versions: evals.versions,
        log,
      });
    }

    async start(input: unknown, actor: string): Promise<StartReply> {
      if (!this.runner) return { ok: false, code: "not_found", message: "this agent has no evals" };
      try {
        return { ok: true, id: await this.runner.start(input, actor) };
      } catch (error) {
        if (!(error instanceof ScheduleError)) throw error;
        return { ok: false, code: error.code, message: error.message, ...(error.fields ? { fields: error.fields } : {}) };
      }
    }

    async active(): Promise<string | null> {
      return (await this.runner?.active()) ?? null;
    }

    override async alarm(): Promise<void> {
      await this.runner?.wake();
    }
  }

  return {
    Gateway,
    Evals,
    async fetch(request, env) {
      const { pathname } = new URL(request.url);
      if (pathname === "/health") return Response.json({ agent: agent.name, ok: true });
      const webhook = pathname.startsWith(WEBHOOKS) ? webhookChannels.get(pathname.slice(WEBHOOKS.length)) : undefined;
      if (webhook) return receive(webhook, request, env);
      // Anyone can request any path; only these two are worth building the runtime for.
      if (options.api === false || !/^\/(admin|api\/v1)(\/|$)/.test(pathname)) return new Response("Not found", { status: 404 });
      const { api, ui } = hostFor(env);
      const response = ui?.(request) ?? (await api?.(request));
      return response ?? new Response("Not found", { status: 404 });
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
