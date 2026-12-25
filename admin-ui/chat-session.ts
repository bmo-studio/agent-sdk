import type { ChatEvent, ChatInput } from "../src/runtime/chat-service.js";
import { ApiError, type Api } from "./api.js";

export interface Confirmation {
  id: string;
  preview: string;
  expiresAt: string;
  state: "pending" | "sending" | "done" | "failed" | "cancelled" | "closed";
  /** What the tool returned, or why it did not run. */
  text?: string;
}

export interface ToolPart {
  type: "tool";
  id: string;
  name: string;
  input: unknown;
  result?: string;
  isError?: boolean;
  confirmation?: Confirmation;
}

export type Part = { type: "text"; text: string } | ToolPart;

export interface Message {
  id: string;
  role: "user" | "assistant";
  parts: Part[];
  error?: string;
}

export interface ChatState {
  messages: Message[];
  running: boolean;
}

/** What goes with a question: under the API's 50 messages and 64 KB, and close to what the agent reads of a thread. */
const HISTORY_MESSAGES = 49;
const HISTORY_CHARS = 20_000;

/** The message as the agent reads it later: what was said, then how confirmed tools ended, as a channel's thread shows it. */
function textOf(message: Message): string {
  const said = message.parts.flatMap((part) => (part.type === "text" ? [part.text] : []));
  const ended = message.parts.flatMap((part) => {
    if (part.type !== "tool") return [];
    const { state, text = "" } = part.confirmation ?? {};
    if (state === "done") return [`Done: ${part.name}\n${text}`];
    if (state === "failed") return [`${part.name} failed: ${text}`];
    return state === "cancelled" ? [`Cancelled: ${part.name}`] : [];
  });
  return [...said, ...ended].join("\n\n").trim();
}

export function toHistory(messages: Message[]): ChatInput["messages"] {
  const out: ChatInput["messages"] = [];
  let room = HISTORY_CHARS;
  for (const message of messages.slice(0, -1).reverse()) {
    const text = textOf(message);
    if (!text) continue;
    if (out.length === HISTORY_MESSAGES || text.length > room) break;
    room -= text.length;
    out.unshift({ role: message.role, text });
  }
  const question = messages.at(-1);
  return question ? [...out, { role: "user", text: textOf(question) }] : out;
}

export function withEvent(parts: Part[], event: ChatEvent): Part[] {
  const change = (id: string, changes: Partial<ToolPart>) => parts.map((part) => (part.type === "tool" && part.id === id ? { ...part, ...changes } : part));
  switch (event.type) {
    case "text": {
      const last = parts.at(-1);
      return last?.type === "text" ? [...parts.slice(0, -1), { type: "text", text: last.text + event.text }] : [...parts, { type: "text", text: event.text }];
    }
    case "tool_call":
      return [...parts, { type: "tool", id: event.toolCallId, name: event.name, input: event.input }];
    case "tool_result":
      return change(event.toolCallId, { result: event.text, isError: event.isError });
    case "confirmation":
      return change(event.toolCallId, { confirmation: { id: event.id, preview: event.preview, expiresAt: event.expiresAt, state: "pending" } });
    default:
      return parts;
  }
}

/** One conversation. It lives outside the page, so an answer goes on while the person looks at another one. */
export class ChatSession {
  private state: ChatState = { messages: [], running: false };
  private readonly listeners = new Set<() => void>();
  private run: AbortController | undefined;

  constructor(private readonly api: Pick<Api, "chat" | "decide">) {}

  readonly get = (): ChatState => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  private set(changes: Partial<ChatState>): void {
    this.state = { ...this.state, ...changes };
    for (const listener of this.listeners) listener();
  }

  private change(id: string, update: (message: Message) => Message): void {
    this.set({ messages: this.state.messages.map((m) => (m.id === id ? update(m) : m)) });
  }

  async ask(text: string): Promise<void> {
    if (this.state.running || !text.trim()) return;
    this.set({ messages: [...this.state.messages, { id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text }] }] });
    await this.answer();
  }

  /** Asks the last question again, in place of its answer. */
  async retry(): Promise<void> {
    if (this.state.running) return;
    const last = this.state.messages.findLastIndex((m) => m.role === "user");
    if (last < 0) return;
    this.set({ messages: this.state.messages.slice(0, last + 1) });
    await this.answer();
  }

  stop(): void {
    this.run?.abort();
  }

  clear(): void {
    this.stop();
    this.run = undefined;
    this.set({ messages: [], running: false });
  }

  private async answer(): Promise<void> {
    const run = new AbortController();
    this.run = run;
    const messages = toHistory(this.state.messages);
    const id = crypto.randomUUID();
    this.set({ running: true, messages: [...this.state.messages, { id, role: "assistant", parts: [] }] });
    try {
      await this.api.chat({ messages }, run.signal, (event) => {
        if (event.type === "error") throw new ApiError(0, event.message);
        this.change(id, (m) => ({ ...m, parts: withEvent(m.parts, event) }));
      });
    } catch (error) {
      if (!run.signal.aborted) this.change(id, (m) => ({ ...m, error: error instanceof ApiError ? error.message : "The connection was lost before the answer ended." }));
    }
    if (this.run === run) this.set({ running: false });
  }

  async decide(confirmationId: string, action: "confirm" | "cancel"): Promise<void> {
    const change = (changes: Partial<Confirmation>) =>
      this.set({
        messages: this.state.messages.map((m) => ({
          ...m,
          parts: m.parts.map((part) =>
            part.type === "tool" && part.confirmation?.id === confirmationId ? { ...part, confirmation: { ...part.confirmation, ...changes } } : part,
          ),
        })),
      });
    change({ state: "sending", text: undefined });
    try {
      const { status, text } = await this.api.decide(confirmationId, action);
      change({ state: status, text });
    } catch (error) {
      // Answered or expired: the buttons are of no more use. Anything else can be tried again.
      const final = error instanceof ApiError && (error.status === 409 || error.status === 404);
      change({ state: final ? "closed" : "pending", text: error instanceof Error ? error.message : String(error) });
    }
  }
}
