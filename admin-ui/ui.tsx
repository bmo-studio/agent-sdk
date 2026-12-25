import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { ScheduleView, TriggerView } from "./api.js";
import { STATUSES } from "./format.js";
import { ICONS } from "./icons.js";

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

export const Icon = ({ name, size = 17 }: { name: keyof typeof ICONS; size?: number }) => (
  <svg class="icon" aria-hidden="true" width={size} height={size} viewBox="0 0 24 24">
    <path d={ICONS[name]} />
  </svg>
);

/** The design's fonts only cover Latin-1. Text with other letters (Vietnamese) takes the system font whole, as mixing two within a word looks broken. */
export const fontFor = (text: string) => (/[^\s\u0020-\u00ff\u2010-\u2026]/.test(text) ? "system" : undefined);

/** `crumb` is the breadcrumb, when it is not the title; `code` sets the title in the code font; `fill` keeps the page to the window's height; `section` is the menu group a page without a parent sits in. */
export function Page(props: { title: string; crumb?: string; code?: boolean; fill?: boolean; section?: string; parent?: { title: string; href: string }; hint?: ComponentChildren; actions?: ComponentChildren; children?: ComponentChildren }) {
  return (
    <main class={props.fill ? "fill" : undefined}>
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
