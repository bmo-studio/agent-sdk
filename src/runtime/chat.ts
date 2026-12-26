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
  /** False when messages cannot hold buttons: tools that need Confirm are then left out. Default true. */
  readonly buttons?: boolean;
  /**
   * False when the platform has no threads and no history to read. Every message then goes on with its chat: the runtime
   * reads the last exchanges from the agent's own audit log, and a photo without text waits for the sender's question. Default true.
   */
  readonly threads?: boolean;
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
