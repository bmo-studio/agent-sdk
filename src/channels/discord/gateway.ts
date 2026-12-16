import type { ChatConnection } from "../../ports.js";

/** GUILDS, GUILD_MESSAGES and MESSAGE_CONTENT (privileged: turn it on in the Developer Portal). */
export const INTENTS = (1 << 0) | (1 << 9) | (1 << 15);

export const FATAL_CLOSE: Record<number, string> = {
  4004: "Discord refused the token",
  4010: "invalid shard",
  4011: "sharding required",
  4012: "invalid gateway API version",
  4013: "invalid gateway intents",
  4014: "the Message Content intent is off: turn it on in the Developer Portal (Bot > Privileged Gateway Intents)",
};
const NEW_SESSION_CLOSE = new Set([4007, 4009]);
export const HELLO_TIMEOUT_MS = 30_000;
const MAX_BACKOFF_MS = 60_000;

export interface GatewayPayload {
  op: number;
  d?: unknown;
  s?: number | null;
  t?: string | null;
}

interface Saved {
  sessionId?: string;
  seq?: number | null;
  resumeUrl?: string;
  gatewayUrl?: string;
  botId?: string;
}

export interface GatewayOptions {
  token: string;
  connection: ChatConnection;
  /** The gateway URL, from GET /gateway/bot. */
  gatewayUrl: () => Promise<string>;
  onDispatch: (type: string, data: unknown) => Promise<void> | void;
  log?: (line: string) => void;
  random?: () => number;
}

export type GatewayStatus = "idle" | "connecting" | "ready" | "waiting" | "failed";

/**
 * The Discord gateway protocol as a state machine. The host owns the socket and the one alarm,
 * and feeds frames, closes and alarms in; the gateway never touches a timer or socket itself.
 */
export class DiscordGateway {
  status: GatewayStatus = "idle";
  failure?: string;
  private saved: Saved = {};
  private loaded = false;
  private failures = 0;
  private acked = true;
  private interval = 0;
  private resuming = false;
  private helloBy?: number;
  private beatAt?: number;
  private reconnectAt?: number;
  private readonly log: (line: string) => void;
  private readonly random: () => number;

  constructor(private readonly options: GatewayOptions) {
    this.log = options.log ?? (() => {});
    this.random = options.random ?? Math.random;
  }

  get botId(): string | undefined {
    return this.saved.botId;
  }

  get sequence(): number | null | undefined {
    return this.saved.seq;
  }

  get sessionId(): string | undefined {
    return this.saved.sessionId;
  }

  private get conn(): ChatConnection {
    return this.options.connection;
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    this.saved = (await this.conn.storage.get<Saved>("gateway")) ?? {};
    this.loaded = true;
  }

  private async save(): Promise<void> {
    await this.conn.storage.put("gateway", this.saved);
  }

  /** Connects unless already connected or waiting to reconnect. Safe to call from every cron tick. */
  async ensure(): Promise<void> {
    await this.load();
    if (this.status === "idle") await this.connect();
  }

  private async connect(): Promise<void> {
    this.status = "connecting";
    this.reconnectAt = undefined;
    this.beatAt = undefined;
    this.acked = true;
    this.resuming = Boolean(this.saved.sessionId && this.saved.resumeUrl);
    try {
      let base = this.resuming ? this.saved.resumeUrl : this.saved.gatewayUrl;
      if (!base) {
        base = await this.options.gatewayUrl();
        this.saved.gatewayUrl = base;
        await this.save();
      }
      this.helloBy = this.conn.now() + HELLO_TIMEOUT_MS;
      await this.conn.setAlarm(this.helloBy);
      await this.conn.open(`${base.replace(/\/$/, "")}/?v=10&encoding=json`);
    } catch (error) {
      await this.retry(`cannot open the gateway: ${String(error)}`);
    }
  }

  private send(payload: GatewayPayload): void {
    this.conn.send(JSON.stringify(payload));
  }

  private async schedule(): Promise<void> {
    const next = [this.helloBy, this.beatAt, this.reconnectAt].filter((t): t is number => t !== undefined);
    if (next.length) await this.conn.setAlarm(Math.min(...next));
  }

