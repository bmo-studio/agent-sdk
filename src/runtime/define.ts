import { z } from "zod";
import type { JsonSchema } from "../models/types.js";
import type { Scheduler, Secrets, Services, SqlSource, Tracer } from "../ports.js";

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

export interface AgentDefinition {
  name: string;
  prompt: string;
  /**
   * Who may talk to the agent, in the channel's own ids: the workspace (a Discord server, a Slack team),
   * its channels and member roles. Leave `roles` out or empty to let anyone in the listed channels in.
   */
  access: { workspace: string; channels: string[]; roles?: string[] };
  tools: Array<Tool | Toolkit>;
  policy: {
    limits: AgentLimits;
    /** Minutes a `confirm` tool call waits for Confirm. Default 15. */
    confirmMinutes?: number;
  };
  schedules?: { enabled: boolean; tools: string[] };
  audit: { retentionDays: number };
}

export interface Agent extends Readonly<Omit<AgentDefinition, "access">> {
  readonly kind: "agent";
  /** As defined, with `roles` always present: empty means no role check. */
  readonly access: { readonly workspace: string; readonly channels: string[]; readonly roles: string[] };
}

const AGENT_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const CHANNEL_ID = /^[A-Za-z0-9_.:-]{1,64}$/;

export function defineAgent(definition: AgentDefinition): Agent {
  const problems: string[] = [];
  if (!AGENT_NAME.test(definition.name)) problems.push("name must be lowercase letters, digits and dashes");
  if (!definition.prompt.trim()) problems.push("prompt is empty");
  if (!CHANNEL_ID.test(definition.access.workspace)) problems.push("access.workspace must be an id");
  if (!definition.access.channels.length) problems.push("access.channels is empty");
  for (const id of [...definition.access.channels, ...(definition.access.roles ?? [])]) {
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
  if (problems.length) throw new Error(`defineAgent(${definition.name}): ${problems.join("; ")}`);
  return Object.freeze({
    ...definition,
    kind: "agent" as const,
    access: Object.freeze({ ...definition.access, roles: [...(definition.access.roles ?? [])] }),
    schedules: definition.schedules ?? { enabled: false, tools: [] },
  });
}
