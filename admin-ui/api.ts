import type { ChatDecision, ChatDecisionView, ChatEvent, ChatInput } from "../src/runtime/chat-service.js";
import type { EvalCaseView, EvalOptionsView, EvalRunDetail, EvalRunView, EvalTryView } from "../src/evals/service.js";
import type { McpServerJson, McpServersJson } from "../src/runtime/mcp-config.js";
import type { McpInput, McpPreview, McpServerView, McpView } from "../src/runtime/mcp-service.js";
import type { ModelInput, ModelOptionsView, ModelVersionView, ModelView } from "../src/runtime/model-service.js";
import type { MemoryView, NoteView } from "../src/runtime/memory.js";
import type { PromptVersionView, PromptView } from "../src/runtime/prompt-service.js";
import type { AgentInfo, CodeScheduleUpdate, ScheduleInput, ScheduleRunView, ScheduleUpdate, ScheduleView } from "../src/runtime/schedule-service.js";
import type { ConnectionState, HostRole, RuntimeView } from "../src/runtime/host.js";
import type { ToolInput, ToolsView, ToolVersionView, ToolView } from "../src/runtime/tool-service.js";
import type { TriggerRunView, TriggerView } from "../src/runtime/trigger-service.js";

export type { AgentInfo, ConnectionState, EvalCaseView, EvalOptionsView, EvalRunDetail, EvalRunView, EvalTryView, HostRole, McpPreview, McpServerJson, McpServersJson, McpServerView, McpView, ModelInput, ModelOptionsView, ModelVersionView, ModelView, NoteView, PromptVersionView, PromptView, RuntimeView, ScheduleRunView, ScheduleView, ToolsView, ToolVersionView, ToolView, TriggerRunView, TriggerView };

const TOKEN_KEY = "agent-admin-token";

export const loadToken = (): string | undefined => sessionStorage.getItem(TOKEN_KEY) ?? undefined;

export function saveToken(token: string | undefined): void {
  if (token) sessionStorage.setItem(TOKEN_KEY, token);
  else sessionStorage.removeItem(TOKEN_KEY);
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly fields: Record<string, string> = {},
    readonly code?: string,
  ) {
    super(message);
  }
}

export type Api = ReturnType<typeof createApi>;

