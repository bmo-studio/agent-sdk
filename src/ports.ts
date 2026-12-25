import type { Job } from "./runtime/jobs.js";

/**
 * The nine ports a host implements. Everything outside `src/hosts/` talks to the
 * world only through these and through web-standard APIs.
 */

/** The outbound chat socket and the timers that drive it (one per gateway). */
export interface ChatConnection {
  /** Opens the socket. Incoming frames and the close go back through the gateway's handlers. */
  open(url: string): Promise<void>;
  send(data: string): void;
  close(code: number, reason?: string): void;
  /** One pending wake-up at a time; the host calls the gateway's `onAlarm` when it fires. */
  setAlarm(atMs: number): Promise<void>;
  now(): number;
  /** Durable state that survives restarts (session id and sequence for resume). */
  storage: KeyValue;
}

export interface KeyValue {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface JobQueue {
  enqueue(job: Job): Promise<void>;
}

export type SqlValue = string | number | null;

export interface SqlRunResult {
  changes: number;
}

/** The agent's own SQLite database. */
export interface SqlStore {
  run(sql: string, params?: SqlValue[]): Promise<SqlRunResult>;
  all<T = Record<string, unknown>>(sql: string, params?: SqlValue[]): Promise<T[]>;
  exec(sql: string): Promise<void>;
}

/** The clock behind schedules, expiries, rate limits and audit retention. The host ticks the runtime. */
export interface Scheduler {
  now(): number;
}

export interface PgField {
  name: string;
}

export interface PgQueryResult {
  rows: Record<string, unknown>[];
  fields?: PgField[];
  rowCount?: number | null;
}

/**
 * A connected Postgres client, already checked out for one use. `query` must use the extended
 * protocol, which runs exactly one statement per call.
 */
export interface PgClient {
  query(text: string, values?: unknown[]): Promise<PgQueryResult>;
  release(): Promise<void>;
}

/** Named read-only Postgres connections. */
export interface SqlSource {
  connect(name: string): Promise<PgClient>;
  names(): string[];
}

/** Fetch to named private services, such as an MCP container. */
export interface Services {
  fetch(service: string, request: Request): Promise<Response>;
  names(): string[];
}

/**
 * Fetch to public HTTPS hosts, for the MCP servers that admins add. It reaches only `host`, which the caller has
 * checked against the hosts approved in code, and never follows a redirect. Build one with `httpsOutbound`.
 */
export interface Outbound {
  fetch(host: string, request: Request): Promise<Response>;
}

/** Secrets for tools. They never enter the model's context. */
export interface Secrets {
  get(name: string): string | undefined;
  require(name: string): string;
}

export type TraceAttributes = Record<string, string | number | boolean | undefined>;

export interface Tracer {
  span<T>(name: string, attributes: TraceAttributes, fn: () => Promise<T>): Promise<T>;
  event(name: string, attributes?: TraceAttributes): void;
}

export const noopTracer: Tracer = {
  span: (_name, _attributes, fn) => fn(),
  event: () => {},
};

export function secretsFrom(values: Record<string, string | undefined>): Secrets {
  return {
    get: (name) => values[name],
    require: (name) => {
      const value = values[name];
      if (!value) throw new Error(`missing secret ${name}`);
      return value;
    },
  };
}

/** An `Outbound` over a host's own fetch, with the checks every host must make. */
export function httpsOutbound(send: (request: Request) => Promise<Response>): Outbound {
  return {
    async fetch(host, request) {
      const url = new URL(request.url);
      if (url.protocol !== "https:" || url.host !== host || url.username || url.password) throw new Error(`refused a request that is not to https://${host}`);
      const response = await send(new Request(request, { redirect: "manual" }));
      // Browsers hide a redirect's status; Workers and Node show it. The Workers types leave "opaqueredirect" out.
      if ((response.type as string) === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
        await response.body?.cancel();
        throw new Error(`${host} answered with a redirect, which is not followed`);
      }
      return response;
    },
  };
}
