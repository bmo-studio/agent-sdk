import { useEffect, useState } from "preact/hooks";
import { unknownVariables } from "../src/runtime/prompt.js";
import { ApiError, type Api, type PromptVersionView } from "./api.js";
import { formatTime } from "./format.js";
import { Confirm, messageOf, Problem, useLoad } from "./ui.js";

/** An unsaved edit. The page's parent holds it, so it survives a look at the schedules. */
export interface PromptDraft {
  text: string;
  version: number;
}

interface Props {
  api: Api;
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

export function PromptPage({ api, draft, setDraft, notify }: Props) {
  const prompt = useLoad(api.prompt, "prompt");
  const history = useLoad(api.promptHistory, "history");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [resetting, setResetting] = useState(false);

  useEffect(() => {
    if (!draft) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    addEventListener("beforeunload", warn);
    return () => removeEventListener("beforeunload", warn);
  }, [Boolean(draft)]);

  const p = prompt.data;
  if (!p) return <main>{prompt.error ? <Problem>{prompt.error}</Problem> : <p class="muted">Loading the prompt…</p>}</main>;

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
      await api.savePrompt(text, draft?.version ?? p.version);
      await reload();
      setDraft(undefined);
      notify("Saved. The agent uses it from the next question.");
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        const latest = await api.prompt().catch(() => undefined);
        await reload();
        if (latest) setDraft({ text, version: latest.version });
        setError("Someone saved another version while you were editing. Your text is still here. Compare it with the version in use below, then save again to replace that one.");
      } else {
        setError((e instanceof ApiError && e.fields.text) || messageOf(e));
      }
    }
    setBusy(false);
  };

  return (
    <main>
      <div class="title">
        <div>
          <h1>Prompt</h1>
          <p class="hint">
            {p.isDefault ? "The default from the agent's code is in use." : `Version ${p.version} is in use, saved ${formatTime(p.updatedAt)} by ${p.updatedBy}.`}
          </p>
        </div>
        {p.editable && !p.isDefault && <button onClick={() => setResetting(true)}>Use the default</button>}
      </div>
      {prompt.error && <Problem>{prompt.error}</Problem>}
      {p.unknownVariables.length > 0 && (
        <Problem>The agent's code no longer provides {p.unknownVariables.map((name) => `{{${name}}}`).join(", ")}. Remove it from the text.</Problem>
      )}
      {p.editable ? (
        <form
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <label>
            What the agent is told before every question and scheduled run
            <textarea
              id="prompt"
              class="code"
              rows={24}
              value={text}
              aria-invalid={Boolean(error)}
              aria-describedby="prompt-hint"
              onInput={(e) => edit(e.currentTarget.value)}
            />
          </label>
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
        <>
          <p class="muted">This prompt is fixed in the agent's code. Change it there.</p>
          <p class="prompt">{p.text}</p>
        </>
      )}
      {p.variables.length > 0 && (
        <>
          <h2>Variables</h2>
          <p class="muted">Write these in the text. The agent's code fills them in, so they stay up to date.</p>
          {p.variables.map((v) => (
            <details key={v.name} class="variable">
              <summary>
                <span class="code">{`{{${v.name}}}`}</span>
                {!used.has(v.name) && <span class="muted"> Not in the text</span>}
              </summary>
              <p class="prompt">{v.value || "(empty)"}</p>
            </details>
          ))}
        </>
      )}
      {p.editable && (
        <>
          <h2>Versions</h2>
          {history.error && <Problem>{history.error}</Problem>}
          {history.data?.length === 0 && <p class="muted">The prompt has not been changed yet.</p>}
          {Boolean(history.data?.length) && (
            <History
              versions={history.data!}
              current={p.version}
              defaultText={p.defaultText}
              onRestore={(old) => {
                edit(old);
                document.getElementById("prompt")?.focus();
              }}
            />
          )}
        </>
      )}
      {resetting && (
        <Confirm
          title="Use the default prompt"
          action="Use the default"
          onClose={() => setResetting(false)}
          onConfirm={async () => {
            await api.savePrompt(null, p.version);
            setDraft(undefined);
            await reload();
            notify("The default is in use from the next question.");
          }}
        >
          The agent goes back to the prompt in its code, and follows later changes to it. Your version stays in the list below{draft ? ", but your unsaved changes are lost" : ""}.
        </Confirm>
      )}
    </main>
  );
}
