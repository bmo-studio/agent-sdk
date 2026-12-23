import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { ScheduleView } from "./api.js";
import { SOURCES, STATUSES } from "./format.js";

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export interface Loaded<T> {
  data?: T;
  error?: string;
  reload: () => Promise<void>;
}

/** Loads on mount and when `key` changes; an answer that arrives after a newer request is dropped. */
export function useLoad<T>(load: () => Promise<T>, key: string): Loaded<T> {
  const [state, setState] = useState<{ data?: T; error?: string }>({});
  const latest = useRef(0);
  const reload = useCallback(async () => {
    const turn = ++latest.current;
    try {
      const data = await load();
      if (turn === latest.current) setState({ data });
    } catch (error) {
      if (turn === latest.current) setState((old) => ({ ...old, error: messageOf(error) }));
    }
  }, [key]);
  useEffect(() => {
    setState({});
    void reload();
    return () => void latest.current++;
  }, [reload]);
  return { ...state, reload };
}

export function Dialog(props: { title: string; onClose: () => void; children: ComponentChildren }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);
  return (
    <dialog ref={ref} aria-label={props.title} onClose={props.onClose}>
      <h2>{props.title}</h2>
      {props.children}
    </dialog>
  );
}

export function Confirm(props: { title: string; action: string; danger?: boolean; onConfirm: () => Promise<void>; onClose: () => void; children: ComponentChildren }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const confirm = async () => {
    setBusy(true);
    try {
      await props.onConfirm();
      props.onClose();
    } catch (e) {
      setError(messageOf(e));
      setBusy(false);
    }
  };
  return (
    <Dialog title={props.title} onClose={props.onClose}>
      <p>{props.children}</p>
      {error && <Problem>{error}</Problem>}
      <div class="buttons end">
        <button type="button" onClick={props.onClose}>
          Cancel
        </button>
        <button type="button" class={props.danger ? "danger" : "primary"} disabled={busy} onClick={() => void confirm()}>
          {props.action}
        </button>
      </div>
    </Dialog>
  );
}

export const Problem = (props: { children: ComponentChildren }) => (
  <p class="problem" role="alert">
    {props.children}
  </p>
);

export const Badges = ({ schedule }: { schedule: ScheduleView }) => (
  <span class="badges">
    <span class={`badge ${schedule.enabled ? "on" : "paused"}`}>{schedule.enabled ? "On" : "Paused"}</span>
    <span class="badge">{SOURCES[schedule.source]}</span>
  </span>
);

export const Status = ({ status }: { status: ScheduleView["lastStatus"] }) =>
  status ? <span class={`badge ${status}`}>{STATUSES[status]}</span> : <span class="muted">Not run yet</span>;
