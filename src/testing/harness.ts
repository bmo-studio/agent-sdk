import { DiscordGateway } from "../channels/discord/gateway.js";
import type { DiscordMessage, DiscordUser } from "../channels/discord/messages.js";
import { DiscordChat, DiscordRest } from "../channels/discord/rest.js";
import { DiscordRouter } from "../channels/discord/router.js";
import type { ModelClient, SwitchableModel } from "../models/types.js";
import { noopTracer, secretsFrom, type Outbound, type Services, type SqlSource, type SqlStore, type Tracer } from "../ports.js";
import type { WebhookChannel } from "../runtime/channel.js";
import type { Agent } from "../runtime/define.js";
import type { Host } from "../runtime/host.js";
import type { Job } from "../runtime/jobs.js";
import { platformOf, prefixedJob } from "../runtime/platforms.js";
import { createRuntime, type Runtime } from "../runtime/runtime.js";
import { AgentStore, type AuditRow } from "../store-sql/index.js";
import { FakeDiscord, FakeGatewayServer, nextSnowflake } from "./fake-discord.js";

export interface HarnessOptions {
  agent: Agent;
  model: ModelClient | SwitchableModel;
  /** The agent's SQLite store. Node tests can pass `nodeSqliteStore()` from `@bmo-studio/agent-sdk/testing`. */
  store: SqlStore;
  sql?: SqlSource;
  services?: Services;
  secrets?: Record<string, string>;
  /** Reaches the MCP servers added through the admin API. */
  outbound?: Outbound;
  encryptionKey?: string;
  fallbackEncryptionKey?: string;
  tracer?: Tracer;
  host?: Host;
  /** Further platforms next to the fake Discord, for the entries in the agent's `access.platforms`. */
  webhooks?: WebhookChannel[];
  /** Start of the fake clock, in ms. */
  now?: number;
}

export interface FakeUser {
  user: DiscordUser;
  roles: string[];
}

export interface SayOptions {
  as: FakeUser;
  /** A channel or thread id; defaults to the first listed channel. */
  channel?: string;
  mention?: boolean;
  replyTo?: DiscordMessage;
  images?: string[];
  workspace?: string;
}

export interface Harness {
  readonly agent: Agent;
  readonly discord: FakeDiscord;
  readonly server: FakeGatewayServer;
  readonly gateway: DiscordGateway;
  readonly runtime: Runtime;
  readonly store: AgentStore;
  readonly jobs: Job[];
  readonly log: string[];
  readonly clock: { now(): number; advance(ms: number): void; set(ms: number): void };
  /** A staff member, with the agent's first listed role. */
  readonly staff: FakeUser;
  user(name: string, roles?: string[]): FakeUser;
  start(): Promise<void>;
  say(text: string, options: SayOptions): Promise<DiscordMessage>;
  click(messageId: string, label: string, as: FakeUser): Promise<void>;
  /** Sends an event to one of `webhooks`, as its platform would, and runs the jobs it makes. */
  deliver(channel: string, request: Request): Promise<Response>;
  tick(advanceMs?: number): Promise<void>;
  drain(): Promise<void>;
  /** Hands the job that failed last to the runtime again, as a queue does when the consumer died before acking it. */
  redeliver(): Promise<void>;
  /** The bot's messages after the given one, in all channels. */
  repliesAfter(message?: DiscordMessage): DiscordMessage[];
  audit(): Promise<AuditRow[]>;
}

const emptyServices: Services = {
  names: () => [],
  fetch: async (service) => {
    throw new Error(`no service ${service} in this harness`);
  },
};

const emptySql: SqlSource = {
  names: () => [],
  connect: async (name) => {
    throw new Error(`no SQL source ${name} in this harness`);
  },
};

/**
 * Runs an agent against a fake Discord: messages go through the real gateway, router, queue job,
 * runtime and store, with a scripted model and a clock the test moves.
 */
