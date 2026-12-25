import { z } from "zod";
import type { JsonSchema } from "../models/types.js";
import type { Scheduler, Secrets, Services, SqlSource, Tracer } from "../ports.js";
import { platformId } from "./platforms.js";
import type { EditablePrompt } from "./prompt.js";
import { CronError, isTimeZone, parseCron, shortestGapMinutes } from "./cron.js";

/** `confirm` posts a preview with Confirm and Cancel and runs only when the asker confirms; `auto` runs at once. */
export type Approval = "auto" | "confirm";

export interface Asker {
  id: string;
  name: string;
}

/** What a tool's `run` receives. It holds no model context, and nothing in it reaches the model. */
export interface ToolContext {
  agent: string;
  asker: Asker;
  /** Where the answer goes: the thread the runtime opened or the asker wrote in, else the channel. */
  channelId: string;
  /** The listed channel the answer's channel is or sits under. */
  homeChannelId?: string;
  scheduled: boolean;
  sql: SqlSource;
  services: Services;
  secrets: Secrets;
  tracer: Tracer;
  clock: Scheduler;
}

export type ParseResult = { ok: true; value: unknown } | { ok: false; error: string };

/** The runtime's view of a tool, whatever defined it (`defineTool`, a toolkit or an MCP server). */
export interface Tool {
  readonly kind: "tool";
  name: string;
  description: string;
  inputSchema: JsonSchema;
  approval: Approval;
  parse(input: unknown): ParseResult;
  run(ctx: ToolContext, input: unknown): Promise<unknown>;
  /** A one-line preview of a `confirm` tool call, shown above Confirm and Cancel. */
  preview?(input: unknown): string;
}

export interface ToolkitDeps {
  services: Services;
  secrets: Secrets;
}

/** A set of tools that is only known at run time, such as an MCP server's. */
export interface Toolkit {
  readonly kind: "toolkit";
  name: string;
  /** For the tools of an MCP server: its Services name. The admin UI lists them by server. */
  mcpService?: string;
  load(deps: ToolkitDeps): Promise<Tool[]>;
}

export interface ToolDefinition<Schema extends z.ZodType> {
  name: string;
  description: string;
  input: Schema;
  approval: Approval;
  run(ctx: ToolContext, input: z.output<Schema>): Promise<unknown>;
  preview?(input: z.output<Schema>): string;
}

const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

export function inputSchemaOf(schema: z.ZodType): JsonSchema {
  const json = z.toJSONSchema(schema, { target: "draft-2020-12", io: "input" }) as JsonSchema;
  delete json.$schema;
  if (json.type !== "object") throw new Error("a tool input must be a zod object");
  return json;
}

export function defineTool<Schema extends z.ZodType>(definition: ToolDefinition<Schema>): Tool {
  if (!TOOL_NAME.test(definition.name)) throw new Error(`invalid tool name ${definition.name}`);
  const inputSchema = inputSchemaOf(definition.input);
  return {
    kind: "tool",
    name: definition.name,
    description: definition.description,
    inputSchema,
    approval: definition.approval,
    parse(input) {
      const result = definition.input.safeParse(input);
      return result.success ? { ok: true, value: result.data } : { ok: false, error: z.prettifyError(result.error) };
    },
    run: (ctx, input) => definition.run(ctx, input as z.output<Schema>),
    ...(definition.preview ? { preview: (input: unknown) => definition.preview!(input as z.output<Schema>) } : {}),
  };
}

export interface AgentLimits {
  /** Model calls per question. */
  steps: number;
  /** Questions per asker per hour; scheduled runs count against their creator. */
  questionsPerHour: number;
  /** Tokens (input and output) one question may use across all its model calls. */
  maxTokens: number;
  /** Rows of a tool result the model sees. Default 200. */
  resultRows?: number;
  /** Bytes of a tool result the model sees. Default 16 KiB. */
  resultBytes?: number;
}

/** Who may talk to the agent on one chat platform, in the platform's own ids. */
export interface PlatformAccess {
  /** Leave it out for a platform without workspaces. */
  workspace?: string;
  /** Channels, groups or private chats. */
  channels: string[];
  /** Leave out or empty to let anyone in the listed channels in. */
  roles?: string[];
}

