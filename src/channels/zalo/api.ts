import type { ChatApi } from "../../runtime/chat.js";
import { toZaloMarkdown } from "./messages.js";

export const ZALO_API = "https://bot-api.zaloplatforms.com";
/** Zalo's own limit for a message, its Markdown included. */
const ZALO_TEXT = 2000;
/** Leaves room for the escapes `toZaloMarkdown` adds. */
export const MAX_MESSAGE_LENGTH = 1900;
const TIMEOUT_MS = 10_000;
const BAD_REQUEST = 400;
const QUOTA = 429;

export interface ZaloApiOptions {
  token: string;
  api?: string;
  fetch?: typeof fetch;
}

export class ZaloError extends Error {
  constructor(
    message: string,
    /** Zalo's `error_code`; undefined when there was no answer from Zalo. */
    readonly code?: number,
  ) {
    super(message);
  }
}

/** Zalo's Bot API. The token is part of every URL, so no error here may carry one. */
export class ZaloApi {
  private readonly fetcher: typeof fetch;

  constructor(private readonly options: ZaloApiOptions) {
    this.fetcher = options.fetch ?? ((input, init) => fetch(input, init));
  }

  /** Zalo answers a refused request with HTTP 200 too; `ok` in the body tells. */
  async call<T>(method: string, body: Record<string, unknown> = {}): Promise<T> {
    let status: number;
    let answer: { ok?: boolean; result?: T; description?: string; error_code?: number } | undefined;
    try {
      const response = await this.fetcher(`${this.options.api ?? ZALO_API}/bot${this.options.token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      status = response.status;
      answer = (await response.json().catch(() => undefined)) as typeof answer;
    } catch (error) {
      throw new ZaloError(`Zalo ${method}: ${String(error).replaceAll(this.options.token, "<token>")}`);
    }
    if (answer?.ok) return answer.result as T;
    const code = answer?.error_code ?? status;
    throw new ZaloError(`Zalo ${method}: ${code} ${code === QUOTA ? "the bot's monthly message quota is spent" : (answer?.description ?? "")}`.trim(), code);
  }

  me(): Promise<{ id: string; display_name?: string }> {
    return this.call("getMe");
  }

  webhook(): Promise<{ url?: string }> {
    return this.call("getWebhookInfo");
  }
}

const unsupported = (what: string) => async (): Promise<never> => {
  throw new Error(`Zalo bots cannot ${what}`);
};

export function zaloChat(api: ZaloApi): ChatApi {
  const post = (chatId: string, text: string, markdown: boolean) =>
    api.call<{ message_id: string }>("sendMessage", { chat_id: chatId, text, ...(markdown ? { parse_mode: "markdown" } : {}) });
  return {
    maxLength: MAX_MESSAGE_LENGTH,
    threads: false,
    buttons: false,
    async send(chatId, text) {
      const markdown = toZaloMarkdown(text);
      if (!markdown.trim() || markdown.length > ZALO_TEXT) return { id: (await post(chatId, text, false)).message_id };
      try {
        return { id: (await post(chatId, markdown, true)).message_id };
      } catch (error) {
        // Refused, so not sent: an answer with stray marks beats none.
        if (!(error instanceof ZaloError) || error.code !== BAD_REQUEST) throw error;
        return { id: (await post(chatId, text, false)).message_id };
      }
    },
    typing: (chatId) => api.call("sendChatAction", { chat_id: chatId, action: "typing" }),
    edit: unsupported("edit a message"),
    whisper: unsupported("answer a click"),
    startThread: async () => undefined,
    history: async () => [],
  };
}
