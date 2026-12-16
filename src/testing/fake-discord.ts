import type { DiscordGateway, GatewayPayload } from "../channels/discord/gateway.js";
import type { DiscordAttachment, DiscordChannel, DiscordMessage, DiscordUser } from "../channels/discord/messages.js";
import type { ChatConnection, KeyValue } from "../ports.js";

export interface RecordedRequest {
  method: string;
  path: string;
  body: Record<string, unknown> | undefined;
}

export interface FakeMember {
  user: DiscordUser;
  roles: string[];
  nick?: string;
}

export function memoryKeyValue(): KeyValue & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    get: async <T>(key: string) => structuredClone(data.get(key)) as T | undefined,
    put: async (key, value) => void data.set(key, structuredClone(value)),
    delete: async (key) => void data.delete(key),
  };
}

let snowflake = 1_000_000_000_000_000n;
export function nextSnowflake(): string {
  snowflake += 1n;
  return String(snowflake);
}

/** An in-memory Discord REST API: channels, threads, messages, buttons and interaction replies. */
export class FakeDiscord {
  readonly api = "https://discord.test/api/v10";
  readonly applicationId = nextSnowflake();
  readonly bot: DiscordUser = { id: nextSnowflake(), username: "agent-bot", bot: true };
  readonly channels = new Map<string, DiscordChannel>();
  readonly messages = new Map<string, DiscordMessage[]>();
  readonly requests: RecordedRequest[] = [];
  readonly whispers: { token: string; content: string; ephemeral: boolean }[] = [];
  readonly acks: string[] = [];
  /** Set to make the next POST fail with this status. */
  failNext?: { path: RegExp; status: number };

  constructor(readonly workspaceId: string = nextSnowflake()) {}

  addChannel(id: string = nextSnowflake(), workspaceId = this.workspaceId): DiscordChannel {
    const channel = { id, type: 0, guild_id: workspaceId };
    this.channels.set(id, channel);
    this.messages.set(id, []);
    return channel;
  }

  history(channelId: string): DiscordMessage[] {
    return this.messages.get(channelId) ?? [];
  }

  /** The messages the bot sent, in all channels, oldest first. */
  botMessages(): DiscordMessage[] {
    return [...this.messages.values()].flat().filter((m) => m.author?.id === this.bot.id);
  }

  findMessage(id: string): DiscordMessage | undefined {
    for (const list of this.messages.values()) {
      const found = list.find((m) => m.id === id);
      if (found) return found;
    }
    return undefined;
  }

  post(channelId: string, author: DiscordUser, content: string, extra: Partial<DiscordMessage> = {}): DiscordMessage {
    const channel = this.channels.get(channelId);
    const message: DiscordMessage = {
      id: nextSnowflake(),
      channel_id: channelId,
      ...(channel?.guild_id ? { guild_id: channel.guild_id } : {}),
      type: extra.referenced_message ? 19 : 0,
      content,
      author,
      mentions: [],
      attachments: [],
      ...extra,
    };
    if (!this.messages.has(channelId)) this.messages.set(channelId, []);
    this.messages.get(channelId)!.push(message);
    return message;
  }

  private json(status: number, body?: unknown): Response {
    return body === undefined ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const path = url.pathname.replace(/^\/api\/v10/, "");
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    this.requests.push({ method, path: `${path}${url.search}`, body });
    if (this.failNext && method !== "GET" && this.failNext.path.test(path)) {
      const { status } = this.failNext;
      this.failNext = undefined;
      return this.json(status, { message: "failed on purpose" });
    }
    let m: RegExpMatchArray | null;
    if (method === "GET" && path === "/gateway/bot") return this.json(200, { url: "wss://gateway.discord.test" });
    if (method === "GET" && path === "/users/@me") return this.json(200, this.bot);
    if ((m = path.match(/^\/channels\/(\d+)$/)) && method === "GET") {
      const channel = this.channels.get(m[1]!);
      return channel ? this.json(200, channel) : this.json(404, { message: "Unknown Channel" });
    }
    if ((m = path.match(/^\/channels\/(\d+)\/messages\/(\d+)\/threads$/)) && method === "POST") {
      const parent = this.channels.get(m[1]!);
      if (!parent) return this.json(404, { message: "Unknown Channel" });
      const thread: DiscordChannel = { id: m[2]!, type: 11, guild_id: parent.guild_id!, parent_id: parent.id, owner_id: this.bot.id };
      this.channels.set(thread.id, thread);
      this.messages.set(thread.id, []);
      return this.json(201, thread);
    }
    if ((m = path.match(/^\/channels\/(\d+)\/messages\/(\d+)$/))) {
      const message = this.history(m[1]!).find((x) => x.id === m![2]);
      if (!message) return this.json(404, { message: "Unknown Message" });
      if (method === "GET") return this.json(200, message);
      if (method === "PATCH") {
        Object.assign(message, { content: body?.content, components: body?.components ?? (message as { components?: unknown }).components });
        return this.json(200, message);
      }
    }
    if ((m = path.match(/^\/channels\/(\d+)\/messages$/))) {
      if (method === "GET") {
        const limit = Number(url.searchParams.get("limit") ?? 50);
        const before = url.searchParams.get("before");
        let list = this.history(m[1]!);
        if (before) list = list.filter((x) => BigInt(x.id) < BigInt(before));
        return this.json(200, list.slice(-limit).reverse());
      }
      if (method === "POST") {
        if (!this.channels.has(m[1]!)) return this.json(404, { message: "Unknown Channel" });
        const reference = (body?.message_reference as { message_id?: string } | undefined)?.message_id;
        const message = this.post(m[1]!, this.bot, String(body?.content ?? ""), {
          ...(reference ? { referenced_message: this.findMessage(reference) ?? null } : {}),
        });
        Object.assign(message, { components: body?.components, allowed_mentions: body?.allowed_mentions });
        return this.json(200, message);
      }
    }
    if ((m = path.match(/^\/channels\/(\d+)\/typing$/)) && method === "POST") return this.json(204);
    if ((m = path.match(/^\/interactions\/(\d+)\/([^/]+)\/callback$/)) && method === "POST") {
      this.acks.push(m[1]!);
      return this.json(204);
    }
    if ((m = path.match(/^\/webhooks\/(\d+)\/([^/]+)$/)) && method === "POST") {
      this.whispers.push({ token: m[2]!, content: String(body?.content ?? ""), ephemeral: body?.flags === 64 });
      return this.json(200, { id: nextSnowflake() });
    }
    return this.json(404, { message: `fake Discord has no route ${method} ${path}` });
  };

