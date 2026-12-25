import type { SocketChannel } from "../../runtime/channel.js";
import { DiscordGateway } from "./gateway.js";
import { DiscordChat, DiscordRest } from "./rest.js";
import { DiscordRouter } from "./router.js";

export interface DiscordChannelOptions {
  /** The secret holding the bot token. Default "DISCORD_BOT_TOKEN". */
  tokenSecret?: string;
  /** The REST base URL, for tests. */
  api?: string;
}

/** Discord over the gateway WebSocket: mentions, replies and thread follow-ups, with button clicks. */
export function discordChannel(options: DiscordChannelOptions = {}): SocketChannel {
  const tokenSecret = options.tokenSecret ?? "DISCORD_BOT_TOKEN";
  const rest = (token: string) => new DiscordRest({ token, ...(options.api ? { api: options.api } : {}) });
  return {
    name: "discord",
    chat({ secrets }) {
      const client = rest(secrets.require(tokenSecret));
      let botId: Promise<string> | undefined;
      return new DiscordChat(client, () => (botId ??= client.me().then((me) => me.id)));
    },
    session({ agent, secrets, connection, enqueue, log }) {
      const token = secrets.require(tokenSecret);
      const client = rest(token);
      const gateway: DiscordGateway = new DiscordGateway({
        token,
        connection,
        gatewayUrl: async () => (await client.gatewayUrl()).url,
        log,
        onDispatch: async (type, data) => {
          const job = await router.route(type, data);
          if (job) await enqueue(job);
        },
      });
      const router = new DiscordRouter(agent, client, () => gateway.botId, log);
      return gateway;
    },
  };
}
