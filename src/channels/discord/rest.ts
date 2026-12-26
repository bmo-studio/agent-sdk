import type { Button, ChatApi, SendOptions } from "../../runtime/chat.js";
import type { ButtonClick, ContextMessage } from "../../runtime/jobs.js";
import { ANSWERED_TYPES, contextMessage, type DiscordChannel, type DiscordMessage } from "./messages.js";

export const DISCORD_API = "https://discord.com/api/v10";
export const MAX_MESSAGE_LENGTH = 2000;

/** Every message the bot sends pings no one: users, roles, @everyone or the replied-to author. */
export const NO_MENTIONS = Object.freeze({ parse: [] as string[], replied_user: false });

export interface DiscordRestOptions {
  token: string;
  api?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

const STYLE = { primary: 1, secondary: 2, danger: 4 } as const;

function components(buttons: Button[] | undefined) {
  if (buttons === undefined) return undefined;
  if (!buttons.length) return [];
  return [
    {
      type: 1,
      components: buttons.map((button) => ({ type: 2, style: STYLE[button.style], label: button.label, custom_id: button.id })),
    },
  ];
}

export class DiscordError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** The REST calls the bot makes. Every send goes through `post`/`patch` here, which add `allowed_mentions`. */
export class DiscordRest {
  readonly api: string;
  private readonly fetcher: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: DiscordRestOptions) {
    this.api = options.api ?? DISCORD_API;
    this.fetcher = options.fetch ?? ((input, init) => fetch(input, init));
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async request<T>(method: string, route: string, body?: unknown, auth = true, retried = false): Promise<T> {
    const response = await this.fetcher(`${this.api}${route}`, {
      method,
      headers: {
        ...(auth ? { authorization: `Bot ${this.options.token}` } : {}),
        "user-agent": "DiscordBot (https://github.com/bmo-studio/agent-sdk, 0.1)",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = response.status === 204 ? undefined : await response.json().catch(() => undefined);
    if (response.status === 429 && !retried) {
      const after = Number((json as { retry_after?: number } | undefined)?.retry_after) || 1;
      await this.sleep(Math.min(after, 30) * 1000);
      return this.request(method, route, body, auth, true);
    }
    if (!response.ok) {
      const message = (json as { message?: string } | undefined)?.message ?? "";
      throw new DiscordError(`Discord ${method} ${route.split("?")[0]}: ${response.status} ${message}`.trim(), response.status);
    }
    return json as T;
  }

  gatewayUrl(): Promise<{ url: string }> {
    return this.request("GET", "/gateway/bot");
  }

  me(): Promise<{ id: string; username: string }> {
    return this.request("GET", "/users/@me");
  }

  channel(id: string): Promise<DiscordChannel> {
    return this.request("GET", `/channels/${id}`);
  }

  message(channelId: string, messageId: string): Promise<DiscordMessage> {
    return this.request("GET", `/channels/${channelId}/messages/${messageId}`);
  }

  messages(channelId: string, query: { before?: string; limit: number }): Promise<DiscordMessage[]> {
    const params = new URLSearchParams({ limit: String(query.limit) });
    if (query.before) params.set("before", query.before);
    return this.request("GET", `/channels/${channelId}/messages?${params}`);
  }

  send(channelId: string, content: string, options: SendOptions = {}): Promise<DiscordMessage> {
    return this.request("POST", `/channels/${channelId}/messages`, {
      content,
      allowed_mentions: NO_MENTIONS,
      ...(options.replyTo ? { message_reference: { message_id: options.replyTo, fail_if_not_exists: false } } : {}),
      ...(options.buttons ? { components: components(options.buttons) } : {}),
    });
  }

  edit(channelId: string, messageId: string, content: string, buttons?: Button[]): Promise<DiscordMessage> {
    return this.request("PATCH", `/channels/${channelId}/messages/${messageId}`, {
      content,
      allowed_mentions: NO_MENTIONS,
      ...(buttons ? { components: components(buttons) } : {}),
    });
  }

  startThread(channelId: string, messageId: string, name: string): Promise<DiscordChannel> {
    return this.request("POST", `/channels/${channelId}/messages/${messageId}/threads`, { name, auto_archive_duration: 1440 });
  }

  typing(channelId: string): Promise<void> {
    return this.request("POST", `/channels/${channelId}/typing`);
  }

  /** Answers a button click within Discord's three seconds; the work follows from the queue. */
  deferUpdate(interactionId: string, token: string): Promise<void> {
    return this.request("POST", `/interactions/${interactionId}/${token}/callback`, { type: 6 }, false);
  }

  followup(applicationId: string, token: string, content: string, ephemeral: boolean): Promise<DiscordMessage> {
    return this.request(
      "POST",
      `/webhooks/${applicationId}/${token}`,
      { content, allowed_mentions: NO_MENTIONS, ...(ephemeral ? { flags: 64 } : {}) },
      false,
    );
  }
}

/** The runtime's `ChatApi` over Discord REST. */
export class DiscordChat implements ChatApi {
  readonly maxLength = MAX_MESSAGE_LENGTH;

  constructor(
    readonly rest: DiscordRest,
    private readonly botId: () => Promise<string>,
  ) {}

  async send(channelId: string, text: string, options?: SendOptions): Promise<{ id: string }> {
    const message = await this.rest.send(channelId, text, options);
    return { id: message.id };
  }

  async edit(channelId: string, messageId: string, text: string, options?: { buttons?: Button[] }): Promise<void> {
    await this.rest.edit(channelId, messageId, text, options?.buttons);
  }

  async startThread(channelId: string, messageId: string, name: string): Promise<{ id: string } | undefined> {
    try {
      return { id: (await this.rest.startThread(channelId, messageId, name)).id };
    } catch {
      return undefined;
    }
  }

  async history(threadId: string, parentId: string, beforeId: string, limit: number): Promise<ContextMessage[]> {
    const botId = await this.botId();
    const starter = await this.rest.message(parentId, threadId).catch(() => undefined);
    const earlier = ((await this.rest.messages(threadId, { before: beforeId, limit }).catch(() => [])) ?? [])
      .filter((m) => ANSWERED_TYPES.has(m.type ?? 0))
      .reverse();
    return [...(starter ? [starter] : []), ...earlier].map((m) => contextMessage(m, botId));
  }

  link(guildId: string, channelId: string, messageId?: string): string {
    return `https://discord.com/channels/${[guildId, channelId, ...(messageId ? [messageId] : [])].join("/")}`;
  }

  typing(channelId: string): Promise<void> {
    return this.rest.typing(channelId);
  }

  async whisper(click: ButtonClick, text: string): Promise<void> {
    const [applicationId, token] = click.replyHandle.split("/");
    await this.rest.followup(applicationId!, token!, text, true);
  }
}
