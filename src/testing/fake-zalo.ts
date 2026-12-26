import type { ZaloMessage, ZaloUser } from "../channels/zalo/messages.js";

export interface ZaloEventOptions {
  as?: ZaloUser;
  /** A group's id; left out, the message is in the sender's private chat. */
  group?: string;
  /** Sends a photo, with the text as its caption. */
  photo?: string;
  /** Another event name, such as "message.sticker.received". */
  event?: string;
  /** More fields of the message. */
  message?: Partial<ZaloMessage>;
  secret?: string;
}

/** An in-memory Zalo Bot API, as the real one answered on 2026-12-26, and the events it sends to a webhook. */
export class FakeZalo {
  readonly token = "1234:zalo-test-token";
  readonly secret = "zalo-webhook-secret";
  readonly bot = { id: "bot-1", account_name: "bot.test", account_type: "BASIC", can_join_groups: true, display_name: "Bot Thử Nghiệm" };
  /** Pass these to the harness or host. */
  readonly secrets = { ZALO_BOT_TOKEN: this.token, ZALO_WEBHOOK_SECRET: this.secret };
  readonly calls: { method: string; body: Record<string, unknown> }[] = [];
  webhookUrl = "https://agent.test/channels/zalo";
  /** Set to make the next call of this method fail with this error code. */
  failNext?: { method: string; code: number };
  private nextId = 1;

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = url.pathname.split("/").at(-1)!;
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const refuse = (error_code: number, description: string) => Response.json({ ok: false, description, error_code });
    if (url.pathname !== `/bot${this.token}/${method}`) return refuse(401, "Unauthorized");
    this.calls.push({ method, body });
    if (this.failNext?.method === method) {
      const { code } = this.failNext;
      delete this.failNext;
      return refuse(code, "Bad Request: Parameters are in an invalid format");
    }
    const answer = (result?: unknown) => Response.json({ ok: true, ...(result === undefined ? {} : { result }), error_code: 0 });
    switch (method) {
      case "getMe":
        return answer(this.bot);
      case "getWebhookInfo":
        return answer({ url: this.webhookUrl, updated_at: 0 });
      case "sendChatAction":
        return answer();
      case "sendMessage": {
        const text = String(body.text ?? "");
        if (!text || text.length > 2000) return refuse(400, "Bad Request: text must be 1 to 2000 characters");
        return answer({ message_id: `sent-${this.nextId++}`, date: 0, message_type: "CHAT_TEXT" });
      }
      default:
        return refuse(404, "Not Found");
    }
  };

  /** The messages the bot sent, oldest first. */
  get sent(): { chat: string; text: string; markdown: boolean }[] {
    return this.calls.filter((call) => call.method === "sendMessage").map(({ body }) => ({ chat: String(body.chat_id), text: String(body.text), markdown: body.parse_mode === "markdown" }));
  }

  /** The request Zalo makes to the webhook for a message. */
  event(text: string, options: ZaloEventOptions = {}): Request {
    const from = { is_bot: false, ...(options.as ?? { id: "user-1", display_name: "Lan" }) };
    const message: ZaloMessage = {
      message_id: `m-${this.nextId++}`,
      date: 0,
      message_type: options.photo ? "CHAT_PHOTO" : "CHAT_TEXT",
      from,
      chat: { id: options.group ?? from.id, chat_type: options.group ? "GROUP" : "PRIVATE" },
      ...(options.photo ? { photo_url: options.photo, caption: text } : { text }),
      ...options.message,
    };
    return new Request(this.webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json", "x-bot-api-secret-token": options.secret ?? this.secret },
      body: JSON.stringify({ event_name: options.event ?? (options.photo ? "message.image.received" : "message.text.received"), message }),
    });
  }
}
