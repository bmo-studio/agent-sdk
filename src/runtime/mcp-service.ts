import { z } from "zod";
import type { JsonSchema } from "../models/types.js";
import type { Outbound, Scheduler } from "../ports.js";
import type { AgentStore, AuditKind, McpConfigVersion, McpSecret } from "../store-sql/index.js";
import { objectCheck, objectSchema, TOOL_NAME, type McpToolInfo } from "../toolkits/mcp-client/index.js";
import { RemoteMcpClient } from "../toolkits/mcp-client/remote.js";
import { mcpHostAllowed, type Agent, type Approval, type Tool } from "./define.js";
import { parseInput } from "./input.js";
import { deserialize, fillHeaders, hostOf, parseMcpServers, secretNames, serialize, toJson, type McpConfig, type McpServerConfig, type McpServersJson, type McpToolGrant } from "./mcp-config.js";
import { ScheduleError } from "./schedule-service.js";
import { SCHEDULE_TOOL_NAMES } from "./schedules.js";
import { MAX_TOOL_DESCRIPTION, type ToolsView } from "./tool-service.js";
import { createVault, MIN_ENCRYPTION_KEY } from "./vault.js";

/** How long a server's tool list is used before it is asked again: the longest a changed tool stays on unreviewed. */
export const MCP_LIST_TTL_MS = 5 * 60_000;
/** How long a server that failed is left alone, so that it does not slow every answer. */
export const MCP_RETRY_MS = 60_000;
const MAX_LISTED = 500;
const NO_KEY = `this agent has no encryption key, so it cannot store tokens; set one of at least ${MIN_ENCRYPTION_KEY} random characters (on Cloudflare, the AGENT_ENCRYPTION_KEY secret)`;

const secretValue = z
  .string()
  .trim()
  .regex(/^[\x21-\x7e]*$/, "a token is one line of plain characters without spaces")
  // A shorter one could not be told apart from ordinary text when it is removed from a server's answers.
  .min(8, "a token has at least 8 characters")
  .max(4096);

const mcpInput = z
  .object({
    /** An `mcpServers` block: every server added here, not only the changed ones. */
    config: z.unknown(),
    /** New token values, by server and by the name used in its headers. They are stored encrypted and never returned. */
    secrets: z.record(z.string(), z.record(z.string(), secretValue)).default({}),
    /** Fingerprints of the tools the person has just read, by server and tool: turns those tools on as described then. */
    reviewed: z.record(z.string(), z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/))).default({}),
    /** The version this edit started from, so that it cannot overwrite someone else's. */
    version: z.number().int().min(0),
  })
  .strict();

export type McpInput = Omit<z.input<typeof mcpInput>, "config"> & { config: McpServersJson };

/**
 * `changed`: the server describes the tool differently than when it was reviewed, or nobody has reviewed it, so it is off.
 * `unavailable`: the server is off or not connected. `gone`: the server no longer has it. `unusable`: see `problem`.
 */
export type McpToolState = "on" | "off" | "changed" | "unavailable" | "gone" | "unusable";

export interface McpToolView {
  /** The server's own name for it. */
  name: string;
  /** The name the agent sees. */
  toolName: string;
  description: string;
  inputSchema: JsonSchema;
  state: McpToolState;
  approval: Approval;
  /** Send it back as `reviewed` to turn the tool on; null for a server in code. */
  fingerprint: string | null;
  /** The description that was reviewed, when the tool has changed since. */
  reviewedDescription: string | null;
  problem: string | null;
}

export interface McpServerView {
  name: string;
  /** `code` servers are defined in the agent's code: their tools are changed with `PUT /tools/:name`. */
  source: "admin" | "code";
  url: string | null;
  status: "connected" | "failed" | "off";
  error: string | null;
  /** Names and dates only. */
  secrets: { name: string; savedAt: string | null; savedBy: string | null }[];
  tools: McpToolView[];
}

export interface McpView {
  /** The code approves hosts, so servers can be added here. */
  editable: boolean;
  hosts: string[];
  canStoreTokens: boolean;
  config: McpServersJson;
  version: number;
  updatedAt: string | null;
  updatedBy: string | null;
  servers: McpServerView[];
}

export interface McpChange {
  server: string;
  changes: string[];
}

export interface McpPreview {
  changes: McpChange[];
  /** Tools that saving turns on, as the server describes them now. */
  review: { server: string; tool: McpToolView }[];
  /** What to save as `reviewed` once the person has read `review`. */
  reviewed: Record<string, Record<string, string>>;
  warnings: string[];
}

