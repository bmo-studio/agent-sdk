import { useState } from "preact/hooks";
import { ApiError, type Api, type NoteView } from "./api.js";
import { formatDay } from "./format.js";
import { Confirm, Dialog, fontFor, Icon, messageOf, Panel, Problem, useLoad } from "./ui.js";

const size = (text: string) => [...text].length;

function NoteForm(props: { api: Api; note?: NoteView | undefined; max: number; onSaved: () => void; onStale: () => void; onClose: () => void }) {
  const { api, note, max } = props;
  const [text, setText] = useState(note?.text ?? "");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const submit = async (event: Event) => {
    event.preventDefault();
    setBusy(true);
    try {
      await (note ? api.editNote(note.id, text, note.version) : api.addNote(text));
      props.onSaved();
    } catch (e) {
      setError((e instanceof ApiError && e.fields.text) || messageOf(e));
      if (e instanceof ApiError && e.status === 409) props.onStale();
      setBusy(false);
    }
  };
  return (
    <Dialog title={note ? "Edit note" : "Add note"} onClose={props.onClose}>
      <form noValidate onSubmit={(event) => void submit(event)}>
        <label>
          Note
          <textarea
            id="note"
            class={fontFor(text)}
            rows={5}
            value={text}
            aria-invalid={Boolean(error)}
            aria-describedby="note-hint"
            onInput={(e) => {
              setText(e.currentTarget.value);
              setError(undefined);
            }}
          />
          <span id="note-hint" class="hint">
            {size(text)} of {max} characters. No email addresses or phone numbers.
          </span>
        </label>
        {note?.source === "agent" && !note.editedAt && <p class="hint">Once you edit it, the agent can no longer replace this note.</p>}
        {error && <Problem>{error}</Problem>}
        <div class="buttons end">
          <button type="button" onClick={props.onClose}>
            Cancel
          </button>
          <button class="primary" disabled={busy || !text.trim() || size(text.trim()) > max || text.trim() === note?.text}>
            {note ? "Save changes" : "Add note"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function Source({ note }: { note: NoteView }) {
  const edited = note.editedAt && `, edited in admin ${formatDay(note.editedAt)}`;
  if (note.source === "admin") {
    return (
      <span class="hint">
        Added in admin, {formatDay(note.savedAt)}
        {edited}
      </span>
    );
  }
  return (
    <details class="source">
      <summary>
        Saved by the agent from a Discord thread, {formatDay(note.savedAt)}
        {edited}
        <Icon name="chevron" size={12} />
      </summary>
      <div class="excerpt">
        {note.excerpt.map((line, i) => (
          <p key={i} class={fontFor(line.author + line.text)}>
            <strong>{line.author}</strong> <span class="muted">{line.text}</span>
          </p>
        ))}
        {note.link?.startsWith("https://") && (
          <a href={note.link} target="_blank" rel="noreferrer">
            Open the thread in Discord
          </a>
        )}
      </div>
    </details>
  );
}

/** The agent's one memory: what it saved from Discord, and what people added. */
export function MemoryPanel({ api, notify }: { api: Api; notify: (text: string) => void }) {
  const memory = useLoad(api.memory, "memory");
  const [open, setOpen] = useState<{ form?: true; note?: NoteView }>();
  const m = memory.data;
  const close = () => setOpen(undefined);
  return (
    <Panel
      title="Memory"
      count={m?.notes.length}
      hint={
        <>
          One memory for the whole agent. The agent decides what to save from Discord; you can edit or delete any note.
          {m && ` ${m.used.toLocaleString()} of ${m.maxTotal.toLocaleString()} characters used.`}
        </>
      }
      actions={m && <button onClick={() => setOpen({ form: true })}>Add note</button>}
    >
      {memory.error && <Problem>{memory.error}</Problem>}
      {!m && !memory.error && <p class="empty">Loading notes…</p>}
      {m?.notes.length === 0 && <p class="empty">No notes yet.</p>}
      {Boolean(m?.notes.length) && (
        <ul class="notes">
          {m!.notes.map((note) => (
            <li key={note.id}>
              <div>
                <p class={fontFor(note.text)}>{note.text}</p>
                <Source note={note} />
              </div>
              <div class="buttons">
                <button aria-label={`Edit: ${note.text}`} onClick={() => setOpen({ form: true, note })}>
                  Edit
                </button>
                <button class="danger" aria-label={`Delete: ${note.text}`} onClick={() => setOpen({ note })}>
                  Delete
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {open?.form && (
        <NoteForm
          api={api}
          note={open.note}
          max={m!.maxNote}
          onClose={close}
          onStale={() => void memory.reload()}
          onSaved={() => {
            close();
            notify("Saved. The agent uses it from the next run.");
            void memory.reload();
          }}
        />
      )}
      {open?.note && !open.form && (
        <Confirm
          title="Delete note"
          action="Delete"
          danger
          onClose={close}
          onConfirm={async () => {
            await api.deleteNote(open.note!.id);
            notify("Deleted.");
            void memory.reload();
          }}
        >
          <span class={fontFor(open.note.text)}>{open.note.text}</span>
          <br />
          <br />
          {open.note.source === "agent" ? "The note is deleted with the conversation it came from." : "The note is deleted."} This cannot be undone.
        </Confirm>
      )}
    </Panel>
  );
}
