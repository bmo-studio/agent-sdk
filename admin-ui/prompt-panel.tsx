import { useEffect, useState } from "preact/hooks";
import { unknownVariables } from "../src/runtime/prompt.js";
import { ApiError, type Api, type PromptVersionView } from "./api.js";
import { formatTime } from "./format.js";
import { Confirm, Dialog, messageOf, Panel, Problem, useLoad } from "./ui.js";

/** An unsaved edit. The app holds it, so it survives a look at other pages. */
export interface PromptDraft {
  text: string;
  version: number;
}

interface Props {
  prompt: ReturnType<Api["prompt"]>;
  title: string;
  /** Says when the agent reads this text. */
  hint: string;
  /** When a change takes effect, such as "from the next message". */
  applies: string;
  draft: PromptDraft | undefined;
  setDraft: (draft: PromptDraft | undefined) => void;
  notify: (text: string) => void;
}

const History = (props: { versions: PromptVersionView[]; current: number; defaultText: string; onRestore: (text: string) => void }) => (
  <table>
    <thead>
      <tr>
        <th>Version</th>
        <th>Saved</th>
        <th>Text</th>
        <th />
      </tr>
    </thead>
    <tbody>
      {props.versions.map((v) => (
        <tr key={v.version}>
          <td>
            {v.version}
            {v.version === props.current && (
              <span class="badges">
                <span class="badge on">In use</span>
              </span>
            )}
          </td>
          <td data-label="Saved">
            {formatTime(v.createdAt)}
            <span class="hint">by {v.createdBy}</span>
          </td>
          <td data-label="Text">
            {v.text === null ? (
              "Back to the default"
            ) : (
              <details>
                <summary>{v.text.slice(0, 80)}…</summary>
                <p class="prompt">{v.text}</p>
              </details>
            )}
          </td>
          <td>{v.version !== props.current && <button onClick={() => props.onRestore(v.text ?? props.defaultText)}>Load into editor</button>}</td>
        </tr>
      ))}
    </tbody>
  </table>
);

/** Edits a prompt with its variables and saved versions: the agent's own, or a trigger's. */
export function PromptPanel({ prompt: api, title, hint, applies, draft, setDraft, notify }: Props) {
  const prompt = useLoad(api.get, "prompt");
  const history = useLoad(api.history, "history");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<"versions" | "default">();

  useEffect(() => {
    if (!draft) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    addEventListener("beforeunload", warn);
    return () => removeEventListener("beforeunload", warn);
  }, [Boolean(draft)]);

  const p = prompt.data;
  if (!p) return <Panel title={title}>{prompt.error ? <Problem>{prompt.error}</Problem> : <p class="empty">Loading…</p>}</Panel>;

  const text = draft?.text ?? p.text;
  const edit = (next: string) => {
    setError(undefined);
    setDraft(next === p.text ? undefined : { text: next, version: draft?.version ?? p.version });
  };
  const used = new Set(unknownVariables(text, {}));
  const reload = () => Promise.all([prompt.reload(), history.reload()]);
  const save = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await api.save(text, draft?.version ?? p.version);
      await reload();
      setDraft(undefined);
      notify(`Saved. The agent uses it ${applies}.`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        const latest = await api.get().catch(() => undefined);
        await reload();
        if (latest) setDraft({ text, version: latest.version });
        setError("Someone saved another version while you were editing. Your text is still here. Compare it with the version in use under Versions, then save again to replace that one.");
      } else {
        setError((e instanceof ApiError && e.fields.text) || messageOf(e));
      }
    }
    setBusy(false);
  };

  return (
    <Panel
      title={title}
      hint={
        <>
          {hint}{" "}
          {!p.editable
            ? "It is fixed in the agent's code. Change it there."
            : p.isDefault
              ? "The default from the agent's code is in use."
              : `Version ${p.version} is in use, saved ${formatTime(p.updatedAt)} by ${p.updatedBy}.`}
        </>
      }
      actions={
        p.editable && (
          <>
            {!p.isDefault && <button onClick={() => setOpen("default")}>Use the default</button>}
            <button onClick={() => setOpen("versions")}>Versions</button>
          </>
        )
      }
    >
      <div class="panel-body">
        {prompt.error && <Problem>{prompt.error}</Problem>}
        {p.unknownVariables.length > 0 && (
          <Problem>The agent's code no longer provides {p.unknownVariables.map((name) => `{{${name}}}`).join(", ")}. Remove it from the text.</Problem>
        )}
        {p.editable ? (
          <form
            class="editor"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <textarea
              id="prompt"
              class="code"
              aria-label={title}
              rows={18}
              value={text}
              aria-invalid={Boolean(error)}
              aria-describedby="prompt-hint"
              onInput={(e) => edit(e.currentTarget.value)}
            />
            <span id="prompt-hint" class="hint">
              {text.length.toLocaleString()} of {p.maxLength.toLocaleString()} characters. The agent's safety rules, access list and tools are set in its code and stay as they are.
            </span>
            {error && <Problem>{error}</Problem>}
            <div class="buttons">
              <button class="primary" disabled={busy || !draft || !text.trim() || text.length > p.maxLength}>
                Save
              </button>
              {draft && (
                <button
                  type="button"
                  onClick={() => {
                    setDraft(undefined);
                    setError(undefined);
                  }}
                >
                  Discard changes
                </button>
              )}
            </div>
          </form>
        ) : (
          <p class="prompt">{p.text}</p>
        )}
        {p.variables.length > 0 && (
          <div class="variables">
            <p class="hint">Variables: write these in the text. The agent's code fills them in, so they stay up to date.</p>
            {p.variables.map((v) => (
              <details key={v.name} class="variable">
                <summary>
                  <span class="code">{`{{${v.name}}}`}</span>
                  {!used.has(v.name) && <span class="muted"> Not in the text</span>}
                </summary>
                <p class="prompt">{v.value || "(empty)"}</p>
              </details>
            ))}
          </div>
        )}
      </div>
      {open === "versions" && (
        <Dialog title={`${title}: versions`} onClose={() => setOpen(undefined)}>
          {history.error && <Problem>{history.error}</Problem>}
          {history.data?.length === 0 && <p class="muted">It has not been changed yet.</p>}
          {Boolean(history.data?.length) && (
            <History
              versions={history.data!}
              current={p.version}
              defaultText={p.defaultText}
              onRestore={(old) => {
                edit(old);
                setOpen(undefined);
                document.getElementById("prompt")?.focus();
              }}
            />
          )}
          <div class="buttons end">
            <button type="button" onClick={() => setOpen(undefined)}>
              Close
            </button>
          </div>
        </Dialog>
      )}
      {open === "default" && (
        <Confirm
          title="Use the default"
          action="Use the default"
          onClose={() => setOpen(undefined)}
          onConfirm={async () => {
            await api.save(null, p.version);
            setDraft(undefined);
            await reload();
            notify(`The default is in use ${applies}.`);
          }}
        >
          The agent goes back to the text in its code, and follows later changes to it. Your version stays under Versions{draft ? ", but your unsaved changes are lost" : ""}.
        </Confirm>
      )}
    </Panel>
  );
}