export interface AgentDefinition {
  name: string;
  /** The system prompt: a string is fixed in code; an `EditablePrompt` can be changed through the admin API. */
  prompt: string | EditablePrompt;
  /**
   * Who may talk to the agent, in the channel's own ids: the workspace (a Discord server, a Slack team),
   * its channels and member roles. Leave `roles` out or empty to let anyone in the listed channels in.
   *
   * These are the ids of the host's first channel. `platforms` holds the further ones, by channel name. Everywhere
   * else (triggers, schedules, tools, the admin API) their ids carry that name: `zalo:123` for `platforms.zalo`'s `123`.
   */
  access: { workspace: string; channels: string[]; roles?: string[]; platforms?: Record<string, PlatformAccess> };
  tools: Array<Tool | Toolkit>;
  policy: {
    limits: AgentLimits;
    /** Minutes a `confirm` tool call waits for Confirm. Default 15. */
    confirmMinutes?: number;
  };
  schedules?: ScheduleSettings;
  /** What the agent does when something happens, on top of its prompt. Runs at set times are `schedules`. */
  triggers?: TriggerDefinition[];
  /** Lets admins add remote MCP servers through the admin API. Leave it out to keep the servers to those in `tools`. */
  mcp?: McpSettings;
  audit: { retentionDays: number };
}

export interface McpSettings {
  /** The only hosts an added server may be on, such as "mcp.example.com" (with the port unless it is 443). */
  hosts: string[];
}

/** The one rule for which hosts added MCP servers may use: checked on saving and again on every request. */
export function mcpHostAllowed(settings: McpSettings | undefined, host: string): boolean {
  return settings !== undefined && settings.hosts.includes(host);
}

function mcpProblems(settings: McpSettings | undefined): string[] {
  if (!settings) return [];
  if (!settings.hosts.length) return ["mcp.hosts is empty"];
  // A name with a letter in its last part: no address, no "localhost", no wildcard.
  const isHost = (host: string) => /^([a-z0-9-]+\.)+[a-z0-9-]*[a-z][a-z0-9-]*(:\d+)?$/.test(host) && URL.canParse(`https://${host}`) && new URL(`https://${host}`).host === host;
  return settings.hosts.filter((host) => !isHost(host)).map((host) => `mcp.hosts: ${host} must be a plain host name, such as mcp.example.com`);
}

/**
 * Instructions and tools for one kind of event, as a schedule has for a time. The run gets the agent's prompt
 * first, then the trigger's. While a trigger is paused, the agent is silent in its channels. A channel no trigger covers is answered with the agent's prompt and all its tools.
 */
export interface TriggerDefinition {
  /** Stable key: saved versions of the prompt belong to it. */
  key: string;
  name: string;
  /** `message`: someone mentions the agent, replies to it or writes in one of its threads. */
  on: "message";
  /** Listed channels it covers; threads under them follow. Default all. One trigger per channel. */
  channels?: string[];
  /** A string is fixed in code; an `EditablePrompt` can be changed through the admin API. */
  prompt: string | EditablePrompt;
  /** The only tools a run may use. */
  tools: string[];
}

/** A schedule kept in code: the runtime creates, updates and removes it to match on every deploy. */
export interface ScheduleDefinition {
  /** Stable key; the schedule's id is `code:<key>`. */
  key: string;
  name: string;
  /** Five-field cron, such as "0 9 * * 1" for Mondays at 09:00. */
  cron: string;
  /** IANA zone; defaults to `schedules.timezone`. */
  timezone?: string;
  /** A listed channel the runs post in. */
  channel: string;
  prompt: string;
  /** Tools a run may use, from `schedules.tools`. */
  tools: string[];
  /** Post nothing when there is nothing to report. Default false. */
  quiet?: boolean;
}

