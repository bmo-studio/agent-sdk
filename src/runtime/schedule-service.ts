import { z } from "zod";
import type { JobQueue, Scheduler } from "../ports.js";
import type { AgentStore, AuditKind, Schedule, ScheduleChanges, ScheduleRun, ScheduleSource } from "../store-sql/index.js";
import { CronError, isTimeZone, nextRun, nextRuns, parseCron, shortestGapMinutes } from "./cron.js";
import {
  DEFAULT_MAX_RUNS_PER_DAY,
  DEFAULT_MIN_INTERVAL_MINUTES,
  DEFAULT_SCHEDULE_TIMEZONE,
  type Agent,
  type ScheduleDefinition,
  type Tool,
} from "./define.js";
import { SCHEDULE_TOOL_NAMES } from "./schedules.js";
import { randomId } from "./text.js";

/** Schedules made through the API, at most. */
export const MAX_API_SCHEDULES = 50;
export const MAX_SCHEDULE_PROMPT = 4000;
const PREVIEW_MAX = 20;

const scheduleFields = z.object({
  name: z.string().trim().min(1).max(100),
  channelId: z.string().min(1).max(64),
  prompt: z.string().trim().min(1).max(MAX_SCHEDULE_PROMPT),
  tools: z.array(z.string().min(1).max(64)).min(1).max(32),
  cron: z.string().min(1).max(120),
  timezone: z.string().min(1).max(64).optional(),
  quiet: z.boolean(),
  enabled: z.boolean(),
});
/** The body of a create. */
export const scheduleInput = scheduleFields.extend({
  quiet: scheduleFields.shape.quiet.default(false),
  enabled: scheduleFields.shape.enabled.default(true),
});
/** The body of an update: any subset. Built without the create defaults, which `.partial()` would keep and apply. */
export const scheduleUpdate = scheduleFields.partial().strict();
/** The body of an update to a code schedule; `null` goes back to the prompt in code. */
const codeScheduleUpdate = z.object({ prompt: scheduleFields.shape.prompt.nullable() }).strict();
export const schedulePreviewInput = z.object({
  cron: z.string().min(1).max(120),
  timezone: z.string().min(1).max(64).optional(),
  count: z.number().int().min(1).max(PREVIEW_MAX).default(5),
});

export type ScheduleInput = z.input<typeof scheduleInput>;
export type ScheduleUpdate = z.input<typeof scheduleUpdate>;
export type CodeScheduleUpdate = z.input<typeof codeScheduleUpdate>;

/** A schedule as the API shows it: times as ISO strings, `null` where unset. */
export interface ScheduleView {
  id: string;
  name: string;
  source: ScheduleSource;
  channelId: string;
  prompt: string;
  /** For a code schedule whose prompt was changed here: the prompt in code. Otherwise null. */
  codePrompt: string | null;
  tools: string[];
  cron: string | null;
  everyMinutes: number | null;
  timezone: string | null;
  quiet: boolean;
  enabled: boolean;
  nextRunAt: string | null;
  expiresAt: string | null;
  createdAt: string;
  createdBy: string | null;
  updatedAt: string;
  lastRunAt: string | null;
  lastStatus: Schedule["lastStatus"];
  /** False for a code schedule: only its prompt can change, and pause, resume and run apply. */
  editable: boolean;
}

export interface ScheduleRunView extends Omit<ScheduleRun, "runAt" | "startedAt" | "finishedAt"> {
  runAt: string;
  startedAt: string;
  finishedAt: string | null;
}

export interface AgentInfo {
  name: string;
  channels: string[];
  schedules: {
    enabled: boolean;
    timezone: string;
    minIntervalMinutes: number;
    maxRunsPerDay: number;
    tools: { name: string; description: string; approval: Tool["approval"] }[];
  };
  memory: { enabled: boolean };
  /** Days the audit log and run histories are kept. */
  retentionDays: number;
}

