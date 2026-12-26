import type { ChatApi, ContextMessage, Job, WebhookChannel } from "../../src/index.js";

export interface PagerEvent {
  id: string;
  chat: string;
  from: string;
  text?: string;
  /** Makes the event a click on this button of message `id`. */
  button?: string;
  thread?: boolean;
}

/** A made-up platform whose events come by webhook. It records its calls, so tests see the ids it is given. */
export function fakePager(options: { maxLength?: number; threads?: boolean; status?: WebhookStatus } = {}) {
  const calls: unknown[][] = [];
  const record = (...call: unknown[]) => void calls.push(call);
  let sent = 0;
  const chat: ChatApi = {
    maxLength: options.maxLength ?? 100,
    async send(channelId, text, sendOptions) {
      record("send", channelId, text, sendOptions ?? {});
      return { id: `sent-${++sent}` };
    },
    edit: async (channelId, messageId, text) => record("edit", channelId, messageId, text),
    async startThread(channelId, messageId) {
      record("startThread", channelId, messageId);
      return options.threads ? { id: `thread-${messageId}` } : undefined;
    },
    async history(threadId, parentId, beforeId): Promise<ContextMessage[]> {
      record("history", threadId, parentId, beforeId);
      return [];
    },
    typing: async (channelId) => record("typing", channelId),
    whisper: async (click, text) => record("whisper", click.channelId, click.user.id, text),
  };
  const channel: WebhookChannel = {
    name: "pager",
    chat: () => chat,
    webhook: ({ secrets, enqueue }) => ({
      async handle(request) {
        if (request.headers.get("x-pager-secret") !== secrets.require("PAGER_SECRET")) return new Response(null, { status: 403 });
        await enqueue(toJob((await request.json()) as PagerEvent));
        return new Response(null, { status: 200 });
      },
      ...(options.status ? { status: options.status } : {}),
    }),
  };
  return { channel, calls, of: (name: string) => calls.filter((call) => call[0] === name) };
}

type WebhookStatus = NonNullable<ReturnType<WebhookChannel["webhook"]>["status"]>;

function toJob(event: PagerEvent): Job {
  const user = { id: event.from, name: event.from };
  if (event.button) {
    return { kind: "click", click: { id: `${event.id}-click`, replyHandle: "", customId: event.button, user, roles: [], channelId: event.chat, messageId: event.id } };
  }
  return {
    kind: "message",
    message: { id: event.id, channelId: event.thread ? `thread-${event.chat}` : event.chat, homeChannelId: event.chat, inThread: event.thread ?? false, author: user, roles: [], text: event.text ?? "", images: [], attachments: [] },
  };
}

export const pagerEvent = (event: PagerEvent, secret = "pager-secret") =>
  new Request("https://agent/channels/pager", { method: "POST", headers: { "x-pager-secret": secret }, body: JSON.stringify(event) });