export interface ScheduleSettings {
  enabled: boolean;
  /** The only tools a scheduled run may use. Runs not made in chat also drop `confirm` tools: nobody is there to click. */
  tools: string[];
  /** Offer `schedule_create`, `schedule_list` and `schedule_cancel` in chat. Default true. */
  chat?: boolean;
  /** Default zone for cron schedules. Default "UTC". */
  timezone?: string;
  /** Shortest gap between runs of an API or code schedule, in minutes. Default 60; chat schedules stay hourly. */
  minIntervalMinutes?: number;
  /** Runs per day shared by all API and code schedules (chat runs count against their creator). Default 24. */
  maxRunsPerDay?: number;
  /** Schedules kept in code. */
  definitions?: ScheduleDefinition[];
}

export const DEFAULT_SCHEDULE_TIMEZONE = "UTC";
export const DEFAULT_MIN_INTERVAL_MINUTES = 60;
export const DEFAULT_MAX_RUNS_PER_DAY = 24;
const KEY = /^[a-z0-9][a-z0-9-]{0,47}$/;

function scheduleProblems(definition: AgentDefinition): string[] {
  const settings = definition.schedules;
  if (!settings) return [];
  const problems: string[] = [];
  const zone = settings.timezone ?? DEFAULT_SCHEDULE_TIMEZONE;
  if (!isTimeZone(zone)) problems.push(`schedules.timezone ${zone} is not a time zone`);
  const minInterval = settings.minIntervalMinutes ?? DEFAULT_MIN_INTERVAL_MINUTES;
  if (!Number.isInteger(minInterval) || minInterval < 1) problems.push("schedules.minIntervalMinutes must be a positive integer");
  if (settings.maxRunsPerDay !== undefined && (!Number.isInteger(settings.maxRunsPerDay) || settings.maxRunsPerDay < 1)) {
    problems.push("schedules.maxRunsPerDay must be a positive integer");
  }
  const keys = new Set<string>();
  for (const d of settings.definitions ?? []) {
    const where = `schedule ${d.key}`;
    if (!KEY.test(d.key)) problems.push(`${where}: key must be lowercase letters, digits and dashes`);
    if (keys.has(d.key)) problems.push(`${where} is listed twice`);
    keys.add(d.key);
    if (!d.name.trim()) problems.push(`${where}: name is empty`);
    if (!d.prompt.trim()) problems.push(`${where}: prompt is empty`);
    if (!definition.access.channels.includes(d.channel)) problems.push(`${where}: channel ${d.channel} is not in access.channels`);
    if (!d.tools.length) problems.push(`${where}: tools is empty`);
    for (const tool of d.tools) if (!settings.tools.includes(tool)) problems.push(`${where}: tool ${tool} is not in schedules.tools`);
    const tz = d.timezone ?? zone;
    if (!isTimeZone(tz)) {
      problems.push(`${where}: ${tz} is not a time zone`);
      continue;
    }
    try {
      const gap = shortestGapMinutes(parseCron(d.cron), tz, Date.UTC(2026, 0, 1));
      if (gap < minInterval) problems.push(`${where}: runs ${gap} minutes apart, under schedules.minIntervalMinutes (${minInterval})`);
    } catch (error) {
      if (!(error instanceof CronError)) throw error;
      problems.push(`${where}: ${error.message}`);
    }
  }
  return problems;
}

function promptProblems(prompt: string | EditablePrompt, where = ""): string[] {
  return (typeof prompt === "string" ? prompt : prompt.default).trim() ? [] : [`${where}prompt is empty`];
}

function triggerProblems(definition: AgentDefinition): string[] {
  const problems: string[] = [];
  const keys = new Set<string>();
  const covered = new Set<string>();
  // A toolkit's tools, and the schedule tools, are only known at run time.
  const chatSchedules = definition.schedules?.enabled === true && definition.schedules.chat !== false;
  const names = chatSchedules || definition.tools.some((tool) => tool.kind === "toolkit") ? undefined : new Set(definition.tools.map((tool) => tool.name));
  for (const trigger of definition.triggers ?? []) {
    const where = `trigger ${trigger.key}`;
    if (!KEY.test(trigger.key)) problems.push(`${where}: key must be lowercase letters, digits and dashes`);
    if (keys.has(trigger.key)) problems.push(`${where} is listed twice`);
    keys.add(trigger.key);
    if (!trigger.name.trim()) problems.push(`${where}: name is empty`);
    problems.push(...promptProblems(trigger.prompt, `${where}: `));
    if (trigger.channels && !trigger.channels.length) problems.push(`${where}: channels is empty`);
    for (const channel of trigger.channels ?? definition.access.channels) {
      if (!definition.access.channels.includes(channel)) problems.push(`${where}: channel ${channel} is not in access.channels`);
      else if (covered.has(channel)) problems.push(`${where}: channel ${channel} already has a ${trigger.on} trigger`);
      covered.add(channel);
    }
    if (!trigger.tools.length) problems.push(`${where}: tools is empty`);
    if (names) for (const tool of trigger.tools) if (!names.has(tool)) problems.push(`${where}: tool ${tool} is not one of the agent's tools`);
  }
  return problems;
}