export type ScheduleErrorCode = "invalid" | "not_found" | "conflict" | "off" | "check_failed" | "limit";

/** A refusal the API maps to a status: invalid 422, not_found 404, conflict and off 409, limit 429. */
export class ScheduleError extends Error {
  constructor(
    readonly code: ScheduleErrorCode,
    message: string,
    readonly fields?: Record<string, string>,
  ) {
    super(message);
  }
}

export interface ScheduleService {
  info(): Promise<AgentInfo>;
  list(): Promise<ScheduleView[]>;
  get(id: string): Promise<ScheduleView>;
  create(input: unknown, actor: string): Promise<ScheduleView>;
  update(id: string, input: unknown, actor: string): Promise<ScheduleView>;
  remove(id: string, actor: string): Promise<void>;
  setEnabled(id: string, enabled: boolean, actor: string): Promise<ScheduleView>;
  /** Queues a run now, whether or not the schedule is paused. */
  runNow(id: string, actor: string): Promise<{ runAt: string }>;
  runs(id: string, limit?: number): Promise<ScheduleRunView[]>;
  preview(input: unknown): Promise<{ runs: string[] }>;
  /** Makes the code schedules match `schedules.definitions`. The runtime calls it on tick. */
  syncDefinitions(): Promise<void>;
  /** When a schedule runs next, after `after`. */
  nextRunAfter(schedule: Pick<Schedule, "cron" | "timezone" | "everyMinutes">, after: number): number;
}

export interface ScheduleServiceDeps {
  agent: Agent;
  store: AgentStore;
  queue: JobQueue;
  clock: Scheduler;
  tools(): Promise<Tool[]>;
  audit(kind: AuditKind, actorId: string | null, channelId: string | null, data: Record<string, unknown>): Promise<void>;
}

const iso = (ms: number) => new Date(ms).toISOString();
export const CODE_PREFIX = "code:";

export function scheduleView(schedule: Schedule): ScheduleView {
  return {
    id: schedule.id,
    name: schedule.name,
    source: schedule.source,
    channelId: schedule.channelId,
    prompt: schedule.prompt,
    codePrompt: schedule.codePrompt,
    tools: schedule.tools,
    cron: schedule.cron,
    everyMinutes: schedule.cron ? null : schedule.everyMinutes,
    timezone: schedule.timezone,
    quiet: schedule.quiet,
    enabled: schedule.enabled,
    nextRunAt: schedule.enabled ? iso(schedule.nextRunAt) : null,
    expiresAt: schedule.expiresAt > 0 ? iso(schedule.expiresAt) : null,
    createdAt: iso(schedule.createdAt),
    createdBy: schedule.createdBy,
    updatedAt: iso(schedule.updatedAt),
    lastRunAt: schedule.lastRunAt === null ? null : iso(schedule.lastRunAt),
    lastStatus: schedule.lastStatus,
    editable: schedule.source !== "code",
  };
}

function fieldsOf(error: z.ZodError): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const issue of error.issues) fields[issue.path.join(".") || "body"] ??= issue.message;
  return fields;
}

function parse<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input);
  if (!result.success) throw new ScheduleError("invalid", "the request is not valid", fieldsOf(result.error));
  return result.data;
}

