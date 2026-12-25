import { z } from "zod";
import type { JsonSchema } from "../models/types.js";
import type { Scheduler } from "../ports.js";
import type { AgentStore, AuditKind, ScheduleSource, ToolSettings, ToolSettingsVersion } from "../store-sql/index.js";
import type { Approval, Tool } from "./define.js";
import { parseInput } from "./input.js";
import { ScheduleError } from "./schedule-service.js";
import { SCHEDULE_TOOL_NAMES } from "./schedules.js";

/** The longest description a tool can be given; MCP tools are cut to the same length. */
export const MAX_TOOL_DESCRIPTION = 1024;
const HISTORY_MAX = 50;

const toolInput = z
  .object({
    /** `false` turns the tool off; `true` and `null` leave it on, as in code. */
    enabled: z.boolean().nullable(),
    /** `confirm` adds Confirm; `null` follows the code. Confirm that the code requires cannot be removed. */
    approval: z.enum(["auto", "confirm"]).nullable(),
    /** What the model reads instead of the description in code; `null` follows the code. */
    description: z.string().trim().min(1).max(MAX_TOOL_DESCRIPTION).nullable(),
    /** The version this edit started from, so that it cannot overwrite someone else's. */
    version: z.number().int().min(0),
  })
  .strict();

export type ToolInput = z.input<typeof toolInput>;

/** The tools the agent's code defines, as they loaded. */
export interface ToolCatalog {
  tools: { tool: Tool; toolkit: string | null; mcpServer: string | null }[];
  errors: ToolkitError[];
}

export interface ToolkitError {
  toolkit: string;
  error: string;
}

export interface ResolvedTool {
  /** The tool with its saved settings applied. */
  tool: Tool;
  /** The tool as the code defines it. */
  code: Tool;
  enabled: boolean;
  toolkit: string | null;
  mcpServer: string | null;
  builtIn: boolean;
  saved: ToolSettingsVersion | undefined;
}

export interface ToolView {
  name: string;
  description: string;
  codeDescription: string;
  enabled: boolean;
  approval: Approval;
  /** `confirm` cannot be removed here. */
  codeApproval: Approval;
  /** What is saved here; null where the tool follows the code. */
  saved: ToolSettings;
  /** 0 until the tool is first changed. */
  version: number;
  updatedAt: string | null;
  updatedBy: string | null;
  inputSchema: JsonSchema;
  /** The toolkit it came from; null for a tool the agent's code lists itself. */
  toolkit: string | null;
  /** The MCP server in code that it came from. */
  mcpServer: string | null;
  /** One of the SDK's own tools, such as `schedule_create`. */
  builtIn: boolean;
  usedBy: {
    schedules: { id: string; name: string; source: ScheduleSource }[];
    /** The system prompt names the tool. */
    prompt: boolean;
  };
}

/** Settings saved for a name that no tool has now. */
export interface UnusedToolSettings extends ToolSettings {
  name: string;
  version: number;
  updatedAt: string;
  updatedBy: string;
}

export interface ToolsView {
  tools: ToolView[];
  unused: UnusedToolSettings[];
  /** Toolkits that did not load, whose tools are missing from `tools`. */
  errors: ToolkitError[];
  maxDescription: number;
}

export interface ToolVersionView extends ToolSettings {
  version: number;
  createdAt: string;
  createdBy: string;
}

export interface ToolService {
  /** Every tool in code with its settings as saved now, whether or not it is on. */
  resolve(): Promise<ResolvedTool[]>;
  list(): Promise<ToolsView>;
  /** Saves a tool's settings; nulls for a name no tool has removes what was saved for it. */
  update(name: string, input: unknown, actor: string): Promise<ToolsView>;
  /** Saved versions, newest first. */
  history(name: string): Promise<ToolVersionView[]>;
}

export interface ToolServiceDeps {
  store: AgentStore;
  clock: Scheduler;
  catalog(): Promise<ToolCatalog>;
  /** The SDK's own tools, given the names of the tools that are on. */
  builtIn(usable: Set<string>): Tool[];
  prompt(): Promise<string>;
  audit(kind: AuditKind, actorId: string | null, channelId: string | null, data: Record<string, unknown>): Promise<void>;
}

const iso = (ms: number) => new Date(ms).toISOString();
const FOLLOW_CODE: ToolSettings = { enabled: null, approval: null, description: null };
const settingsOf = (saved: ToolSettings | undefined): ToolSettings =>
  saved ? { enabled: saved.enabled, approval: saved.approval, description: saved.description } : FOLLOW_CODE;
const followsCode = (settings: ToolSettings) => settings.enabled === null && settings.approval === null && settings.description === null;