  private async retry(reason: string): Promise<void> {
    if (this.status === "failed") return;
    this.failures++;
    const wait = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** (this.failures - 1)) * (0.5 + this.random() / 2);
    this.log(`${reason}; reconnecting in ${Math.round(wait / 1000)}s`);
    this.status = "waiting";
    this.helloBy = undefined;
    this.beatAt = undefined;
    this.reconnectAt = this.conn.now() + wait;
    await this.schedule();
  }

  /** Drops the current socket without waiting for its close, keeping the session resumable. */
  private async abandon(reason: string): Promise<void> {
    try {
      this.conn.close(4000, reason);
    } catch {
      // already closed
    }
    await this.retry(reason);
  }

  async onMessage(data: string): Promise<void> {
    await this.load();
    const payload = JSON.parse(data) as GatewayPayload;
    if (payload.s != null) this.saved.seq = payload.s;
    switch (payload.op) {
      case 10: {
        const { heartbeat_interval } = payload.d as { heartbeat_interval: number };
        this.interval = heartbeat_interval;
        this.helloBy = undefined;
        this.beatAt = this.conn.now() + Math.floor(heartbeat_interval * this.random());
        if (this.resuming) {
          this.send({ op: 6, d: { token: this.options.token, session_id: this.saved.sessionId, seq: this.saved.seq ?? null } });
        } else {
          this.send({
            op: 2,
            d: { token: this.options.token, intents: INTENTS, properties: { os: "workers", browser: "agent-sdk", device: "agent-sdk" } },
          });
        }
        await this.schedule();
        return;
      }
      case 11:
        this.acked = true;
        return;
      case 1:
        this.send({ op: 1, d: this.saved.seq ?? null });
        return;
      case 7:
        await this.abandon("reconnect requested");
        return;
      case 9:
        if (!payload.d) {
          this.saved.sessionId = undefined;
          this.saved.resumeUrl = undefined;
          this.saved.seq = null;
          await this.save();
        }
        await this.abandon("invalid session");
        return;
      case 0:
        await this.dispatch(payload);
        return;
    }
  }

  private async dispatch(payload: GatewayPayload): Promise<void> {
    if (payload.t === "READY") {
      const d = payload.d as { session_id: string; resume_gateway_url: string; user: { id: string; username: string } };
      this.saved.sessionId = d.session_id;
      this.saved.resumeUrl = d.resume_gateway_url;
      this.saved.botId = d.user.id;
      this.failures = 0;
      this.status = "ready";
      this.log(`connected as ${d.user.username} (${d.user.id})`);
    } else if (payload.t === "RESUMED") {
      this.failures = 0;
      this.status = "ready";
      this.log("resumed");
    }
    await this.save();
    if (payload.t && payload.t !== "READY" && payload.t !== "RESUMED") await this.options.onDispatch(payload.t, payload.d);
  }

  async onClose(code: number, reason = ""): Promise<void> {
    await this.load();
    if (this.status === "failed" || this.status === "waiting") return;
    const fatal = FATAL_CLOSE[code];
    if (fatal) {
      this.status = "failed";
      this.failure = fatal;
      this.helloBy = this.beatAt = this.reconnectAt = undefined;
      this.log(`gateway closed for good: ${fatal}`);
      return;
    }
    if (NEW_SESSION_CLOSE.has(code)) {
      this.saved.sessionId = undefined;
      this.saved.resumeUrl = undefined;
      this.saved.seq = null;
      await this.save();
    }
    await this.retry(`gateway closed (${code}${reason ? ` ${reason}` : ""})`);
  }

  async onAlarm(): Promise<void> {
    await this.load();
    const now = this.conn.now();
    if (this.status === "idle") return this.connect();
    if (this.reconnectAt !== undefined && now >= this.reconnectAt) return this.connect();
    if (this.helloBy !== undefined && now >= this.helloBy) return this.abandon(`no gateway hello within ${HELLO_TIMEOUT_MS / 1000}s`);
    if (this.beatAt !== undefined && now >= this.beatAt) {
      if (!this.acked) return this.abandon("no heartbeat ack");
      this.acked = false;
      this.send({ op: 1, d: this.saved.seq ?? null });
      this.beatAt = now + this.interval;
    }
    await this.schedule();
  }

  /** Forgets the in-memory socket state after the host lost the socket (an evicted Durable Object). */
  reset(): void {
    this.status = "idle";
    this.helloBy = this.beatAt = this.reconnectAt = undefined;
  }
}