export interface McpService {
  /** The tools that are on, of the servers added here. A server that fails is left out. */
  tools(): Promise<Tool[]>;
  /** `fresh` asks every server again instead of using what it said lately. */
  list(options?: { fresh?: boolean }): Promise<McpView>;
  /** What `save` would change. It connects to the servers it touches and saves nothing. */
  preview(input: unknown): Promise<McpPreview>;
  save(input: unknown, actor: string): Promise<McpView>;
}

export interface McpServiceDeps {
  agent: Agent;
  store: AgentStore;
  clock: Scheduler;
  outbound: Outbound | undefined;
  encryptionKey: string | undefined;
  codeTools(): Promise<ToolsView>;
  /** The names of the tools in code, which an added server cannot take over. */
  codeNames(): Promise<string[]>;
  audit(kind: AuditKind, actorId: string | null, channelId: string | null, data: Record<string, unknown>): Promise<void>;
  log(line: string): void;
}

interface ListedTool {
  info: McpToolInfo;
  fingerprint: string;
}

type Listing = { client: RemoteMcpClient; tools: ListedTool[] } | { error: string };

const iso = (ms: number) => new Date(ms).toISOString();
const describe = (info: McpToolInfo) => (info.description || info.name).slice(0, MAX_TOOL_DESCRIPTION);
const calls = (approval: Approval) => (approval === "auto" ? "runs at once" : "asks first");