export function createApi(token: string, onUnauthorized: () => void) {
  const base = document.querySelector<HTMLMetaElement>('meta[name="api-base"]')!.content;

  async function send(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(base + path, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "x-agent-actor": "admin-ui",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...(signal ? { signal } : {}),
      });
    } catch {
      throw new ApiError(0, "The agent could not be reached. Check your connection and try again.");
    }
    if (response.ok) return response;
    const data = (await response.json().catch(() => ({}))) as { error?: { code?: string; message?: string; fields?: Record<string, string> } };
    if (response.status === 401) onUnauthorized();
    throw new ApiError(response.status, data.error?.message ?? `The agent answered HTTP ${response.status}.`, data.error?.fields, data.error?.code);
  }

  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await send(method, path, body);
    return (response.status === 204 ? undefined : await response.json().catch(() => ({}))) as T;
  }

  /** Asks the agent and hands on each event of its answer; rejects when the stream breaks off before the end. */
  async function chat(input: ChatInput, signal: AbortSignal, onEvent: (event: ChatEvent) => void): Promise<void> {
    const reader = (await send("POST", "/chat", input, signal)).body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Error("the answer broke off");
      const blocks = (buffer + value).split("\n\n");
      buffer = blocks.pop()!;
      for (const block of blocks) {
        if (!block.startsWith("data: ")) continue;
        const event = JSON.parse(block.slice(6)) as ChatEvent;
        onEvent(event);
        if (event.type === "done") return;
      }
    }
  }

  const triggerAt = (key: string) => `/triggers/${encodeURIComponent(key)}`;
  const at = (id: string) => `/schedules/${encodeURIComponent(id)}`;
  return {
    chat,
    decide: (id: string, action: ChatDecision) => call<ChatDecisionView>("POST", `/chat/confirmations/${encodeURIComponent(id)}`, { action }),
    info: () => call<AgentInfo>("GET", "/agent"),
    runtime: () => call<RuntimeView>("GET", "/runtime"),
    list: async () => (await call<{ schedules: ScheduleView[] }>("GET", "/schedules")).schedules,
    get: (id: string) => call<ScheduleView>("GET", at(id)),
    runs: async (id: string) => (await call<{ runs: ScheduleRunView[] }>("GET", `${at(id)}/runs?limit=50`)).runs,
    preview: async (cron: string, timezone: string) => (await call<{ runs: string[] }>("POST", "/schedules/preview", { cron, timezone })).runs,
    create: (input: ScheduleInput) => call<ScheduleView>("POST", "/schedules", input),
    update: (id: string, changes: ScheduleUpdate | CodeScheduleUpdate) => call<ScheduleView>("PATCH", at(id), changes),
    remove: (id: string) => call<void>("DELETE", at(id)),
    setEnabled: (id: string, enabled: boolean) => call<ScheduleView>("POST", `${at(id)}/${enabled ? "resume" : "pause"}`),
    /** The system prompt, or a trigger's. */
    prompt: (trigger?: string) => {
      const path = trigger === undefined ? "/prompt" : `${triggerAt(trigger)}/prompt`;
      return {
        get: () => call<PromptView>("GET", path),
        history: async () => (await call<{ versions: PromptVersionView[] }>("GET", `${path}/history`)).versions,
        save: (text: string | null, version: number) => call<PromptView>("PUT", path, { text, version }),
      };
    },
    tools: () => call<ToolsView>("GET", "/tools"),
    toolHistory: async (name: string) => (await call<{ versions: ToolVersionView[] }>("GET", `/tools/${encodeURIComponent(name)}/history`)).versions,
    saveTool: (name: string, input: ToolInput) => call<ToolsView>("PUT", `/tools/${encodeURIComponent(name)}`, input),
    mcp: () => call<McpView>("GET", "/mcp-servers"),
    checkMcp: () => call<McpView>("POST", "/mcp-servers/check"),
    previewMcp: (input: McpInput) => call<McpPreview>("POST", "/mcp-servers/preview", input),
    saveMcp: (input: McpInput) => call<McpView>("PUT", "/mcp-servers", input),
    model: () => call<ModelView>("GET", "/model"),
    modelOptions: async () => (await call<ModelOptionsView>("GET", "/model/options")).providers,
    modelHistory: async () => (await call<{ versions: ModelVersionView[] }>("GET", "/model/history")).versions,
    saveModel: (choice: ModelInput["choice"], version: number) => call<ModelView>("PUT", "/model", { choice, version }),
    saveProviderKey: (provider: string, key: string) => call<ModelView>("PUT", `/model/keys/${encodeURIComponent(provider)}`, { key }),
    removeProviderKey: (provider: string) => call<ModelView>("DELETE", `/model/keys/${encodeURIComponent(provider)}`),
    /** `null` when the agent has no evals. */
    evals: () =>
      call<EvalOptionsView>("GET", "/evals").catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }),
    evalRuns: async () => (await call<{ runs: EvalRunView[] }>("GET", "/evals/runs?limit=50")).runs,
    evalRun: (id: string) => call<EvalRunDetail>("GET", `/evals/runs/${encodeURIComponent(id)}`),
    startEval: (model?: { provider: string; model: string }) => call<EvalRunDetail>("POST", "/evals/runs", model ? { model } : {}),
    run: (id: string) => call<unknown>("POST", `${at(id)}/run`),
    memory: () => call<MemoryView>("GET", "/memory"),
    addNote: (text: string) => call<NoteView>("POST", "/memory", { text }),
    editNote: (id: string, text: string, version: number) => call<NoteView>("PATCH", `/memory/${encodeURIComponent(id)}`, { text, version }),
    deleteNote: (id: string) => call<void>("DELETE", `/memory/${encodeURIComponent(id)}`),
    triggers: async () => (await call<{ triggers: TriggerView[] }>("GET", "/triggers")).triggers,
    trigger: (key: string) => call<TriggerView>("GET", triggerAt(key)),
    triggerRuns: async (key: string) => (await call<{ runs: TriggerRunView[] }>("GET", `${triggerAt(key)}/runs?limit=50`)).runs,
    setTriggerEnabled: (key: string, enabled: boolean) => call<TriggerView>("POST", `${triggerAt(key)}/${enabled ? "resume" : "pause"}`),
  };
}