export function createScheduleService(deps: ScheduleServiceDeps): ScheduleService {
  const { agent, store } = deps;
  const settings = agent.schedules ?? { enabled: false, tools: [] };
  const zone = settings.timezone ?? DEFAULT_SCHEDULE_TIMEZONE;
  const minInterval = settings.minIntervalMinutes ?? DEFAULT_MIN_INTERVAL_MINUTES;
  const now = () => deps.clock.now();
  let syncing: Promise<void> | undefined;

  function requireOn(): void {
    if (!settings.enabled) throw new ScheduleError("off", "schedules are off for this agent");
  }

  async function find(id: string): Promise<Schedule> {
    const schedule = await store.getSchedule(id);
    if (!schedule) throw new ScheduleError("not_found", `no schedule ${id}`);
    return schedule;
  }

  function nextRunAfter(schedule: Pick<Schedule, "cron" | "timezone" | "everyMinutes">, after: number): number {
    if (schedule.cron) return nextRun(parseCron(schedule.cron), schedule.timezone ?? zone, after);
    return after + Math.max(schedule.everyMinutes, 60) * 60_000;
  }

  /**
   * Checks the timing, channel and tools of an API schedule; returns the problems by field. An update passes the
   * tools the schedule already has: one of them may be turned off for now, and the runs go on without it.
   */
  async function check(fields: { cron: string; timezone: string; channelId: string; tools: string[] }, current: string[] = []): Promise<Record<string, string>> {
    const problems: Record<string, string> = {};
    if (!isTimeZone(fields.timezone)) problems.timezone = `${fields.timezone} is not a time zone`;
    else {
      try {
        const gap = shortestGapMinutes(parseCron(fields.cron), fields.timezone, now());
        if (gap < minInterval) problems.cron = `runs ${gap} minutes apart; the minimum is ${minInterval}`;
      } catch (error) {
        if (!(error instanceof CronError)) throw error;
        problems.cron = error.message;
      }
    }
    if (!agent.access.channels.includes(fields.channelId)) problems.channelId = "not one of the agent's channels";
    const usable = new Set((await schedulableTools()).map((tool) => tool.name));
    const bad = fields.tools.filter((name) => !usable.has(name) && !current.includes(name));
    if (bad.length) problems.tools = `not usable by a schedule: ${bad.join(", ")}`;
    return problems;
  }

  /** Tools an API or code schedule may use: listed in `schedules.tools`, loaded, and running without Confirm. */
  async function schedulableTools(): Promise<Tool[]> {
    return (await deps.tools()).filter((tool) => settings.tools.includes(tool.name) && !SCHEDULE_TOOL_NAMES.has(tool.name) && tool.approval === "auto");
  }

  async function changed(kind: string, actor: string, schedule: Pick<Schedule, "id" | "channelId">, data: Record<string, unknown> = {}) {
    await deps.audit("schedule_change", actor, schedule.channelId, { schedule: schedule.id, change: kind, ...data });
  }

  function definitionFields(d: ScheduleDefinition) {
    return {
      name: d.name,
      channelId: d.channel,
      homeChannelId: d.channel,
      prompt: d.prompt,
      tools: [...new Set(d.tools)],
      everyMinutes: 0,
      cron: parseCron(d.cron).source,
      timezone: d.timezone ?? zone,
      quiet: d.quiet ?? false,
    };
  }

  async function updateCodePrompt(current: Schedule, input: unknown, actor: string): Promise<ScheduleView> {
    if (typeof input === "object" && input !== null && Object.keys(input).some((key) => key !== "prompt")) {
      throw new ScheduleError("conflict", "only the prompt of a code schedule can be changed here; change the rest in the agent's definitions");
    }
    const { prompt } = parse(codeScheduleUpdate, input);
    const text = prompt === (current.codePrompt ?? current.prompt).trim() ? null : prompt;
    await store.saveSchedulePrompt(current.id, text, actor, now());
    await changed("updated", actor, current, { fields: ["prompt"], prompt: text === null ? "code" : "edited" });
    return scheduleView(await find(current.id));
  }

  const service: ScheduleService = {
    nextRunAfter,

    async info() {
      return {
        name: agent.name,
        channels: [...agent.access.channels],
        schedules: {
          enabled: settings.enabled,
          timezone: zone,
          minIntervalMinutes: minInterval,
          maxRunsPerDay: settings.maxRunsPerDay ?? DEFAULT_MAX_RUNS_PER_DAY,
          tools: settings.enabled ? (await schedulableTools()).map((t) => ({ name: t.name, description: t.description, approval: t.approval })) : [],
        },
        memory: { enabled: agent.memory?.enabled === true },
        retentionDays: agent.audit.retentionDays,
      };
    },

    async list() {
      return (await store.allSchedules()).map(scheduleView);
    },

    async get(id) {
      return scheduleView(await find(id));
    },

    async create(input, actor) {
      requireOn();
      const value = parse(scheduleInput, input);
      const timezone = value.timezone ?? zone;
      const tools = [...new Set(value.tools)];
      const problems = await check({ cron: value.cron, timezone, channelId: value.channelId, tools });
      if (Object.keys(problems).length) throw new ScheduleError("invalid", "the schedule is not valid", problems);
      if ((await store.countSchedules("api")) >= MAX_API_SCHEDULES) {
        throw new ScheduleError("conflict", `there are already ${MAX_API_SCHEDULES} API schedules; delete one first`);
      }
      const at = now();
      const cron = parseCron(value.cron).source;
      const id = randomId();
      await store.createSchedule({
        id,
        name: value.name,
        source: "api",
        creatorId: `api:${actor}`,
        creatorName: value.name,
        channelId: value.channelId,
        homeChannelId: value.channelId,
        prompt: value.prompt,
        tools,
        everyMinutes: 0,
        cron,
        timezone,
        quiet: value.quiet,
        enabled: value.enabled,
        nextRunAt: nextRunAfter({ cron, timezone, everyMinutes: 0 }, at),
        expiresAt: 0,
        createdAt: at,
        createdBy: actor,
      });
      const schedule = await find(id);
      await changed("created", actor, schedule, { name: schedule.name, cron, timezone, tools, quiet: schedule.quiet });
      return scheduleView(schedule);
    },

    async update(id, input, actor) {
      requireOn();
      const current = await find(id);
      if (current.source === "code") return updateCodePrompt(current, input, actor);
      if (current.source !== "api") throw new ScheduleError("conflict", `a ${current.source} schedule can only be paused, resumed, run or deleted here`);
      const value = parse(scheduleUpdate, input);
      const merged = {
        cron: value.cron ?? current.cron ?? "",
        timezone: value.timezone ?? current.timezone ?? zone,
        channelId: value.channelId ?? current.channelId,
        tools: value.tools ? [...new Set(value.tools)] : current.tools,
      };
      const problems = await check(merged, current.tools);
      if (Object.keys(problems).length) throw new ScheduleError("invalid", "the schedule is not valid", problems);
      const cron = parseCron(merged.cron).source;
      const changes: ScheduleChanges = {
        ...(value.name !== undefined ? { name: value.name } : {}),
        ...(value.prompt !== undefined ? { prompt: value.prompt } : {}),
        ...(value.quiet !== undefined ? { quiet: value.quiet } : {}),
        ...(value.enabled !== undefined ? { enabled: value.enabled } : {}),
        channelId: merged.channelId,
        homeChannelId: merged.channelId,
        tools: merged.tools,
        cron,
        timezone: merged.timezone,
      };
      const timing = cron !== current.cron || merged.timezone !== current.timezone;
      const resumed = value.enabled === true && !current.enabled;
      if (timing || resumed) changes.nextRunAt = nextRunAfter({ cron, timezone: merged.timezone, everyMinutes: 0 }, now());
      await store.updateSchedule(id, changes, now());
      await changed("updated", actor, current, { fields: Object.keys(value) });
      return scheduleView(await find(id));
    },

    async remove(id, actor) {
      const current = await find(id);
      if (current.source === "code") throw new ScheduleError("conflict", "a code schedule is removed by deleting it from the agent's definitions");
      await store.deleteSchedule(id);
      await changed("deleted", actor, current, { name: current.name });
    },

    async setEnabled(id, enabled, actor) {
      const current = await find(id);
      if (current.enabled !== enabled) {
        const changes: ScheduleChanges = { enabled };
        // A resumed schedule starts from now, not from the runs it missed while paused.
        if (enabled) changes.nextRunAt = nextRunAfter(current, now());
        await store.updateSchedule(id, changes, now());
        await changed(enabled ? "resumed" : "paused", actor, current);
      }
      return scheduleView(await find(id));
    },

    async runNow(id, actor) {
      requireOn();
      const current = await find(id);
      if (current.expiresAt > 0 && current.expiresAt <= now()) throw new ScheduleError("conflict", "the schedule has ended");
      const runAt = now();
      await deps.queue.enqueue({ kind: "schedule", scheduleId: id, runAt, trigger: "manual" });
      await changed("run requested", actor, current);
      return { runAt: iso(runAt) };
    },

    async runs(id, limit = 50) {
      await find(id);
      const runs = await store.scheduleRuns(id, Math.min(Math.max(1, Math.floor(limit)), 200));
      return runs.map((run) => ({
        ...run,
        runAt: iso(run.runAt),
        startedAt: iso(run.startedAt),
        finishedAt: run.finishedAt === null ? null : iso(run.finishedAt),
      }));
    },

    async preview(input) {
      const value = parse(schedulePreviewInput, input);
      const timezone = value.timezone ?? zone;
      if (!isTimeZone(timezone)) throw new ScheduleError("invalid", "the request is not valid", { timezone: `${timezone} is not a time zone` });
      try {
        return { runs: nextRuns(parseCron(value.cron), timezone, now(), value.count).map(iso) };
      } catch (error) {
        if (!(error instanceof CronError)) throw error;
        throw new ScheduleError("invalid", "the request is not valid", { cron: error.message });
      }
    },

    syncDefinitions() {
      syncing ??= sync().catch((error: unknown) => {
        syncing = undefined;
        throw error;
      });
      return syncing;
    },
  };

  // Every call may be a host's first use of the store, so each one migrates (a no-op once done).
  const ready = <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      await store.migrate();
      return fn(...args);
    };
  return {
    ...service,
    info: ready(service.info),
    list: ready(service.list),
    get: ready(service.get),
    create: ready(service.create),
    update: ready(service.update),
    remove: ready(service.remove),
    setEnabled: ready(service.setEnabled),
    runNow: ready(service.runNow),
    runs: ready(service.runs),
    syncDefinitions: ready(service.syncDefinitions),
  };

  async function sync(): Promise<void> {
    const definitions = settings.enabled ? (settings.definitions ?? []) : [];
    const existing = new Map((await store.allSchedules()).filter((s) => s.source === "code").map((s) => [s.id, s]));
    const at = now();
    for (const d of definitions) {
      const id = `${CODE_PREFIX}${d.key}`;
      const fields = definitionFields(d);
      const current = existing.get(id);
      existing.delete(id);
      if (!current) {
        try {
          await store.createSchedule({
            id,
            source: "code",
            creatorId: id,
            creatorName: d.name,
            ...fields,
            nextRunAt: nextRunAfter(fields, at),
            expiresAt: 0,
            createdAt: at,
            createdBy: "code",
          });
        } catch (error) {
          // Another isolate's tick created it first.
          if (await store.getSchedule(id)) continue;
          throw error;
        }
        await changed("created", "code", { id, channelId: d.channel }, { name: d.name, cron: fields.cron, timezone: fields.timezone });
        continue;
      }
      const same =
        current.name === fields.name &&
        current.channelId === fields.channelId &&
        (current.codePrompt ?? current.prompt) === fields.prompt &&
        JSON.stringify(current.tools) === JSON.stringify(fields.tools) &&
        current.cron === fields.cron &&
        current.timezone === fields.timezone &&
        current.quiet === fields.quiet;
      if (same) continue;
      const timing = current.cron !== fields.cron || current.timezone !== fields.timezone;
      await store.updateSchedule(id, { ...fields, ...(timing ? { nextRunAt: nextRunAfter(fields, at) } : {}) }, at);
      await changed("updated", "code", current);
    }
    for (const stale of existing.values()) {
      await store.deleteSchedule(stale.id);
      await changed("deleted", "code", stale, { name: stale.name });
    }
  }
}
