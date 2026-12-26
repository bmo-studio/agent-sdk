import type { ChatConnection, Secrets } from "../ports.js";
import type { ChatApi } from "./chat.js";
import type { Agent } from "./define.js";
import type { ChannelStatus } from "./host.js";
import type { Job } from "./jobs.js";

export interface ChannelContext {
  agent: Agent;
  /** Host-level secrets, such as the bot token. Tools never see these. */
  secrets: Secrets;
  log: (line: string) => void;
}

/** Hands a question or click to the queue. */
export type Enqueue = (job: Job) => Promise<void>;

/**
 * A long-lived inbound connection, such as a chat gateway socket. The host owns the socket and one
 * alarm and feeds frames, closes and alarms in; the session turns events into jobs.
 */
export interface ChannelSession {
  readonly status: "idle" | "connecting" | "ready" | "waiting" | "failed";
  readonly failure?: string;
  /** Connects unless already connected or waiting to reconnect; called on every cron tick. */
  ensure(): Promise<void>;
  onMessage(data: string): Promise<void>;
  onClose(code: number, reason?: string): Promise<void>;
  onAlarm(): Promise<void>;
  /** Forgets in-memory socket state after the host lost the socket. */
  reset(): void;
}

/** Inbound events that the platform sends as HTTP requests. */
export interface ChannelWebhook {
  /**
   * Answers one POST from anyone on the internet: it must check that the platform sent it before it does anything else.
   * It turns the event into a job and returns; a thrown error is answered with a 500.
   */
  handle(request: Request): Promise<Response>;
  /** Whether the platform sends its events here, for the Runtime page. It must change nothing. Left out, the page says unknown. */
  status?(): Promise<ChannelStatus>;
}

interface ChannelBase {
  /** Lowercase letters, digits and dashes. It is the prefix of the platform's ids when it is not the agent's first channel. */
  readonly name: string;
  /** The outbound API the runtime answers with. */
  chat(ctx: ChannelContext): ChatApi;
}

/** A platform whose events come over a socket the agent opens. */
export interface SocketChannel extends ChannelBase {
  /** `enqueue` hands each question or click to the queue. */
  session(ctx: ChannelContext & { connection: ChatConnection; enqueue: Enqueue }): ChannelSession;
}

/** A platform that sends its events to a URL; the host serves it at `/channels/<name>`. */
export interface WebhookChannel extends ChannelBase {
  webhook(ctx: ChannelContext & { enqueue: Enqueue }): ChannelWebhook;
}

/** A chat platform: how the runtime answers on it, and how its events arrive. Ids are the platform's own. */
export type Channel = SocketChannel | WebhookChannel;
