import type { AgentInfo, ScheduleInput, ScheduleRunView, ScheduleUpdate, ScheduleView } from "../src/runtime/schedule-service.js";

export type { AgentInfo, ScheduleRunView, ScheduleView };

export interface Session {
  token: string;
  name: string;
}

const TOKEN_KEY = "agent-admin-token";
const NAME_KEY = "agent-admin-name";

export function loadSession(): Session | undefined {
  const token = sessionStorage.getItem(TOKEN_KEY);
  return token ? { token, name: savedName() } : undefined;
}

export const savedName = (): string => localStorage.getItem(NAME_KEY) ?? "";

export function saveSession(session: Session | undefined): void {
  if (!session) return sessionStorage.removeItem(TOKEN_KEY);
  sessionStorage.setItem(TOKEN_KEY, session.token);
  localStorage.setItem(NAME_KEY, session.name);
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly fields: Record<string, string> = {},
  ) {
    super(message);
  }
}

export type Api = ReturnType<typeof createApi>;

export function createApi(session: Session, onUnauthorized: () => void) {
  const base = document.querySelector<HTMLMetaElement>('meta[name="api-base"]')!.content;

  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await fetch(base + path, {
        method,
        headers: {
          authorization: `Bearer ${session.token}`,
          // Browsers refuse header values outside Latin-1, which most names in the world need.
          "x-agent-actor": encodeURIComponent(session.name),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new ApiError(0, "The agent could not be reached. Check your connection and try again.");
    }
    if (response.status === 204) return undefined as T;
    const data = (await response.json().catch(() => ({}))) as { error?: { message?: string; fields?: Record<string, string> } };
    if (response.ok) return data as T;
    if (response.status === 401) onUnauthorized();
    throw new ApiError(response.status, data.error?.message ?? `The agent answered HTTP ${response.status}.`, data.error?.fields);
  }

  const at = (id: string) => `/schedules/${encodeURIComponent(id)}`;
  return {
    info: () => call<AgentInfo>("GET", "/agent"),
    list: async () => (await call<{ schedules: ScheduleView[] }>("GET", "/schedules")).schedules,
    get: (id: string) => call<ScheduleView>("GET", at(id)),
    runs: async (id: string) => (await call<{ runs: ScheduleRunView[] }>("GET", `${at(id)}/runs?limit=50`)).runs,
    preview: async (cron: string, timezone: string) => (await call<{ runs: string[] }>("POST", "/schedules/preview", { cron, timezone })).runs,
    create: (input: ScheduleInput) => call<ScheduleView>("POST", "/schedules", input),
    update: (id: string, changes: ScheduleUpdate) => call<ScheduleView>("PATCH", at(id), changes),
    remove: (id: string) => call<void>("DELETE", at(id)),
    setEnabled: (id: string, enabled: boolean) => call<ScheduleView>("POST", `${at(id)}/${enabled ? "resume" : "pause"}`),
    run: (id: string) => call<unknown>("POST", `${at(id)}/run`),
  };
}
