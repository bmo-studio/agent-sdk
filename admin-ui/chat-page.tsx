import { useEffect, useRef, useState } from "preact/hooks";
import type { ChatSession } from "./chat-session.js";
import { Page, Problem } from "./ui.js";

export function ChatPage({ session, agent }: { session: ChatSession; agent: string }) {
  const element = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const [empty, setEmpty] = useState(session.get().messages.length === 0);
  useEffect(() => session.subscribe(() => setEmpty(session.get().messages.length === 0)), [session]);
  useEffect(() => {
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
  }, [session, agent]);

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
