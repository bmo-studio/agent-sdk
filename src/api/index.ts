import type { ChatAnswer } from "../runtime/chat-service.js";
import type { EvalService } from "../evals/service.js";
import type { PromptService } from "../runtime/prompt-service.js";
import type { Runtime } from "../runtime/runtime.js";
import { ScheduleError, type ScheduleErrorCode } from "../runtime/schedule-service.js";

export type {
  AgentInfo,
  CodeScheduleUpdate,
  ScheduleInput,
  ScheduleRunView,
  ScheduleUpdate,
  ScheduleView,
} from "../runtime/schedule-service.js";
export type { ToolInput, ToolkitError, ToolsView, ToolVersionView, ToolView, UnusedToolSettings } from "../runtime/tool-service.js";
export type { McpChange, McpInput, McpPreview, McpServerView, McpToolState, McpToolView, McpView } from "../runtime/mcp-service.js";
export type { ModelInput, ModelOptionsView, ModelVersionView, ModelView, ProviderKeyInput, ProviderView } from "../runtime/model-service.js";
export type { ChatDecisionView, ChatEvent, ChatInput } from "../runtime/chat-service.js";
export type { EvalCaseInfo, EvalModelOption, EvalSnapshot, EvalStartInput } from "../evals/runner.js";
export type { EvalCaseView, EvalOptionsView, EvalRunDetail, EvalRunView, EvalService, EvalTryView } from "../evals/service.js";
export type { EvalCaseTries, EvalCheckResult, EvalRunStatus, EvalToolCall, EvalTryCounts, EvalTryStatus } from "../store-sql/index.js";
export type { MemoryView, NoteInput, NoteUpdate, NoteView } from "../runtime/memory.js";
export type { PromptInput, PromptVersionView, PromptView } from "../runtime/prompt-service.js";
export type { ConnectionState, HostComponent, HostRole, RuntimeView } from "../runtime/host.js";
export type { TriggerRunView, TriggerView } from "../runtime/trigger-service.js";

export interface AdminApiOptions {
  /** The bearer token callers must send; the API answers nothing without one of at least 32 characters. */
  token: string | undefined;
  /** Path prefix. Default "/api/v1". */
  basePath?: string;
  /** Browser origins allowed to call the API (CORS). Default none. */
  corsOrigins?: string[];
  /** Serves `/evals`; without it those routes answer 404. */
  evals?: EvalService;
  log?: (line: string) => void;
}

/** Handles a request under `basePath`, or returns undefined for any other path. */
export type AdminApi = (request: Request) => Promise<Response | undefined>;

export const MIN_TOKEN_LENGTH = 32;
const MAX_BODY_BYTES = 64 * 1024;
const ACTOR_HEADER = "x-agent-actor";
const ACTOR = /^[\p{L}\p{N} ._@-]{1,64}$/u;

const STATUS: Record<ScheduleErrorCode | "unauthorized" | "method_not_allowed" | "bad_request" | "not_configured", number> = {
  invalid: 422,
  not_found: 404,
  conflict: 409,
  off: 409,
  check_failed: 422,
  limit: 429,
  unauthorized: 401,
  method_not_allowed: 405,
  bad_request: 400,
  not_configured: 404,
};

class HttpError extends Error {
  constructor(
    readonly code: keyof typeof STATUS,
    message: string,
  ) {
    super(message);
  }
}

