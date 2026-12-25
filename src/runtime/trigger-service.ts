import type { Scheduler } from "../ports.js";
import type { AgentStore, AuditKind, TriggerRun, TriggerRunStatus } from "../store-sql/index.js";
import type { Agent, Approval, Tool, TriggerDefinition } from "./define.js";
import { createPromptService, type PromptService } from "./prompt-service.js";
import { ScheduleError } from "./schedule-service.js";

/** A message trigger as the API shows it. Everything but `enabled` and its prompt is set in code. */
export interface TriggerView {
  key: string;
  name: string;
  on: TriggerDefinition["on"];
  channels: string[];
  /** Whether it covers every channel the agent answers in. */
  allChannels: boolean;
  /** `approval` is null for a tool the agent does not have now, such as one of a toolkit that did not load. */
  tools: { name: string; approval: Approval | null }[];
  /** False while paused: the agent is then silent in the trigger's channels. */
  enabled: boolean;
  lastRunAt: string | null;
  lastStatus: TriggerRunStatus | null;
}

export interface TriggerRunView extends Omit<TriggerRun, "startedAt" | "finishedAt"> {
  startedAt: string;
  finishedAt: string | null;
}

export interface TriggerService {
  list(): Promise<TriggerView[]>;
  get(key: string): Promise<TriggerView>;
  /** Pauses or resumes a trigger. */
  setEnabled(key: string, enabled: boolean, actor: string): Promise<TriggerView>;
  /** Its latest runs, newest first. */
  runs(key: string, limit?: number): Promise<TriggerRunView[]>;
  /** Its prompt and the saved versions. Throws `not_found` for an unknown key. */
  prompt(key: string): PromptService;
  /** The trigger for messages in a listed channel and the threads under it. */
  forChannel(homeChannelId: string): TriggerDefinition | undefined;
}

export interface TriggerServiceDeps {
  agent: Agent;
  store: AgentStore;
  clock: Scheduler;
  tools(): Promise<Tool[]>;
  audit(kind: AuditKind, actorId: string | null, channelId: string | null, data: Record<string, unknown>): Promise<void>;
}

const iso = (ms: number) => new Date(ms).toISOString();

export function createTriggerService({ agent, store, clock, tools, audit }: TriggerServiceDeps): TriggerService {
  const triggers = agent.triggers ?? [];
  const prompts = new Map(triggers.map((trigger) => [trigger.key, createPromptService({ agent, trigger, store, clock, audit })]));

  function find(key: string): TriggerDefinition {
    const trigger = triggers.find((t) => t.key === key);
    if (!trigger) throw new ScheduleError("not_found", "no such trigger");
    return trigger;
  }

  async function view(trigger: TriggerDefinition): Promise<TriggerView> {
    const approvals = new Map((await tools()).map((tool) => [tool.name, tool.approval]));
    const [last] = await store.triggerRuns(trigger.key, 1);
    const channels = [...new Set(trigger.channels ?? agent.access.channels)];
    return {
      key: trigger.key,
      name: trigger.name,
      on: trigger.on,
      channels,
      allChannels: agent.access.channels.every((channel) => channels.includes(channel)),
      tools: trigger.tools.map((name) => ({ name, approval: approvals.get(name) ?? null })),
      enabled: await store.triggerEnabled(trigger.key),
      lastRunAt: last ? iso(last.startedAt) : null,
      lastStatus: last?.status ?? null,
    };
  }

  return {
    async list() {
      await store.migrate();
      return Promise.all(triggers.map(view));
    },
    async get(key) {
      const trigger = find(key);
      await store.migrate();
      return view(trigger);
    },
    async setEnabled(key, enabled, actor) {
      const trigger = find(key);
      await store.migrate();
      if ((await store.triggerEnabled(key)) !== enabled) {
        await store.setTriggerEnabled(key, enabled, actor, clock.now());
        await audit("trigger_change", actor, null, { triggerKey: key, change: enabled ? "resumed" : "paused" });
      }
      return view(trigger);
    },
    async runs(key, limit = 50) {
      find(key);
      await store.migrate();
      const runs = await store.triggerRuns(key, Math.min(Math.max(1, Math.floor(limit)), 200));
      return runs.map((run) => ({ ...run, startedAt: iso(run.startedAt), finishedAt: run.finishedAt === null ? null : iso(run.finishedAt) }));
    },
    prompt: (key) => prompts.get(find(key).key)!,
    forChannel: (homeChannelId) => triggers.find((t) => (t.channels ?? agent.access.channels).includes(homeChannelId)),
  };
}
