import type { ButtonClick, ContextMessage } from "./jobs.js";

export interface Button {
  id: string;
  label: string;
  style: "primary" | "secondary" | "danger";
}

export interface SendOptions {
  replyTo?: string;
  buttons?: Button[];
}

/** What the runtime needs from a chat platform; each channel adapter implements it. */
export interface ChatApi {
  /** Longest text one message can hold. */
  readonly maxLength: number;
  send(channelId: string, text: string, options?: SendOptions): Promise<{ id: string }>;
  edit(channelId: string, messageId: string, text: string, options?: { buttons?: Button[] }): Promise<void>;
  /** Opens a thread on a message; undefined when the platform refuses. */
  startThread(channelId: string, messageId: string, name: string): Promise<{ id: string } | undefined>;
  /** The thread so far, oldest first, its opening message included. */
  history(threadId: string, parentId: string, beforeId: string, limit: number): Promise<ContextMessage[]>;
  /** A link people can open to a channel or thread, or to a message in it. */
  link?(workspace: string, channelId: string, messageId?: string): string;
  typing(channelId: string): Promise<void>;
  /** A reply only the clicker sees. */
  whisper(click: ButtonClick, text: string): Promise<void>;
}
