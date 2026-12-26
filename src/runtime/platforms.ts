import type { Channel } from "./channel.js";
import type { ChatApi } from "./chat.js";
import type { Agent } from "./define.js";
import type { ButtonClick, Job } from "./jobs.js";

/**
 * An agent on several chat platforms keeps one id space. The first channel's ids are used as they are; every other
 * platform's ids carry its name, as in `zalo:123`. Adapters see only their own plain ids: jobs gain the prefix on
 * their way to the queue, and `prefixedChat` removes it on the way out.
 */
export const platformId = (platform: string, id: string): string => `${platform}:${id}`;

/** The entry of `platforms` whose prefix the id carries; undefined for an id of the first channel. */
export function platformOf<T>(platforms: Readonly<Record<string, T>>, id: string): { name: string; value: T } | undefined {
  const at = id.indexOf(":");
  const name = id.slice(0, Math.max(at, 0));
  return name && Object.hasOwn(platforms, name) ? { name, value: platforms[name]! } : undefined;
}

/** A channel's job with the platform's name on its ids. */
export function prefixedJob(platform: string, job: Job): Job {
  const id = (value: string) => platformId(platform, value);
  switch (job.kind) {
    case "message": {
      const { message } = job;
      return {
        kind: "message",
        message: {
          ...message,
          id: id(message.id),
          channelId: id(message.channelId),
          homeChannelId: id(message.homeChannelId),
          author: { ...message.author, id: id(message.author.id) },
          ...(message.replyTo ? { replyTo: { ...message.replyTo, id: id(message.replyTo.id) } } : {}),
        },
      };
    }
    case "click": {
      const { click } = job;
      return {
        kind: "click",
        click: { ...click, id: id(click.id), channelId: id(click.channelId), messageId: id(click.messageId), user: { ...click.user, id: id(click.user.id) } },
      };
    }
    case "schedule":
      throw new Error("a channel cannot start a schedule");
  }
}

/** The platform's `ChatApi` for a runtime that knows its ids with the prefix. */
export function prefixedChat(platform: string, chat: ChatApi): ChatApi {
  const prefix = platformId(platform, "");
  const plain = (id: string) => (id.startsWith(prefix) ? id.slice(prefix.length) : id);
  const plainClick = (click: ButtonClick): ButtonClick => ({
    ...click,
    id: plain(click.id),
    channelId: plain(click.channelId),
    messageId: plain(click.messageId),
    user: { ...click.user, id: plain(click.user.id) },
  });
  return {
    maxLength: chat.maxLength,
    ...(chat.buttons === undefined ? {} : { buttons: chat.buttons }),
    ...(chat.threads === undefined ? {} : { threads: chat.threads }),
    async send(channelId, text, options) {
      const sent = await chat.send(plain(channelId), text, options?.replyTo ? { ...options, replyTo: plain(options.replyTo) } : options);
      return { id: platformId(platform, sent.id) };
    },
    edit: (channelId, messageId, text, options) => chat.edit(plain(channelId), plain(messageId), text, options),
    async startThread(channelId, messageId, name) {
      const thread = await chat.startThread(plain(channelId), plain(messageId), name);
      return thread && { id: platformId(platform, thread.id) };
    },
    history: (threadId, parentId, beforeId, limit) => chat.history(plain(threadId), plain(parentId), plain(beforeId), limit),
    ...(chat.link ? { link: (workspace, channelId, messageId) => chat.link!(workspace, plain(channelId), messageId === undefined ? undefined : plain(messageId)) } : {}),
    typing: (channelId) => chat.typing(plain(channelId)),
    whisper: (click, text) => chat.whisper(plainClick(click), text),
  };
}

/**
 * Checks a host's channels against the agent's access. The first one uses the ids directly under `access`;
 * each further one needs an entry in `access.platforms` under its name, and the other way round.
 */
export function checkChannels(agent: Agent, channels: readonly Channel[]): { first: Channel; others: Channel[] } {
  const [first, ...others] = channels;
  if (!first) throw new Error(`${agent.name}: no channel`);
  const problems: string[] = [];
  const names = new Set<string>();
  for (const { name } of channels) {
    if (names.has(name)) problems.push(`channel ${name} is listed twice`);
    names.add(name);
  }
  const { platforms } = agent.access;
  if (Object.hasOwn(platforms, first.name)) problems.push(`${first.name} is the first channel, so its ids go directly under access, not in access.platforms`);
  for (const { name } of others) if (!Object.hasOwn(platforms, name)) problems.push(`access.platforms has no entry for the channel ${name}`);
  for (const name of Object.keys(platforms)) if (!names.has(name)) problems.push(`access.platforms.${name} has no channel`);
  if (problems.length) throw new Error(`${agent.name}: ${problems.join("; ")}`);
  return { first, others };
}