async function digest(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

/** Compares in time that does not depend on where the strings differ. */
async function sameSecret(given: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([digest(given), digest(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

const KEEP_ALIVE_MS = 15_000;

/** The answer's events as Server-Sent Events. When the reader goes away, the answer stops. */
function eventStream(answer: ChatAnswer): Response {
  const encoder = new TextEncoder();
  const stop = new AbortController();
  let keepAlive: ReturnType<typeof setInterval>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (text: string) => {
        if (!stop.signal.aborted) controller.enqueue(encoder.encode(text));
      };
      // A model can think for longer than a proxy keeps a silent connection.
      keepAlive = setInterval(() => send(": keep-alive\n\n"), KEEP_ALIVE_MS);
      void answer((event) => send(`data: ${JSON.stringify(event)}\n\n`), stop.signal)
        .catch(() => {})
        .finally(() => {
          clearInterval(keepAlive);
          if (!stop.signal.aborted) controller.close();
        });
    },
    cancel() {
      clearInterval(keepAlive);
      stop.abort();
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store" } });
}

async function readJson(request: Request): Promise<unknown> {
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > MAX_BODY_BYTES) throw new HttpError("bad_request", "the body is too large");
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new HttpError("bad_request", "the body is too large");
  if (!text.trim()) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HttpError("bad_request", "the body is not JSON");
  }
}

/**
 * The agent's management API, over web-standard Request and Response so any host can serve it:
 *
 * - `GET /agent`: name, channels, schedule settings and the tools a schedule may use
 * - `GET /runtime`: where the agent runs, its components and whether it is connected
 * - `POST /chat` (answers with an event stream), `POST /chat/confirmations/:id`: talk to the agent
 * - `GET /schedules`, `POST /schedules`, `POST /schedules/preview` (next run times of a cron)
 * - `GET|PATCH|DELETE /schedules/:id`, `POST /schedules/:id/pause|resume|run`, `GET /schedules/:id/runs`
 * - `GET|PUT /prompt`, `GET /prompt/history`: the system prompt and its saved versions
 * - `GET /triggers`, `GET /triggers/:key`, `POST /triggers/:key/pause|resume`, `GET /triggers/:key/runs`: message triggers
 * - `GET|PUT /triggers/:key/prompt`, `GET /triggers/:key/prompt/history`: the same as `/prompt` for a trigger's prompt
 * - `GET /tools`, `PUT /tools/:name`, `GET /tools/:name/history`: the tools in code and the settings saved for them
 * - `GET|PUT /mcp-servers`, `POST /mcp-servers/preview` (what a PUT would change), `POST /mcp-servers/check` (connects again)
 * - `GET|PUT /model`, `GET /model/options`, `GET /model/history`: the model in use, the ones to choose from and its changes
 * - `PUT|DELETE /model/keys/:provider`: save, replace or remove a provider's API key, which is never returned
 * - `GET /evals` (what can be run), `GET|POST /evals/runs`, `GET /evals/runs/:id`: runs of the agent's evals and their results
 * - `GET|POST /memory`, `PATCH|DELETE /memory/:id`: the notes in the agent's memory
 *
 * Every call needs `Authorization: Bearer <token>`. `X-Agent-Actor` names the person behind the call in
 * the audit log (default "api").
 */
export function createAdminApi(runtime: Runtime, options: AdminApiOptions): AdminApi {
  const base = (options.basePath ?? "/api/v1").replace(/\/$/, "");
  const origins = new Set(options.corsOrigins ?? []);
  const token = options.token && options.token.length >= MIN_TOKEN_LENGTH ? options.token : undefined;
  if (options.token && !token) options.log?.(`the admin API token is shorter than ${MIN_TOKEN_LENGTH} characters; the API is off`);
  const { schedules, triggers, memory } = runtime;

  function cors(request: Request): Record<string, string> {
    const origin = request.headers.get("origin");
    if (!origin || !origins.has(origin)) return {};
    return {
      "access-control-allow-origin": origin,
      "access-control-allow-headers": "authorization, content-type, x-agent-actor",
      "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
      "access-control-max-age": "600",
      vary: "Origin",
    };
  }

  async function route(request: Request, path: string[]): Promise<Response> {
    const method = request.method;
    const actorHeader = request.headers.get(ACTOR_HEADER)?.trim();
    const actor = actorHeader && ACTOR.test(actorHeader) ? actorHeader : "api";
    const only = (...methods: string[]) => {
      if (!methods.includes(method)) throw new HttpError("method_not_allowed", `use ${methods.join(" or ")}`);
    };
    const runsLimit = () => {
      const limit = Number(new URL(request.url).searchParams.get("limit") ?? 50);
      return Number.isFinite(limit) ? limit : 50;
    };
    const servePrompt = async (prompt: PromptService, sub: string[]) => {
      if (!sub.length) {
        only("GET", "PUT");
        return json(200, method === "GET" ? await prompt.get() : await prompt.update(await readJson(request), actor));
      }
      if (sub.length > 1 || sub[0] !== "history") throw new ScheduleError("not_found", "no such route");
      only("GET");
      return json(200, { versions: await prompt.history() });
    };
    if (path[0] === "prompt") return servePrompt(runtime.prompt, path.slice(1));
    if (path[0] === "triggers" && path[1] !== undefined && path[2] === "prompt") return servePrompt(triggers.prompt(path[1]), path.slice(3));
    const [resource, id, action, ...rest] = path;
    if (rest.length) throw new ScheduleError("not_found", "no such route");

    if (resource === "agent" && id === undefined) {
      only("GET");
      return json(200, await schedules.info());
    }
    if (resource === "chat") {
      only("POST");
      if (id === undefined) return eventStream(await runtime.chat.ask(await readJson(request), actor));
      if (id === "confirmations" && action !== undefined) return json(200, await runtime.chat.decide(action, await readJson(request), actor));
    }
    if (resource === "runtime" && id === undefined) {
      only("GET");
      return json(200, await runtime.host.get());
    }
    if (resource === "memory" && action === undefined) {
      if (id === undefined) {
        only("GET", "POST");
        return method === "GET" ? json(200, await memory.list()) : json(201, await memory.add(await readJson(request), actor));
      }
      only("PATCH", "DELETE");
      if (method === "PATCH") return json(200, await memory.update(id, await readJson(request), actor));
      await memory.remove(id, actor);
      return json(204, null);
    }
    if (resource === "triggers") {
      if (id === undefined || action === undefined) {
        only("GET");
        return json(200, id === undefined ? { triggers: await triggers.list() } : await triggers.get(id));
      }
      if (action === "pause" || action === "resume") {
        only("POST");
        return json(200, await triggers.setEnabled(id, action === "resume", actor));
      }
      if (action !== "runs") throw new ScheduleError("not_found", "no such route");
      only("GET");
      return json(200, { runs: await triggers.runs(id, runsLimit()) });
    }
    if (resource === "tools") {
      if (id === undefined) {
        only("GET");
        return json(200, await runtime.toolSettings.list());
      }
      if (action === undefined) {
        only("PUT");
        return json(200, await runtime.toolSettings.update(id, await readJson(request), actor));
      }
      if (action === "history") {
        only("GET");
        return json(200, { versions: await runtime.toolSettings.history(id) });
      }
    }
    if (resource === "mcp-servers" && action === undefined) {
      if (id === undefined) {
        only("GET", "PUT");
        return json(200, method === "GET" ? await runtime.mcp.list() : await runtime.mcp.save(await readJson(request), actor));
      }
      if (id === "preview") {
        only("POST");
        return json(200, await runtime.mcp.preview(await readJson(request)));
      }
      if (id === "check") {
        only("POST");
        return json(200, await runtime.mcp.list({ fresh: true }));
      }
    }
    if (resource === "model" && action === undefined) {
      if (id === undefined) {
        only("GET", "PUT");
        return json(200, method === "GET" ? await runtime.model.get() : await runtime.model.update(await readJson(request), actor));
      }
      if (id === "options") {
        only("GET");
        return json(200, await runtime.model.options(new URL(request.url).searchParams.get("refresh") === "true"));
      }
      if (id === "history") {
        only("GET");
        return json(200, { versions: await runtime.model.history() });
      }
    }
    if (resource === "model" && id === "keys" && action !== undefined) {
      only("PUT", "DELETE");
      return json(200, method === "PUT" ? await runtime.model.saveKey(action, await readJson(request), actor) : await runtime.model.removeKey(action, actor));
    }
    if (resource === "evals" && options.evals) {
      const { evals } = options;
      if (id === undefined) {
        only("GET");
        return json(200, await evals.options());
      }
      if (id === "runs" && action === undefined) {
        only("GET", "POST");
        if (method === "POST") return json(202, await evals.start(await readJson(request), actor));
        const limit = Number(new URL(request.url).searchParams.get("limit") ?? 50);
        return json(200, { runs: await evals.runs(Number.isFinite(limit) ? limit : 50) });
      }
      if (id === "runs" && action !== undefined) {
        only("GET");
        return json(200, await evals.run(action));
      }
    }
    if (resource !== "schedules") throw new ScheduleError("not_found", "no such route");

    if (id === undefined) {
      only("GET", "POST");
      if (method === "GET") return json(200, { schedules: await schedules.list() });
      return json(201, await schedules.create(await readJson(request), actor));
    }
    if (id === "preview" && action === undefined) {
      only("POST");
      return json(200, await schedules.preview(await readJson(request)));
    }
    if (action === undefined) {
      only("GET", "PATCH", "DELETE");
      if (method === "GET") return json(200, await schedules.get(id));
      if (method === "PATCH") return json(200, await schedules.update(id, await readJson(request), actor));
      await schedules.remove(id, actor);
      return json(204, null);
    }
    switch (action) {
      case "pause":
      case "resume":
        only("POST");
        return json(200, await schedules.setEnabled(id, action === "resume", actor));
      case "run":
        only("POST");
        return json(202, await schedules.runNow(id, actor));
      case "runs":
        only("GET");
        return json(200, { runs: await schedules.runs(id, runsLimit()) });
      default:
        throw new ScheduleError("not_found", "no such route");
    }
  }

  return async (request) => {
    const url = new URL(request.url);
    if (url.pathname !== base && !url.pathname.startsWith(`${base}/`)) return undefined;
    const headers = cors(request);
    if (request.method === "OPTIONS") return new Response(null, { status: headers["access-control-allow-origin"] ? 204 : 403, headers });
    const fail = (code: keyof typeof STATUS, message: string, fields?: Record<string, string>) =>
      json(STATUS[code], { error: { code, message, ...(fields ? { fields } : {}) } }, headers);
    if (!token) return fail("not_configured", "not found");
    const given = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1]?.trim();
    if (!given || !(await sameSecret(given, token))) return fail("unauthorized", "a valid bearer token is required");
    try {
      const path = url.pathname.slice(base.length).split("/").filter(Boolean).map(decodeURIComponent);
      const response = await route(request, path);
      for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
      return response;
    } catch (error) {
      if (error instanceof ScheduleError) return fail(error.code, error.message, error.fields);
      if (error instanceof HttpError) return fail(error.code, error.message);
      if (error instanceof URIError) return fail("bad_request", "the path is not valid");
      options.log?.(`admin API error: ${String(error)}`);
      return json(500, { error: { code: "internal", message: "something went wrong" } }, headers);
    }
  };
}
