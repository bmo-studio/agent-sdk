import type { ChatConnection, Secrets } from "../ports.js";
import type { ChatApi } from "./chat.js";
import type { Agent } from "./define.js";
import type { Job } from "./jobs.js";

export interface ChannelContext {
  agent: Agent;
  /** Host-level secrets, such as the bot token. Tools never see these. */
  secrets: Secrets;
  log: (line: string) => void;
}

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

/** A chat platform: how the runtime answers on it, and how its events arrive. */
export interface Channel {
  readonly name: string;
  /** The outbound API the runtime answers with. */
  chat(ctx: ChannelContext): ChatApi;
  /** The inbound session; `enqueue` hands each question or click to the queue. */
  session(ctx: ChannelContext & { connection: ChatConnection; enqueue: (job: Job) => Promise<void> }): ChannelSession;
}