export async function createHarness(options: HarnessOptions): Promise<Harness> {
  let time = options.now ?? Date.UTC(2026, 0, 1);
  const clock = { now: () => time, advance: (ms: number) => void (time += ms), set: (ms: number) => void (time = ms) };
  const { agent } = options;
  const discord = new FakeDiscord(agent.access.workspace);
  for (const id of agent.access.channels) if (!platformOf(agent.access.platforms, id)) discord.addChannel(id);
  const log: string[] = [];
  const jobs: Job[] = [];
  const pending: Job[] = [];
  const rest = new DiscordRest({ token: "test-token", api: discord.api, fetch: discord.fetch, sleep: async () => {} });
  const server = new FakeGatewayServer(discord.bot, clock);
  const gateway: DiscordGateway = new DiscordGateway({
    token: "test-token",
    connection: server,
    gatewayUrl: async () => (await rest.gatewayUrl()).url,
    log: (line) => log.push(`gateway: ${line}`),
    random: () => 0.5,
    onDispatch: async (type, data) => {
      const job = await router.route(type, data);
      if (job) pending.push(job);
    },
  });
  server.gateway = gateway;
  const router = new DiscordRouter(agent, rest, () => gateway.botId, (line) => log.push(`router: ${line}`));
  const webhooks = options.webhooks ?? [];
  const context = { agent, secrets: secretsFrom(options.secrets ?? {}), log: (line: string) => void log.push(`channel: ${line}`) };
  const runtime = createRuntime(agent, {
    model: options.model,
    chat: new DiscordChat(rest, async () => discord.bot.id),
    chats: Object.fromEntries(webhooks.map((channel) => [channel.name, channel.chat(context)])),
    store: options.store,
    queue: { enqueue: async (job) => void pending.push(job) },
    clock,
    sql: options.sql ?? emptySql,
    services: options.services ?? emptyServices,
    secrets: secretsFrom(options.secrets ?? {}),
    ...(options.outbound ? { outbound: options.outbound } : {}),
    encryptionKey: options.encryptionKey,
    fallbackEncryptionKey: options.fallbackEncryptionKey,
    tracer: options.tracer ?? noopTracer,
    ...(options.host ? { host: options.host } : {}),
    log: (line) => log.push(`runtime: ${line}`),
  });
  const store = new AgentStore(options.store, agent.name);
  await store.migrate();

  let failed: { job: Job; delivery: number } | undefined;

  async function drain() {
    await server.flush();
    while (pending.length) {
      const job = pending.shift()!;
      jobs.push(job);
      try {
        await runtime.handle(job);
      } catch (error) {
        failed = { job, delivery: 1 };
        throw error;
      }
    }
  }

  const user = (name: string, roles: string[] = []): FakeUser => ({ user: { id: nextSnowflake(), username: name, global_name: name }, roles });

  return {
    agent,
    discord,
    server,
    gateway,
    runtime,
    store,
    jobs,
    log,
    clock,
    staff: user("staff", agent.access.roles.slice(0, 1)),
    user,
    async start() {
      await gateway.ensure();
      await server.flush();
      if (gateway.status !== "ready") throw new Error(`the gateway did not get ready: ${gateway.status}`);
    },
    async say(text, sayOptions) {
      const channelId = sayOptions.channel ?? agent.access.channels[0]!;
      if (!discord.channels.has(channelId)) discord.addChannel(channelId, sayOptions.workspace ?? agent.access.workspace);
      const mention = sayOptions.mention ?? !sayOptions.replyTo;
      const message = discord.post(channelId, sayOptions.as.user, mention ? `<@${discord.bot.id}> ${text}` : text, {
        ...(sayOptions.workspace ? { guild_id: sayOptions.workspace } : {}),
        member: { roles: sayOptions.as.roles },
        mentions: mention ? [discord.bot] : [],
        attachments: (sayOptions.images ?? []).map((url) => discord.attachment(url)),
        ...(sayOptions.replyTo ? { referenced_message: sayOptions.replyTo } : {}),
      });
      server.dispatch("MESSAGE_CREATE", message);
      await drain();
      return message;
    },
    async click(messageId, label, as) {
      const customId = discord.buttons(messageId)[label];
      if (!customId) throw new Error(`message ${messageId} has no ${label} button`);
      const message = discord.findMessage(messageId)!;
      server.dispatch("INTERACTION_CREATE", {
        id: nextSnowflake(),
        application_id: discord.applicationId,
        type: 3,
        token: `token-${nextSnowflake()}`,
        guild_id: discord.channels.get(message.channel_id)?.guild_id,
        channel_id: message.channel_id,
        member: { user: as.user, roles: as.roles },
        message: { id: messageId },
        data: { custom_id: customId, component_type: 2 },
      });
      await drain();
    },
    async deliver(name, request) {
      const channel = webhooks.find((webhook) => webhook.name === name);
      if (!channel) throw new Error(`no webhook channel ${name} in this harness`);
      const response = await channel.webhook({ ...context, enqueue: async (job) => void pending.push(prefixedJob(name, job)) }).handle(request);
      await drain();
      return response;
    },
    async tick(advanceMs = 0) {
      clock.advance(advanceMs);
      await runtime.tick();
      await drain();
    },
    drain,
    async redeliver() {
      if (!failed) throw new Error("no job has failed yet");
      await runtime.handle(failed.job, ++failed.delivery);
      await drain();
    },
    repliesAfter(message) {
      const after = message ? BigInt(message.id) : 0n;
      return discord.botMessages().filter((m) => BigInt(m.id) > after);
    },
    audit: () => store.auditRows(),
  };
}
