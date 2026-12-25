import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { ScheduleView, TriggerView } from "./api.js";
import { STATUSES } from "./format.js";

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
      <p class="ask">{props.children}</p>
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

const ICONS = {
  alert: "M2 12h5l3-7 4 14 3-7h5",
  brand: "m3 10 9-5 9 5-9 5zM3 14l9 5 9-5M3 17l9 5 9-5",
  check: "m5 12 4 4L19 6",
  chevron: "m9 6 6 6-6 6",
  layers: "m3 8 9-5 9 5-9 5zm0 4 9 5 9-5m-18 4 9 5 9-5",
  model: "M7 7h10v10H7zM10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4",
  menu: "M4 6h16M4 12h16M4 18h16",
  plus: "M12 5v14M5 12h14",
  prompt: "M4 5h16M4 10h16M4 15h10M4 20h6",
  runtime: "M4 4h16v7H4zM4 13h16v7H4zM8 7.5h.01M8 16.5h.01",
  schedule: "M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM16 3v4M8 3v4M3 10h18M9 15l2 2 4-4",
  search: "M10.5 5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM15 15l5 5",
  trigger: "M13 3 5 13h6l-1 8 8-10h-6z",
  signOut: "M14 4h5a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-5M10 8l-4 4 4 4M6 12h10",
};

export const Icon = ({ name, size = 17 }: { name: keyof typeof ICONS; size?: number }) => (
  <svg class="icon" aria-hidden="true" width={size} height={size} viewBox="0 0 24 24">
    <path d={ICONS[name]} />
  </svg>
);

/** The design's fonts only cover Latin-1. Text with other letters (Vietnamese) takes the system font whole, as mixing two within a word looks broken. */
export const fontFor = (text: string) => (/[^\s\u0020-\u00ff\u2010-\u2026]/.test(text) ? "system" : undefined);

/** `crumb` is the breadcrumb, when it is not the title; `code` sets the title in the code font; `section` is the menu group a page without a parent sits in. */
export function Page(props: { title: string; crumb?: string; code?: boolean; section?: string; parent?: { title: string; href: string }; hint?: ComponentChildren; actions?: ComponentChildren; children?: ComponentChildren }) {
  return (
    <main>
      <nav class="crumbs" aria-label="Breadcrumb">
        {props.parent ? <a href={props.parent.href}>{props.parent.title}</a> : <span>{props.section ?? "Workspace"}</span>}
        <Icon name="chevron" size={13} />
        <span class={fontFor(props.crumb ?? props.title)} aria-current="page">
          {props.crumb ?? props.title}
        </span>
      </nav>
      <div class="title">
        <div>
          <h1 class={props.code ? "code" : fontFor(props.title)}>{props.title}</h1>
          {props.hint && <div class="lead">{props.hint}</div>}
        </div>
        {props.actions && <div class="buttons">{props.actions}</div>}
      </div>
      {props.children}
    </main>
  );
}

export const Panel = (props: { title: string; count?: number | undefined; hint?: ComponentChildren; actions?: ComponentChildren; children?: ComponentChildren }) => (
  <section class="panel">
    <div class="panel-head">
      <div>
        <h2>
          {props.title}
          {props.count !== undefined && <span class="count">{props.count}</span>}
        </h2>
        {props.hint && <p class="hint">{props.hint}</p>}
      </div>
      {props.actions && <div class="buttons">{props.actions}</div>}
    </div>
    {props.children}
  </section>
);

interface Property {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
}

/** A tool's inputs, as its JSON schema describes them. */
export function Inputs({ schema }: { schema: Record<string, unknown> }) {
  const properties = Object.entries((schema.properties ?? {}) as Record<string, Property>);
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  if (!properties.length) return <p class="empty">None.</p>;
  return (
    <dl class="inputs">
      {properties.map(([name, { type, description, enum: options }]) => (
        <div key={name}>
          <dt class="code">
            {name}{" "}
            <span class="muted">
              {options ? "choice" : type ? [type].flat().join(" or ") : "any"}
              {required.has(name) && ", required"}
            </span>
          </dt>
          {description && <dd class={`muted ${fontFor(description) ?? ""}`}>{description}</dd>}
          {options && <dd class="muted code">{options.map(String).join(", ")}</dd>}
        </div>
      ))}
    </dl>
  );
}

export const Enabled = ({ enabled }: { enabled: boolean }) => <span class={`badge ${enabled ? "on" : ""}`}>{enabled ? "On" : "Paused"}</span>;

export const Status = ({ status }: { status: ScheduleView["lastStatus"] | TriggerView["lastStatus"] }) =>
  status ? <span class={`badge ${status}`}>{STATUSES[status]}</span> : <span class="muted">Not run yet</span>;

export const Fact = (props: { label: string; children: ComponentChildren }) => (
  <div>
    <dt>{props.label}</dt>
    <dd>{props.children}</dd>
  </div>
);
