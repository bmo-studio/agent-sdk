/** @jsxImportSource react */
// The one part of this UI on React: assistant-ui does not run on Preact. It is loaded when the chat is first opened.
import {
  ActionBarPrimitive,
  AssistantRuntimeProvider,
  AuiIf,
  ComposerPrimitive,
  ErrorPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  useExternalStoreRuntime,
  type AppendMessage,
  type ThreadMessageLike,
  type ToolCallMessagePartProps,
} from "@assistant-ui/react";
import { MarkdownTextPrimitive } from "@assistant-ui/react-markdown";
import { createContext, useContext, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import remarkGfm from "remark-gfm";
import type { ChatSession, Confirmation, Message } from "./chat-session.js";
import { ICONS } from "./icons.js";

const Session = createContext<ChatSession>(undefined!);

const Icon = ({ name, size = 17 }: { name: keyof typeof ICONS; size?: number }) => (
  <svg className="icon" aria-hidden="true" width={size} height={size} viewBox="0 0 24 24">
    <path d={ICONS[name]} />
  </svg>
);

const Markdown = () => (
  <MarkdownTextPrimitive
    className="markdown"
    remarkPlugins={[remarkGfm]}
    components={{
      a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer" />,
      // The page's policy blocks remote images, as loading one can send data to its host. Show where it points instead.
      img: ({ src, alt }) => (
        <a href={typeof src === "string" ? src : undefined} target="_blank" rel="noreferrer">
          {alt || "Image"}
        </a>
      ),
      table: ({ node: _node, ...props }) => (
        <div className="table" tabIndex={0}>
          <table {...props} />
        </div>
      ),
    }}
  />
);

const OUTCOMES: Record<Confirmation["state"], [label: string, tone: string]> = {
  pending: ["To confirm", "refused"],
  sending: ["Sending…", "running"],
  done: ["Done", "on"],
  failed: ["Failed", "failed"],
  cancelled: ["Cancelled", ""],
  closed: ["Not available", ""],
};

function ConfirmCard({ name, confirmation: c }: { name: string; confirmation: Confirmation }) {
  const session = useContext(Session);
  const [label, tone] = OUTCOMES[c.state];
  const open = c.state === "pending" || c.state === "sending";
  return (
    <section className="tool ask-first" aria-label={`Confirm ${name}`}>
      <div className="tool-head">
        <Icon name="tool" size={15} />
        <span className="code">{name}</span>
        <span className={`badge ${tone}`} role="status">
          {label}
        </span>
      </div>
      <div className="tool-body">
        <p className="preview">{c.preview}</p>
        {c.text && (c.state === "done" || c.state === "failed" ? <pre className="prompt">{c.text}</pre> : <p className="problem">{c.text}</p>)}
        {open && (
          <div className="buttons">
            <button type="button" className="primary" disabled={c.state === "sending"} onClick={() => void session.decide(c.id, "confirm")}>
              Confirm
            </button>
            <button type="button" disabled={c.state === "sending"} onClick={() => void session.decide(c.id, "cancel")}>
              Cancel
            </button>
            <span className="hint">Until {new Date(c.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
          </div>
        )}
      </div>
    </section>
  );
}

function ToolCall({ toolName, argsText, result, isError, artifact, status }: ToolCallMessagePartProps) {
  if (artifact) return <ConfirmCard name={toolName} confirmation={artifact as Confirmation} />;
  const [label, tone] = isError ? ["Failed", "failed"] : result !== undefined ? ["Done", "on"] : status.type === "running" ? ["Running…", "running"] : ["Stopped", ""];
  return (
    <details className="tool">
      <summary className="tool-head">
        <Icon name="tool" size={15} />
        <span className="code">{toolName}</span>
        <span className={`badge ${tone}`}>{label}</span>
        <Icon name="chevron" size={15} />
      </summary>
      <div className="tool-body">
        <h3>Input</h3>
        <pre className="prompt" tabIndex={0}>
          {argsText}
        </pre>
        {result !== undefined && (
          <>
            <h3>Result</h3>
            <pre className="prompt" tabIndex={0}>
              {String(result)}
            </pre>
          </>
        )}
      </div>
    </details>
  );
}

const UserMessage = () => (
  <MessagePrimitive.Root className="message from-user">
    <MessagePrimitive.Parts />
  </MessagePrimitive.Root>
);

const AssistantMessage = () => (
  <MessagePrimitive.Root className="message from-agent">
    <MessagePrimitive.Parts components={{ Text: Markdown, tools: { Fallback: ToolCall }, Empty: () => null }} />
    <AuiIf condition={(s) => s.message.status?.type === "running" && s.message.parts.at(-1)?.type !== "text"}>
      <p className="muted working" role="status">
        Working…
      </p>
    </AuiIf>
    <MessagePrimitive.Error>
      <ErrorPrimitive.Root className="problem">
        <ErrorPrimitive.Message />
      </ErrorPrimitive.Root>
    </MessagePrimitive.Error>
    <ActionBarPrimitive.Root className="actions" hideWhenRunning autohide="never">
      <ActionBarPrimitive.Copy className="ghost" copiedDuration={2000}>
        <AuiIf condition={(s) => s.message.isCopied}>
          <Icon name="check" size={15} />
          Copied
        </AuiIf>
        <AuiIf condition={(s) => !s.message.isCopied}>
          <Icon name="copy" size={15} />
          Copy
        </AuiIf>
      </ActionBarPrimitive.Copy>
      <AuiIf condition={(s) => s.message.isLast}>
        <ActionBarPrimitive.Reload className="ghost">
          <Icon name="retry" size={15} />
          Ask again
        </ActionBarPrimitive.Reload>
      </AuiIf>
    </ActionBarPrimitive.Root>
  </MessagePrimitive.Root>
);

function convert(message: Message, running: boolean): ThreadMessageLike {
  const content = message.parts.map((part) =>
    part.type === "text"
      ? part
      : {
          type: "tool-call" as const,
          toolCallId: part.id,
          toolName: part.name,
          argsText: JSON.stringify(part.input ?? {}, null, 2),
          ...(part.result === undefined ? {} : { result: part.result }),
          ...(part.isError === undefined ? {} : { isError: part.isError }),
          ...(part.confirmation ? { artifact: part.confirmation } : {}),
        },
  );
  if (message.role === "user") return { id: message.id, role: "user", content };
  return {
    id: message.id,
    role: "assistant",
    content,
    status: running ? { type: "running" } : message.error ? { type: "incomplete", reason: "error", error: message.error } : { type: "complete", reason: "stop" },
  };
}

const textOf = (message: AppendMessage) => message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");

function Chat({ session, agent }: { session: ChatSession; agent: string }) {
  const { messages, running } = useSyncExternalStore(session.subscribe, session.get);
  const last = messages.at(-1);
  const runtime = useExternalStoreRuntime<Message>({
    messages,
    isRunning: running,
    convertMessage: (message) => convert(message, running && message === last),
    onNew: (message) => session.ask(textOf(message)),
    onReload: () => session.retry(),
    onCancel: async () => session.stop(),
  });
  return (
    <Session.Provider value={session}>
      <AssistantRuntimeProvider runtime={runtime}>
        <ThreadPrimitive.Root className="thread">
          <ThreadPrimitive.Viewport className="viewport">
            <AuiIf condition={(s) => s.thread.isEmpty}>
              <div className="welcome">
                <h2>Ask {agent} a question</h2>
                <p>It answers with its own prompt, model, limits and all its tools. Trigger instructions do not apply, and nothing is posted in a channel.</p>
              </div>
            </AuiIf>
            <ThreadPrimitive.Messages components={{ UserMessage, AssistantMessage }} />
          </ThreadPrimitive.Viewport>
          <div className="dock">
            <ThreadPrimitive.ScrollToBottom className="to-end" aria-label="Scroll to the latest message">
              <Icon name="down" />
            </ThreadPrimitive.ScrollToBottom>
            <ComposerPrimitive.Root className="composer">
              <ComposerPrimitive.Input rows={1} maxRows={8} maxLength={8000} autoFocus placeholder={`Message ${agent}`} aria-label={`Message ${agent}`} />
              <AuiIf condition={(s) => !s.thread.isRunning}>
                <ComposerPrimitive.Send className="primary" aria-label="Send">
                  <Icon name="send" />
                </ComposerPrimitive.Send>
              </AuiIf>
              <AuiIf condition={(s) => s.thread.isRunning}>
                <ComposerPrimitive.Cancel aria-label="Stop">
                  <Icon name="stop" />
                </ComposerPrimitive.Cancel>
              </AuiIf>
            </ComposerPrimitive.Root>
          </div>
        </ThreadPrimitive.Root>
      </AssistantRuntimeProvider>
    </Session.Provider>
  );
}

/** Shows the chat in `element`; the returned function takes it away again. */
export function mount(element: HTMLElement, session: ChatSession, agent: string): () => void {
  const root = createRoot(element);
  root.render(<Chat session={session} agent={agent} />);
  return () => root.unmount();
}