/** Settings can only restrict: Confirm is needed when either the code or the settings ask for it. */
function withSettings(code: Tool, saved: ToolSettings | undefined): Tool {
  if (!saved) return code;
  return {
    ...code,
    description: saved.description ?? code.description,
    approval: code.approval === "auto" && saved.approval !== "confirm" ? "auto" : "confirm",
  };
}

const mentions = (text: string, name: string) => new RegExp(`(?<![A-Za-z0-9_-])${name}(?![A-Za-z0-9_-])`).test(text);

export function createToolService(deps: ToolServiceDeps): ToolService {
  const { store } = deps;

  async function load() {
    await store.migrate();
    const [catalog, versions] = await Promise.all([deps.catalog(), store.latestToolSettings()]);
    const saved = new Map(versions.map((version) => [version.tool, version]));
    const one = (code: Tool, toolkit: string | null, mcpServer: string | null, builtIn: boolean): ResolvedTool => {
      const settings = saved.get(code.name);
      return { tool: withSettings(code, settings), code, enabled: settings?.enabled !== false, toolkit, mcpServer, builtIn, saved: settings };
    };
    const own = catalog.tools.map(({ tool, toolkit, mcpServer }) => one(tool, toolkit, mcpServer, false));
    const taken = new Set(own.map(({ code }) => code.name));
    const builtIn = deps.builtIn(new Set(own.filter((t) => t.enabled).map(({ code }) => code.name)));
    const tools = [...own, ...builtIn.filter((tool) => !taken.has(tool.name)).map((tool) => one(tool, null, null, true))];
    return { tools, saved, errors: catalog.errors };
  }

  async function list(): Promise<ToolsView> {
    const { tools, saved, errors } = await load();
    const [schedules, prompt] = await Promise.all([store.allSchedules(), deps.prompt()]);
    const names = new Set(tools.map(({ code }) => code.name));
    return {
      tools: tools.map(({ tool, code, enabled, toolkit, mcpServer, builtIn, saved: settings }) => ({
        name: code.name,
        description: tool.description,
        codeDescription: code.description,
        enabled,
        approval: tool.approval,
        codeApproval: code.approval,
        saved: settingsOf(settings),
        version: settings?.version ?? 0,
        updatedAt: settings ? iso(settings.createdAt) : null,
        updatedBy: settings?.createdBy ?? null,
        inputSchema: code.inputSchema,
        toolkit,
        mcpServer,
        builtIn,
        usedBy: {
          schedules: schedules.filter((s) => s.tools.includes(code.name)).map(({ id, name, source }) => ({ id, name, source })),
          prompt: mentions(prompt, code.name),
        },
      })),
      unused: [...saved.values()]
        // `schedule_create` is left out while no tool is usable by a schedule, but still exists.
        .filter((s) => !names.has(s.tool) && !SCHEDULE_TOOL_NAMES.has(s.tool) && !followsCode(s))
        .map((s) => ({ name: s.tool, ...settingsOf(s), version: s.version, updatedAt: iso(s.createdAt), updatedBy: s.createdBy })),
      errors,
      maxDescription: MAX_TOOL_DESCRIPTION,
    };
  }

  return {
    list,

    async resolve() {
      return (await load()).tools;
    },

    async update(name, input, actor) {
      const { version, ...value } = parseInput(toolInput, input);
      const { tools, saved, errors } = await load();
      const before = saved.get(name);
      const found = tools.find(({ code }) => code.name === name);
      const settings: ToolSettings = {
        enabled: value.enabled === false ? false : null,
        approval: value.approval === "confirm" ? "confirm" : null,
        description: value.description === found?.code.description.trim() ? null : value.description,
      };
      if (!found) {
        if (!before || !followsCode(settings)) throw new ScheduleError("not_found", `no tool ${name}`);
        if (errors.length) throw new ScheduleError("conflict", "some toolkits did not load, so this tool may still exist; try again when they do");
      }
      if (found?.code.approval === "confirm" && value.approval === "auto") {
        throw new ScheduleError("invalid", "the request is not valid", { approval: "the agent's code requires Confirm for this tool" });
      }
      if (!(await store.saveToolSettings(name, { ...settings, createdAt: deps.clock.now(), createdBy: actor }, version))) {
        throw new ScheduleError("conflict", "the tool was changed after you opened it");
      }
      const old = settingsOf(before);
      const changed = (["enabled", "approval", "description"] as const).filter((key) => settings[key] !== old[key]);
      await deps.audit("tool_change", actor, null, { tool: name, version: version + 1, changed, enabled: settings.enabled !== false, approval: settings.approval ?? "code" });
      return list();
    },

    async history(name) {
      await store.migrate();
      return (await store.toolSettings(name, HISTORY_MAX)).map((saved) => ({
        ...settingsOf(saved),
        version: saved.version,
        createdAt: iso(saved.createdAt),
        createdBy: saved.createdBy,
      }));
    },
  };
}