/** JSON with sorted keys, so that a server that only reorders its schema has not changed it. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value !== "object" || value === null) return JSON.stringify(value) ?? "null";
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
}

async function fingerprintOf(info: McpToolInfo): Promise<string> {
  const text = canonical([info.description ?? "", info.inputSchema ?? null]);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const own = <T>(record: Record<string, T> | undefined, key: string): T | undefined => (record && Object.hasOwn(record, key) ? record[key] : undefined);

function diff(before: McpConfig, after: McpConfig, secrets: Record<string, Record<string, string>>): McpChange[] {
  const changes: McpChange[] = [];
  for (const [name] of before) if (!after.has(name)) changes.push({ server: name, changes: ["Removed, with its saved tokens"] });
  for (const [name, next] of after) {
    const old = before.get(name);
    const lines: string[] = [];
    if (!old) lines.push(`Added at ${next.url}`);
    else if (old.url !== next.url) lines.push(`Address changed from ${old.url} to ${next.url}`);
    if (old && JSON.stringify([...old.headers].sort()) !== JSON.stringify([...next.headers].sort())) lines.push("Headers changed");
    if (next.disabled !== (old?.disabled ?? false)) lines.push(next.disabled ? "Turned off" : "Turned on");
    for (const secret of Object.keys(own(secrets, name) ?? {})) lines.push(`New value for ${secret}`);
    for (const [tool, { approval, fingerprint }] of next.tools) {
      const was = old?.tools.get(tool);
      if (!was) lines.push(`${tool} turned on, ${calls(approval)}`);
      else if (was.approval !== approval) lines.push(`${tool} now ${calls(approval)}`);
      if (was && fingerprint && was.fingerprint !== fingerprint) lines.push(`${tool} approved as the server describes it now`);
    }
    for (const [tool] of old?.tools ?? []) if (!next.tools.has(tool)) lines.push(`${tool} turned off`);
    if (lines.length) changes.push({ server: name, changes: lines });
  }
  return changes;
}

export function createMcpService(deps: McpServiceDeps): McpService {
  const { agent, store } = deps;
  const settings = agent.mcp;
  const vault = createVault(deps.encryptionKey, "mcp secrets");
  const now = () => deps.clock.now();
  /** By server: the last answer, kept while the server's address, headers and tokens stay the same. */
  const listings = new Map<string, { key: string; at: number; listing: Listing }>();
  const context = (server: string, name: string, host: string) => [agent.name, server, name, host];

  async function state(): Promise<{ saved: McpConfigVersion | undefined; config: McpConfig; secrets: McpSecret[] }> {
    await store.migrate();
    const [saved, secrets] = await Promise.all([store.latestMcpConfig(), store.mcpSecrets()]);
    return { saved, config: deserialize(saved?.config), secrets };
  }

  /** The token a server may use: saved for this very host. */
  const savedFor = (secrets: McpSecret[], server: string, name: string, host: string) => secrets.find((s) => s.server === server && s.name === name && s.host === host);

  async function connect(name: string, server: McpServerConfig, secrets: McpSecret[], given: Record<string, string>): Promise<Listing> {
    const host = hostOf(server);
    try {
      if (!deps.outbound) throw new Error("this host of the agent cannot reach remote servers");
      if (!mcpHostAllowed(settings, host)) throw new Error(`${host} is no longer approved in the agent's code`);
      const values = new Map<string, string>();
      for (const secret of secretNames(server)) {
        const saved = savedFor(secrets, name, secret, host);
        const value = own(given, secret) ?? (saved && (await vault?.open(saved.sealed, context(name, secret, host)).catch(() => undefined)));
        if (!value) throw new Error(saved ? `the saved ${secret} cannot be read with the agent's encryption key; enter it again` : `${secret} has no saved value; enter it`);
        values.set(secret, value);
      }
      const client = new RemoteMcpClient({ outbound: deps.outbound, host, url: server.url, headers: fillHeaders(server, values), secrets: [...values.values()] });
      const listed = (await client.listTools()).filter((info) => typeof info?.name === "string" && info.name.length <= 128).slice(0, MAX_LISTED);
      const unique = [...new Map(listed.toReversed().map((info) => [info.name, info])).values()].toReversed();
      const clean = unique.map((info) => ({ ...info, description: typeof info.description === "string" ? info.description : "" }));
      return { client, tools: await Promise.all(clean.map(async (info) => ({ info, fingerprint: await fingerprintOf(info) }))) };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  const keyOf = (name: string, server: McpServerConfig, secrets: McpSecret[]) =>
    JSON.stringify([server.url, [...server.headers], secretNames(server).map((secret) => savedFor(secrets, name, secret, hostOf(server))?.sealed)]);

  /** `since` is when the configuration was saved: what was listed before may be older than what the person reviewed. */
  async function listingOf(name: string, server: McpServerConfig, secrets: McpSecret[], since: number): Promise<Listing> {
    const key = keyOf(name, server, secrets);
    const cached = listings.get(name);
    if (cached?.key === key && cached.at >= since && now() - cached.at < ("error" in cached.listing ? MCP_RETRY_MS : MCP_LIST_TTL_MS)) return cached.listing;
    const listing = await connect(name, server, secrets, {});
    listings.set(name, { key, at: now(), listing });
    if ("error" in listing) {
      deps.log(`MCP server ${name} did not connect: ${listing.error}`);
      await deps.audit("error", null, null, { mcp: name, error: listing.error });
    }
    return listing;
  }

  function toolView(server: string, { info, fingerprint }: ListedTool, grant: McpToolGrant | undefined, taken: Set<string>): McpToolView {
    const toolName = `${server}_${info.name}`;
    const problem = !TOOL_NAME.test(toolName)
      ? "Its name has characters the model cannot use, or is too long."
      : taken.has(toolName)
        ? "The agent already has a tool with this name in its code."
        : null;
    const same = grant?.fingerprint === fingerprint;
    return {
      name: info.name,
      toolName,
      description: describe(info),
      inputSchema: objectSchema(info),
      state: problem ? "unusable" : !grant ? "off" : same ? "on" : "changed",
      approval: grant?.approval ?? "confirm",
      fingerprint,
      reviewedDescription: grant && !same ? grant.description : null,
      problem,
    };
  }

  /** A server's tools: those it lists, then those that are on here but that it does not list. */
  function toolViews(name: string, server: McpServerConfig, listing: Listing | undefined, taken: Set<string>): McpToolView[] {
    const listed = listing && "tools" in listing ? listing.tools : undefined;
    const views = listed?.map((tool) => toolView(name, tool, server.tools.get(tool.info.name), taken)) ?? [];
    const seen = new Set(views.map((view) => view.name));
    for (const [tool, grant] of server.tools) {
      if (seen.has(tool)) continue;
      views.push({
        name: tool,
        toolName: `${name}_${tool}`,
        description: grant.description ?? "",
        inputSchema: { type: "object", properties: {} },
        state: listed ? "gone" : "unavailable",
        approval: grant.approval,
        fingerprint: null,
        reviewedDescription: null,
        problem: null,
      });
    }
    return views;
  }

  const takenNames = async () => new Set([...(await deps.codeNames()), ...SCHEDULE_TOOL_NAMES]);

  function codeServers(code: ToolsView): McpServerView[] {
    const servers = new Map<string, McpServerView>();
    for (const toolkit of agent.tools) {
      if (toolkit.kind !== "toolkit" || !toolkit.mcpService) continue;
      const name = toolkit.mcpService;
      const error = code.errors.find((e) => e.toolkit === toolkit.name)?.error ?? null;
      const tools = code.tools
        .filter((tool) => tool.toolkit === toolkit.name)
        .map((tool): McpToolView => ({
          name: tool.name,
          toolName: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          state: tool.enabled ? "on" : "off",
          approval: tool.approval,
          fingerprint: null,
          reviewedDescription: null,
          problem: null,
        }));
      servers.set(name, { name, source: "code", url: null, status: error ? "failed" : "connected", error, secrets: [], tools });
    }
    return [...servers.values()];
  }

  async function view(fresh: boolean): Promise<McpView> {
    const [{ saved, config, secrets }, code, taken] = await Promise.all([state(), deps.codeTools(), takenNames()]);
    const added = settings
      ? await Promise.all(
          [...config].map(async ([name, server]): Promise<McpServerView> => {
            const listing = server.disabled ? undefined : await listingOf(name, server, secrets, fresh ? Infinity : (saved?.createdAt ?? 0));
            const error = listing && "error" in listing ? listing.error : null;
            return {
              name,
              source: "admin",
              url: server.url,
              status: server.disabled ? "off" : error ? "failed" : "connected",
              error,
              secrets: secretNames(server).map((secret) => {
                const row = savedFor(secrets, name, secret, hostOf(server));
                return { name: secret, savedAt: row ? iso(row.createdAt) : null, savedBy: row?.createdBy ?? null };
              }),
              tools: toolViews(name, server, listing, taken),
            };
          }),
        )
      : [];
    return {
      editable: settings !== undefined,
      hosts: [...(settings?.hosts ?? [])],
      canStoreTokens: vault !== undefined,
      config: toJson(settings ? config : new Map()),
      version: saved?.version ?? 0,
      updatedAt: saved ? iso(saved.createdAt) : null,
      updatedBy: saved?.createdBy ?? null,
      servers: [...added, ...codeServers(code)],
    };
  }

  /** Reads an edit against what is saved: the new configuration, with what stays reviewed, and the tokens it brings. */
  async function readEdit(input: unknown) {
    if (!settings) throw new ScheduleError("off", "servers can be added here only when the agent's code lists the approved hosts in mcp.hosts");
    const edit = parseInput(mcpInput, input);
    const current = await state();
    if (edit.version !== (current.saved?.version ?? 0)) throw new ScheduleError("conflict", "the servers were changed after you opened them");
    const inCode = new Set(agent.tools.flatMap((tool) => (tool.kind === "toolkit" && tool.mcpService ? [tool.mcpService] : [])));
    const config = parseMcpServers(edit.config, settings, inCode);

    const fields: Record<string, string> = {};
    for (const [name, server] of config) {
      const given = own(edit.secrets, name);
      for (const secret of secretNames(server)) {
        const at = `secrets.${name}.${secret}`;
        if (own(given, secret) !== undefined) {
          if (!vault) fields[at] = NO_KEY;
        } else if (!savedFor(current.secrets, name, secret, hostOf(server))) {
          const elsewhere = current.secrets.some((s) => s.server === name && s.name === secret);
          fields[at] = elsewhere ? "enter the token again, because the server is on another host now" : "enter the token";
        }
      }
    }
    for (const [name, values] of Object.entries(edit.secrets)) {
      const used = new Set(config.has(name) ? secretNames(config.get(name)!) : []);
      for (const secret of Object.keys(values)) if (!used.has(secret)) fields[`secrets.${name}.${secret}`] = "no header of this server uses it";
    }
    if (Object.keys(fields).length) throw new ScheduleError("invalid", "the servers are not valid", fields);

    for (const [name, server] of config) {
      const old = current.config.get(name);
      const reviewed = own(edit.reviewed, name);
      for (const [tool, grant] of server.tools) {
        const before = old && hostOf(old) === hostOf(server) ? old.tools.get(tool) : undefined;
        const fingerprint = own(reviewed, tool);
        if (fingerprint) grant.fingerprint = fingerprint;
        else if (before) Object.assign(grant, { fingerprint: before.fingerprint, description: before.description });
      }
    }
    return { ...edit, current, config };
  }

  return {
    async tools() {
      if (!settings) return [];
      const { saved, config, secrets } = await state();
      const active = [...config].filter(([, server]) => !server.disabled && server.tools.size > 0);
      if (!active.length) return [];
      const taken = await takenNames();
      const found = await Promise.all(
        active.map(async ([name, server]) => {
          const listing = await listingOf(name, server, secrets, saved!.createdAt);
          if ("error" in listing) return [];
          return listing.tools.flatMap((listed): Tool[] => {
            const tool = toolView(name, listed, server.tools.get(listed.info.name), taken);
            if (tool.state !== "on") return [];
            return [
              {
                kind: "tool",
                name: tool.toolName,
                description: tool.description,
                inputSchema: tool.inputSchema,
                approval: tool.approval,
                parse: objectCheck,
                run: (_ctx, args) => listing.client.callTool(tool.name, args),
                preview: (args) => `${tool.toolName} ${JSON.stringify(args)}`,
              },
            ];
          });
        }),
      );
      return found.flat();
    },

    list: ({ fresh = false } = {}) => view(fresh),

    async preview(input) {
      const { config, current, secrets, reviewed: given } = await readEdit(input);
      const changes = diff(current.config, config, secrets);
      const taken = await takenNames();
      const review: McpPreview["review"] = [];
      const reviewed = new Map<string, Map<string, string>>();
      const warnings: string[] = [];
      const touched = new Set(changes.map((change) => change.server));
      await Promise.all(
        [...config].map(async ([name, server]) => {
          const unseen = [...server.tools].some(([, grant]) => !grant.fingerprint);
          if (server.disabled || !(unseen || own(given, name) || touched.has(name))) return;
          const listing = await connect(name, server, current.secrets, own(secrets, name) ?? {});
          if ("error" in listing) {
            warnings.push(`${name} did not connect: ${listing.error}. You can still save it; its tools stay off until it connects and someone reviews them.`);
            return;
          }
          const known = new Map(listing.tools.map((tool) => [tool.info.name, tool]));
          for (const [tool, grant] of server.tools) {
            const listed = known.get(tool);
            if (!listed) {
              warnings.push(`${name} has no tool named ${tool}.`);
              continue;
            }
            const next = toolView(name, listed, { ...grant, fingerprint: grant.fingerprint ?? listed.fingerprint }, taken);
            if (next.state === "unusable") warnings.push(`${tool} of ${name} stays off. ${next.problem}`);
            else if (next.state === "changed") warnings.push(`${name} has changed ${tool} since it was reviewed. It stays off until someone reviews it on the server's page.`);
            else if (!grant.fingerprint || own(own(given, name), tool)) {
              review.push({ server: name, tool: next });
              reviewed.set(name, (reviewed.get(name) ?? new Map<string, string>()).set(tool, listed.fingerprint));
            }
          }
        }),
      );
      const fingerprints = Object.fromEntries([...reviewed].map(([name, tools]) => [name, Object.fromEntries(tools)]));
      return { changes, review, reviewed: fingerprints, warnings: warnings.sort() };
    },

    async save(input, actor) {
      const { config, current, secrets, reviewed, version } = await readEdit(input);
      const changes = diff(current.config, config, secrets);
      const at = now();
      const sealed: McpSecret[] = [];
      for (const [server, values] of Object.entries(secrets)) {
        const host = hostOf(config.get(server)!);
        for (const [name, value] of Object.entries(values)) {
          sealed.push({ server, name, host, sealed: await vault!.seal(value, context(server, name, host)), createdAt: at, createdBy: actor });
        }
      }
      const replaced = new Set(sealed.map((s) => `${s.server} ${s.name}`));
      const rows = [...current.secrets.filter((s) => !replaced.has(`${s.server} ${s.name}`)), ...sealed];

      // Keeps what each reviewed tool said, to show next to a later change.
      await Promise.all(
        [...config].map(async ([name, server]) => {
          if (server.disabled || !own(reviewed, name)) return;
          const listing = await listingOf(name, server, rows, at);
          if ("error" in listing) return;
          for (const { info, fingerprint } of listing.tools) {
            const grant = server.tools.get(info.name);
            if (grant?.fingerprint === fingerprint) grant.description = describe(info);
          }
        }),
      );

      if (!(await store.saveMcpConfig({ config: serialize(config), createdAt: at, createdBy: actor }, version))) {
        throw new ScheduleError("conflict", "the servers were changed after you opened them");
      }
      // Tokens follow the configuration: until one is written, its server has none for the new host and is not called.
      for (const secret of sealed) await store.saveMcpSecret(secret);
      for (const { server, name } of current.secrets) {
        const now = config.get(server);
        if (!now || !secretNames(now).includes(name)) await store.deleteMcpSecret(server, name);
      }
      for (const name of listings.keys()) if (!config.has(name)) listings.delete(name);
      await deps.audit("mcp_change", actor, null, { version: version + 1, changes });
      return view(false);
    },
  };
}
