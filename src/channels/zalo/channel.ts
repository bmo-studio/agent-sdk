import type { ChannelContext, WebhookChannel } from "../../runtime/channel.js";
import type { ChannelStatus } from "../../runtime/host.js";
import { sameSecret } from "../../runtime/secret.js";
import { ZaloApi, zaloChat } from "./api.js";
import { parseEvent, toChatMessage } from "./messages.js";

export interface ZaloChannelOptions {
  /** The secret holding the bot token. Default "ZALO_BOT_TOKEN". */
  tokenSecret?: string;
  /** The secret Zalo sends with every event: the `secret_token` given to `setWebhook`. Default "ZALO_WEBHOOK_SECRET". */
  webhookSecret?: string;
  /** The API's base URL and fetch, for tests. */
  api?: string;
  fetch?: typeof fetch;
}

const NAME = "zalo";
const SECRET_HEADER = "x-bot-api-secret-token";

/**
 * Zalo Bot Platform (not an Official Account), by webhook: private chats, and group messages that mention the bot.
 * It has no threads, buttons, edits or history.
 */
export function zaloChannel(options: ZaloChannelOptions = {}): WebhookChannel {
  const apiOf = ({ secrets }: ChannelContext) =>
    new ZaloApi({
      token: secrets.require(options.tokenSecret ?? "ZALO_BOT_TOKEN"),
      ...(options.api ? { api: options.api } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  let botName: string | undefined;

  return {
    name: NAME,
    chat: (ctx) => zaloChat(apiOf(ctx)),
    webhook(ctx) {
      const { secrets, enqueue, log } = ctx;

      /** Kept once known. Without it a group's question only keeps the mention in its text. */
      async function nameOfBot(): Promise<string | undefined> {
        try {
          return (botName ??= (await apiOf(ctx).me()).display_name);
        } catch (error) {
          log(`the Zalo bot's name is unknown: ${String(error)}`);
          return undefined;
        }
      }

      return {
        async handle(request) {
          const secret = secrets.require(options.webhookSecret ?? "ZALO_WEBHOOK_SECRET");
          if (!(await sameSecret(request.headers.get(SECRET_HEADER) ?? "", secret))) return new Response("Forbidden", { status: 403 });
          const event = parseEvent(await request.json().catch(() => null));
          const message = event && toChatMessage(event, event.message.chat.chat_type === "GROUP" ? await nameOfBot() : undefined);
          if (message) await enqueue({ kind: "message", message });
          return Response.json({ message: "Success" });
        },
        async status(): Promise<ChannelStatus> {
          const { url } = await apiOf(ctx).webhook();
          if (!url) return { connection: "failed", failure: "no webhook is set at Zalo" };
          return url.endsWith(`/channels/${NAME}`) ? { connection: "connected" } : { connection: "failed", failure: "Zalo sends the events to another address" };
        },
      };
    },
  };
}
