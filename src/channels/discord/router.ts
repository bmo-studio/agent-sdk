import type { Agent } from "../../runtime/define.js";
import type { Job } from "../../runtime/jobs.js";
import { GUILD_TEXT, isForBot, toButtonClick, toChatMessage, type DiscordChannel, type DiscordInteraction, type DiscordMessage } from "./messages.js";
import type { DiscordRest } from "./rest.js";

const CHANNEL_CACHE = 2000;

/**
 * Turns gateway dispatches into jobs. It runs where the socket lives, does no model work and
 * makes only the REST calls it must: a channel lookup for threads, and the click acknowledgement.
 */
export class DiscordRouter {
  private readonly channels = new Map<string, DiscordChannel>();

  constructor(
    private readonly agent: Agent,
    private readonly rest: DiscordRest,
    private readonly botId: () => string | undefined,
    private readonly log: (line: string) => void = () => {},
  ) {}

  private async channel(message: DiscordMessage): Promise<DiscordChannel | undefined> {
    if (this.agent.access.channels.includes(message.channel_id)) {
      return { id: message.channel_id, type: GUILD_TEXT, ...(message.guild_id ? { guild_id: message.guild_id } : {}) };
    }
    const cached = this.channels.get(message.channel_id);
    if (cached) return cached;
    try {
      const channel = await this.rest.channel(message.channel_id);
      if (this.channels.size >= CHANNEL_CACHE) this.channels.delete(this.channels.keys().next().value!);
      this.channels.set(channel.id, channel);
      return channel;
    } catch (error) {
      this.log(`no channel ${message.channel_id}: ${String(error)}`);
      return undefined;
    }
  }

  remember(channel: DiscordChannel): void {
    this.channels.set(channel.id, channel);
  }

  async route(type: string, data: unknown): Promise<Job | undefined> {
    const botId = this.botId();
    if (!botId) return undefined;
    if (type === "GUILD_CREATE") {
      for (const thread of (data as { threads?: DiscordChannel[] }).threads ?? []) this.remember(thread);
      return undefined;
    }
    if (type === "THREAD_CREATE" || type === "THREAD_UPDATE" || type === "CHANNEL_UPDATE") {
      const channel = data as DiscordChannel;
      if (this.channels.has(channel.id) || channel.owner_id === botId) this.remember(channel);
      return undefined;
    }
    if (type === "MESSAGE_CREATE") {
      const message = data as DiscordMessage;
      if (message.author?.bot || message.author?.id === botId || !message.guild_id) return undefined;
      const channel = await this.channel(message);
      if (!channel || !isForBot(message, botId, channel)) return undefined;
      return { kind: "message", message: toChatMessage(message, channel, botId) };
    }
    if (type === "INTERACTION_CREATE") {
      const interaction = data as DiscordInteraction;
      const click = toButtonClick(interaction);
      if (!click || !click.customId.startsWith("agent:")) return undefined;
      await this.rest.deferUpdate(interaction.id, interaction.token).catch((error: unknown) => this.log(`ack failed: ${String(error)}`));
      return { kind: "click", click };
    }
    return undefined;
  }
}