  /** The custom ids of a message's buttons, by label. */
  buttons(messageId: string): Record<string, string> {
    const message = this.findMessage(messageId) as (DiscordMessage & { components?: { components: { label: string; custom_id: string }[] }[] }) | undefined;
    const out: Record<string, string> = {};
    for (const row of message?.components ?? []) for (const button of row.components) out[button.label] = button.custom_id;
    return out;
  }

  attachment(url: string, contentType = "image/png"): DiscordAttachment {
    return { url, content_type: contentType, filename: url.split("/").pop() ?? "file" };
  }
}

/**
 * A fake gateway server that is also the gateway's `ChatConnection`: it answers identify, resume
 * and heartbeats, and queues frames until `flush` delivers them.
 */
export class FakeGatewayServer implements ChatConnection {
  readonly storage = memoryKeyValue();
  readonly opened: string[] = [];
  readonly received: GatewayPayload[] = [];
  readonly closes: number[] = [];
  alarmAt?: number;
  isOpen = false;
  heartbeatInterval = 41_250;
  /** When false, heartbeats get no ack, to test zombie detection. */
  ack = true;
  private inbox: string[] = [];
  private seq = 0;
  private sessions = 0;
  gateway?: DiscordGateway;

  constructor(
    private readonly bot: DiscordUser,
    readonly clock: { now(): number },
  ) {}

  now(): number {
    return this.clock.now();
  }

  async open(url: string): Promise<void> {
    this.opened.push(url);
    this.isOpen = true;
    this.inbox = [JSON.stringify({ op: 10, d: { heartbeat_interval: this.heartbeatInterval } })];
  }

  send(data: string): void {
    if (!this.isOpen) throw new Error("socket is closed");
    const payload = JSON.parse(data) as GatewayPayload;
    this.received.push(payload);
    if (payload.op === 2) {
      this.sessions++;
      this.seq = 0;
      this.dispatch("READY", { session_id: `session-${this.sessions}`, resume_gateway_url: "wss://resume.discord.test", user: this.bot });
    } else if (payload.op === 6) this.dispatch("RESUMED", {});
    else if (payload.op === 1 && this.ack) this.inbox.push(JSON.stringify({ op: 11 }));
  }

  close(code: number): void {
    this.isOpen = false;
    this.closes.push(code);
  }

  async setAlarm(atMs: number): Promise<void> {
    this.alarmAt = atMs;
  }

  dispatch(type: string, data: unknown): void {
    this.inbox.push(JSON.stringify({ op: 0, t: type, s: ++this.seq, d: data }));
  }

  frame(payload: GatewayPayload): void {
    this.inbox.push(JSON.stringify(payload));
  }

  async flush(): Promise<void> {
    if (!this.gateway) throw new Error("no gateway attached");
    while (this.isOpen && this.inbox.length) await this.gateway.onMessage(this.inbox.shift()!);
  }

  /** Closes from the server side, as a network drop or Discord would. */
  async drop(code: number, reason = ""): Promise<void> {
    this.isOpen = false;
    this.inbox = [];
    await this.gateway?.onClose(code, reason);
  }

  identifies(): number {
    return this.received.filter((p) => p.op === 2).length;
  }

  resumes(): number {
    return this.received.filter((p) => p.op === 6).length;
  }

  heartbeats(): number {
    return this.received.filter((p) => p.op === 1).length;
  }
}
