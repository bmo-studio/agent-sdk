import type { ChatMessage } from "../../runtime/jobs.js";

export interface ZaloUser {
  id: string;
  display_name?: string;
  is_bot?: boolean;
}

export interface ZaloMessage {
  message_id: string;
  /** In ms. */
  date?: number;
  message_type?: string;
  from: ZaloUser;
  chat: { id: string; chat_type: "PRIVATE" | "GROUP" };
  text?: string;
  photo_url?: string;
  caption?: string;
  link_url?: string;
  title?: string;
}

export interface ZaloEvent {
  event_name: string;
  message?: ZaloMessage;
}

/** Reads the parts of an event the bot uses; undefined when it is not a message from a person. */
export function parseEvent(body: unknown): ZaloEvent & { message: ZaloMessage } | undefined {
  const event = body as Partial<ZaloEvent> | null;
  const message = event?.message;
  if (typeof event?.event_name !== "string" || !message) return undefined;
  const ids = [message.message_id, message.chat?.id, message.from?.id];
  if (!ids.every((id) => typeof id === "string" && id) || message.from.is_bot) return undefined;
  return { event_name: event.event_name, message };
}

const clean = (value: unknown): string => (typeof value === "string" ? value.normalize("NFC") : "");

/** Zalo writes a mention as "@" and the display name, with nothing that marks it as one. */
export function withoutMention(text: string, botName: string | undefined): string {
  const mention = botName && `@${clean(botName)}`;
  return (mention ? text.replace(mention, () => "") : text).replace(/[ \t]{2,}/g, " ").trim();
}

function textOf({ event_name, message }: ZaloEvent & { message: ZaloMessage }): string | undefined {
  switch (event_name) {
    case "message.text.received":
      return clean(message.text);
    case "message.image.received":
      return clean(message.caption);
    case "message.link.received": {
      const [caption, title, url] = [clean(message.caption), clean(message.title), clean(message.link_url)];
      return [caption, ...(caption.includes(url) ? [] : [title, url])].filter(Boolean).join("\n");
    }
    default:
      return undefined;
  }
}

/** Undefined for what the bot cannot read: stickers, voice, files, and messages Zalo withholds. */
export function toChatMessage(event: ZaloEvent & { message: ZaloMessage }, botName?: string): ChatMessage | undefined {
  const { message } = event;
  const text = textOf(event);
  if (text === undefined) return undefined;
  const photo = event.event_name === "message.image.received" && typeof message.photo_url === "string" && message.photo_url.startsWith("https://") ? [message.photo_url] : [];
  return {
    id: message.message_id,
    channelId: message.chat.id,
    homeChannelId: message.chat.id,
    inThread: false,
    author: { id: message.from.id, name: clean(message.from.display_name) || message.from.id },
    roles: [],
    text: message.chat.chat_type === "GROUP" ? withoutMention(text, botName) : text.trim(),
    images: photo,
    attachments: [],
  };
}

/**
 * The model's Markdown as Zalo's `parse_mode: "markdown"` can show it. Zalo reads "_" as italics even inside a link,
 * which breaks the link; it has no code spans, and its docs list no `[text](url)`.
 */
export function toZaloMarkdown(text: string): string {
  return text
    .replace(/^[ \t]*```.*$\n?/gm, "")
    .replaceAll("`", "")
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_link, label: string, url: string) => (label === url ? url : `${label}: ${url}`))
    .replace(/\\?_/g, "\\_");
}
