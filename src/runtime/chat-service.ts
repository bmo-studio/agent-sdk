import { z } from "zod";
import type { ModelClient } from "../models/types.js";
import type { Scheduler } from "../ports.js";
import type { AgentStore, AuditKind, Confirmation } from "../store-sql/index.js";
import type { Agent, Asker } from "./define.js";
import type { ContextMessage } from "./jobs.js";
import { ScheduleError } from "./schedule-service.js";

/** Stands in for a channel id in the audit log, `ToolContext.channelId` and confirmations of the admin chat. */
export const ADMIN_CHAT = "admin-chat";
export const MAX_CHAT_QUESTION = 8000;
export const MAX_CHAT_MESSAGES = 50;

const chatInput = z
  .object({
    /** The conversation so far, oldest first; the last one is the question. The server keeps none of it. */
    messages: z
      .array(z.object({ role: z.enum(["user", "assistant"]), text: z.string().trim().min(1) }).strict())
      .min(1)
      .max(MAX_CHAT_MESSAGES),
  })
  .strict();
const decisionInput = z.object({ action: z.enum(["confirm", "cancel"]) }).strict();

export type ChatInput = z.input<typeof chatInput>;
export type ChatDecision = z.input<typeof decisionInput>["action"];

/** A step of an answer as it happens. `toolCallId` ties a tool's result or preview to its call. */
export type ChatEvent =
  | { type: "text"; text: string }
  | { type: "tool_call"; toolCallId: string; name: string; input: unknown }
  | { type: "tool_result"; toolCallId: string; text: string; isError: boolean }
  /** The tool waits for Confirm, sent as `POST /chat/confirmations/:id`. */
  | { type: "confirmation"; toolCallId: string; id: string; preview: string; expiresAt: string }
  | { type: "error"; message: string }
  | { type: "done" };

export interface ChatDecisionView {
  status: "done" | "failed" | "cancelled";
  /** The tool's result, or why it failed; empty after a cancel. */
  text: string;
}

/** Runs the answer; it reports every failure as an event and stops soon after `signal` aborts. */
export type ChatAnswer = (emit: (event: ChatEvent) => void, signal: AbortSignal) => Promise<void>;

export interface ChatService {
  /** Checks the question and counts it against the hourly limit, then hands back the answer to run. */
  ask(input: unknown, actor: string): Promise<ChatAnswer>;
  /** Confirms or cancels a tool call of the admin chat. */
  decide(id: string, input: unknown, actor: string): Promise<ChatDecisionView>;
}

interface ChatServiceDeps {
  agent: Agent;
  store: AgentStore;
  clock: Scheduler;
  audit: (kind: AuditKind, actorId: string | null, channelId: string | null, data: Record<string, unknown>) => Promise<void>;
  log: (line: string) => void;
  overLimit: (subject: string) => Promise<boolean>;
  model: () => Promise<ModelClient>;
  /** The question with its thread, as the model reads one from any channel. */
  question: (asker: Asker, text: string, history: ContextMessage[]) => string;
  answer: (run: { asker: Asker; text: string; model: ModelClient; emit: (event: ChatEvent) => void; signal: AbortSignal }) => Promise<string>;
  /** Runs a tool call whose confirmation was just settled as confirmed. */
  runConfirmed: (confirmation: Confirmation) => Promise<{ status: "done" | "failed"; text: string }>;
}

function parse<Schema extends z.ZodType>(schema: Schema, input: unknown): z.output<Schema> {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  throw new ScheduleError("invalid", z.prettifyError(result.error));
}

export function createChatService(deps: ChatServiceDeps): ChatService {
  const { agent, store, audit } = deps;
  const askerOf = (actor: string): Asker => ({ id: `admin:${actor}`, name: actor });

  return {
    async ask(input, actor) {
      const { messages } = parse(chatInput, input);
      const last = messages.at(-1)!;
      if (last.role !== "user") throw new ScheduleError("invalid", "the last message must be the question");
      if (last.text.length > MAX_CHAT_QUESTION) throw new ScheduleError("invalid", `the question is over ${MAX_CHAT_QUESTION} characters`);
      await store.migrate();
      const asker = askerOf(actor);
      await audit("message", asker.id, ADMIN_CHAT, { text: last.text.slice(0, 2000), images: 0 });
      // One budget for the whole chat: the caller picks the actor's name, so a budget per name would not limit anyone.
      if (await deps.overLimit(ADMIN_CHAT)) {
        await audit("refusal", asker.id, ADMIN_CHAT, { reason: "rate" });
        throw new ScheduleError("rate_limited", `This chat had ${agent.policy.limits.questionsPerHour} questions in the last hour, which is the agent's limit. Try again later.`);
      }
      const history = messages.slice(0, -1).map((m) => ({ authorName: asker.name, fromBot: m.role === "assistant", text: m.text, images: [] }));
      const text = deps.question(asker, last.text, history);

      return async (emit, signal) => {
        try {
          const model = await deps.model();
          const answer = await deps.answer({ asker, text, model, emit, signal });
          await audit("reply", asker.id, ADMIN_CHAT, { ...(model.provider ? { provider: model.provider } : {}), model: model.id, text: answer.slice(0, 4000) });
          emit({ type: "done" });
        } catch (error) {
          if (signal.aborted) return void (await audit("reply", asker.id, ADMIN_CHAT, { stopped: true }));
          deps.log(`chat answer failed: ${String(error)}`);
          await audit("error", asker.id, ADMIN_CHAT, { error: String(error) });
          emit({ type: "error", message: "Something went wrong while answering. Please try again." });
        }
      };
    },

    async decide(id, input, actor) {
      const { action } = parse(decisionInput, input);
      await store.migrate();
      const confirmation = await store.getConfirmation(id);
      // Only this chat's own: the token must not answer for someone who asked in a channel.
      if (!confirmation || confirmation.channelId !== ADMIN_CHAT) throw new ScheduleError("not_found", "no such confirmation");
      const asker = askerOf(actor);
      const at = deps.clock.now();
      const settle = async (to: "expired" | "cancelled" | "confirmed") => {
        if (!(await store.settleConfirmation(id, "pending", to, at))) throw new ScheduleError("conflict", "This was already answered.");
        await audit("confirmation", asker.id, ADMIN_CHAT, { id, tool: confirmation.tool, status: to });
      };
      if (confirmation.status !== "pending") throw new ScheduleError("conflict", `This was already ${confirmation.status}.`);
      if (at >= confirmation.expiresAt) {
        await settle("expired");
        throw new ScheduleError("conflict", "This expired. Ask again.");
      }
      if (action === "cancel") {
        await settle("cancelled");
        return { status: "cancelled", text: "" };
      }
      await settle("confirmed");
      return deps.runConfirmed(confirmation);
    },
  };
}
