import type { ButtonClick, ChatMessage, ContextMessage } from "../../runtime/jobs.js";

export interface DiscordUser {
  id: string;
  username?: string;
  global_name?: string | null;
  bot?: boolean;
  member?: { nick?: string | null };
}

export interface DiscordMember {
  nick?: string | null;
  roles?: string[];
  user?: DiscordUser;
}

export interface DiscordAttachment {
  url: string;
  content_type?: string;
  filename?: string;
}

export interface DiscordMessage {
  id: string;
  channel_id: string;
  guild_id?: string;
  type?: number;
  content?: string;
  author?: DiscordUser;
  member?: DiscordMember;
  mentions?: DiscordUser[];
  attachments?: DiscordAttachment[];
  referenced_message?: DiscordMessage | null;
}

export interface DiscordChannel {
  id: string;
  type: number;
  guild_id?: string;
  parent_id?: string | null;
  owner_id?: string;
}

export interface DiscordInteraction {
  id: string;
  application_id: string;
  type: number;
  token: string;
  guild_id?: string;
  channel_id?: string;
  member?: DiscordMember;
  user?: DiscordUser;
  message?: { id: string };
  data?: { custom_id?: string; component_type?: number };
}

export const THREAD_TYPES = new Set([10, 11, 12]);
export const GUILD_TEXT = 0;
export const ANSWERED_TYPES = new Set([0, 19]);
const IMAGE_TYPES = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp", "image/gif"]);

export function displayName(user: DiscordUser | undefined, member?: DiscordMember | { nick?: string | null }): string {
  return member?.nick || user?.global_name || user?.username || user?.id || "?";
}

/** The text without the bot's own mention; other mentions read as @name. */
export function cleanContent(message: DiscordMessage, botId: string): string {
  const names = new Map((message.mentions ?? []).map((user) => [user.id, displayName(user, user.member)]));
  return (message.content ?? "")
    .replace(new RegExp(`<@!?${botId}>`, "g"), "")
    .replace(/<@!?(\d+)>/g, (whole, id: string) => (names.has(id) ? `@${names.get(id)}` : whole))
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function isImage(file: DiscordAttachment): boolean {
  return IMAGE_TYPES.has((file.content_type ?? "").split(";")[0]!.trim());
}

export function imageUrls(message: DiscordMessage | null | undefined): string[] {
  return (message?.attachments ?? []).filter(isImage).map((file) => file.url);
}

export function contextMessage(message: DiscordMessage, botId: string): ContextMessage {
  const files = (message.attachments ?? []).filter((file) => !isImage(file)).map((file) => `[file: ${file.filename ?? "attachment"}]`);
  return {
    authorName: displayName(message.author, message.member),
    fromBot: message.author?.id === botId,
    text: [cleanContent(message, botId), ...files].filter(Boolean).join("\n"),
    images: imageUrls(message),
  };
}

/** Whether a message is for the bot: it mentions the bot, replies to it, or is in a thread the bot opened. */
export function isForBot(message: DiscordMessage, botId: string, channel: DiscordChannel | undefined): boolean {
  if (message.author?.bot || !ANSWERED_TYPES.has(message.type ?? 0)) return false;
  if (!message.guild_id) return false;
  if ((message.mentions ?? []).some((user) => user.id === botId)) return true;
  if (message.referenced_message?.author?.id === botId) return true;
  return channel !== undefined && THREAD_TYPES.has(channel.type) && channel.owner_id === botId;
}

export function toChatMessage(message: DiscordMessage, channel: DiscordChannel, botId: string): ChatMessage {
  const inThread = THREAD_TYPES.has(channel.type);
  const replied = message.referenced_message ?? undefined;
  return {
    id: message.id,
    channelId: message.channel_id,
    ...(message.guild_id ? { workspaceId: message.guild_id } : {}),
    homeChannelId: inThread ? (channel.parent_id ?? channel.id) : message.channel_id,
    inThread,
    author: { id: message.author?.id ?? "", name: displayName(message.author, message.member) },
    roles: message.member?.roles ?? [],
    text: cleanContent(message, botId),
    images: imageUrls(message),
    attachments: (message.attachments ?? []).filter((file) => !isImage(file)).map((file) => file.filename ?? "attachment"),
    ...(replied ? { replyTo: { id: replied.id, ...contextMessage(replied, botId) } } : {}),
  };
}

export function toButtonClick(interaction: DiscordInteraction): ButtonClick | undefined {
  if (interaction.type !== 3 || !interaction.data?.custom_id || !interaction.message || !interaction.channel_id) return undefined;
  const user = interaction.member?.user ?? interaction.user;
  if (!user) return undefined;
  return {
    id: interaction.id,
    replyHandle: `${interaction.application_id}/${interaction.token}`,
    customId: interaction.data.custom_id,
    user: { id: user.id, name: displayName(user, interaction.member) },
    roles: interaction.member?.roles ?? [],
    ...(interaction.guild_id ? { workspaceId: interaction.guild_id } : {}),
    channelId: interaction.channel_id,
    messageId: interaction.message.id,
  };
}