export interface Agent extends Readonly<Omit<AgentDefinition, "access">> {
  readonly kind: "agent";
  /**
   * As defined, with `roles` always present: empty means no role check. `channels` lists every channel the agent
   * answers in, those of `platforms` with their prefix.
   */
  readonly access: {
    readonly workspace: string;
    readonly channels: string[];
    readonly roles: string[];
    readonly platforms: Readonly<Record<string, PlatformAccess>>;
  };
}

const AGENT_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const CHANNEL_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
const PLATFORM = /^[a-z][a-z0-9-]{0,19}$/;

function platformProblems(platforms: Record<string, PlatformAccess>): string[] {
  const problems: string[] = [];
  for (const [name, { workspace, channels, roles }] of Object.entries(platforms)) {
    const where = `access.platforms.${name}`;
    if (!PLATFORM.test(name)) problems.push(`${where}: the name must be lowercase letters, digits and dashes`);
    if (workspace !== undefined && !CHANNEL_ID.test(workspace)) problems.push(`${where}.workspace must be an id`);
    if (!channels.length) problems.push(`${where}.channels is empty`);
    for (const id of channels) if (!id || !CHANNEL_ID.test(platformId(name, id))) problems.push(`${where}: ${id} is not an id`);
    for (const id of roles ?? []) if (!CHANNEL_ID.test(id)) problems.push(`${where}: ${id} is not an id`);
  }
  return problems;
}

export function defineAgent(given: AgentDefinition): Agent {
  const problems: string[] = [];
  const platforms = given.access.platforms ?? {};
  const further = Object.entries(platforms).flatMap(([name, { channels }]) => channels.map((id) => platformId(name, id)));
  // A Set, because `given` can be an agent whose channels already hold these.
  const definition = { ...given, access: { ...given.access, channels: [...new Set([...given.access.channels, ...further])] } };
  if (!AGENT_NAME.test(definition.name)) problems.push("name must be lowercase letters, digits and dashes");
  problems.push(...promptProblems(definition.prompt));
  if (!CHANNEL_ID.test(definition.access.workspace)) problems.push("access.workspace must be an id");
  if (!given.access.channels.length) problems.push("access.channels is empty");
  problems.push(...platformProblems(platforms));
  for (const id of [...given.access.channels, ...(definition.access.roles ?? [])]) {
    if (!CHANNEL_ID.test(id)) problems.push(`${id} is not an id`);
  }
  const { limits } = definition.policy;
  for (const key of ["steps", "questionsPerHour", "maxTokens"] as const) {
    if (!Number.isInteger(limits[key]) || limits[key] <= 0) problems.push(`policy.limits.${key} must be a positive integer`);
  }
  if (!(definition.audit.retentionDays > 0)) problems.push("audit.retentionDays must be positive");
  const names = new Set<string>();
  for (const tool of definition.tools) {
    if (tool.kind !== "tool") continue;
    if (names.has(tool.name)) problems.push(`tool ${tool.name} is listed twice`);
    names.add(tool.name);
  }
  problems.push(...scheduleProblems(definition), ...triggerProblems(definition), ...mcpProblems(definition.mcp));
  if (problems.length) throw new Error(`defineAgent(${definition.name}): ${problems.join("; ")}`);
  return Object.freeze({
    ...definition,
    kind: "agent" as const,
    access: Object.freeze({ ...definition.access, roles: [...(definition.access.roles ?? [])], platforms }),
    schedules: definition.schedules ?? { enabled: false, tools: [] },
  });
}
