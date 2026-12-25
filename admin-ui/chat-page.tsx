import { useEffect, useRef, useState } from "preact/hooks";
import type { ChatSession } from "./chat-session.js";
import { Page, Panel, Problem } from "./ui.js";

export function ChatPage({ session, agent, on }: { session: ChatSession; agent: string; on: boolean }) {
  const element = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const [empty, setEmpty] = useState(session.get().messages.length === 0);
  useEffect(() => session.subscribe(() => setEmpty(session.get().messages.length === 0)), [session]);
  useEffect(() => {
    if (!on) return;
    let unmount: (() => void) | undefined;
    let left = false;
    import("./chat.js").then(
      ({ mount }) => {
        if (left) return;
        unmount = mount(element.current!, session, agent);
        setState("ready");
      },
      () => setState("failed"),
    );
    return () => {
      left = true;
      unmount?.();
    };
  }, [session, agent, on]);

  if (!on)
    return (
      <Page title="Chat">
        <Panel title="The chat is off">
          <div class="panel-body">
            <p class="words">
              Turn it on where the agent's Worker is created: <span class="code">{"createWorker(agent, { api: { chat: true } })"}</span>. Everyone with the admin token can then ask the agent
              anything its tools can read, and confirm what they can write.
            </p>
          </div>
        </Panel>
      </Page>
    );
  return (
    <Page
      title="Chat"
      fill
      actions={
        <button
          disabled={empty}
          onClick={() => {
            session.clear();
            element.current?.querySelector("textarea")?.focus();
          }}
        >
          New chat
        </button>
      }
    >
      {state === "loading" && <p class="muted">Loading the chat…</p>}
      {state === "failed" && <Problem>The chat could not be loaded. Reload the page to try again.</Problem>}
      <div class="chat" ref={element} />
    </Page>
  );
}
