/** A message as the runtime sees it, whatever chat it came from. */
export interface ChatMessage {
  id: string;
  channelId: string;
  workspaceId?: string;
  /** The channel the access list names: the channel itself, or a thread's parent. */
  homeChannelId: string;
  inThread: boolean;
  author: { id: string; name: string };
  roles: string[];
  text: string;
  images: string[];
  attachments: string[];
  replyTo?: ContextMessage & { id: string };
}

/** One earlier message the model sees. */
export interface ContextMessage {
  authorName: string;
  fromBot: boolean;
  text: string;
  images: string[];
}

export interface ButtonClick {
  id: string;
  /** Whatever the channel needs to answer this click privately; opaque to the runtime. */
  replyHandle: string;
  customId: string;
  user: { id: string; name: string };
  roles: string[];
  workspaceId?: string;
  channelId: string;
  messageId: string;
}

export type Job =
  | { kind: "message"; message: ChatMessage }
  | { kind: "click"; click: ButtonClick }
  /** `trigger` is what started this schedule run, not one of the agent's `triggers`. */
  | { kind: "schedule"; scheduleId: string; runAt: number; trigger?: "cron" | "manual" };

export function jobKey(job: Job): string {
  switch (job.kind) {
    case "message":
      return `message:${job.message.id}`;
    case "click":
      return `click:${job.click.id}`;
    case "schedule":
      return `schedule:${job.scheduleId}:${job.runAt}`;
  }
}
