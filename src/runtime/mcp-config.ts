import type { Approval } from "./define.js";
import { ScheduleError } from "./schedule-service.js";

const MAX_SERVERS = 20;
const MAX_TOOLS = 100;
const MAX_HEADERS = 10;
// No underscore: the first one in a tool's name then always ends the server's.
const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,31}$/;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const RESERVED_HEADER = /^(accept|connection|content-.*|cookie|expect|host|mcp-.*|origin|te|trailer|transfer-encoding|upgrade)$/i;
const PLACEHOLDER = /\$\{([A-Z][A-Z0-9_]{0,63})\}/g;

/** An `mcpServers` block, as people paste it and as the API shows it. */
export interface McpServersJson {
  mcpServers: Record<string, McpServerJson>;
}

export interface McpServerJson {
  type: "http";
  url: string;
  /** Values hold `${NAME}` in place of each token. */
  headers?: Record<string, string>;
  disabled?: boolean;
  /** The tools that are on; every other tool of the server is off. */
  tools?: Record<string, Approval>;
}

/** A tool that is on. It stays on while the server describes it as it was when someone reviewed it. */
export interface McpToolGrant {
  approval: Approval;
  /** Of the description and input schema that were reviewed; null when nobody has seen them yet. */
  fingerprint: string | null;
  /** The reviewed description, to show next to a changed one. */
  description: string | null;
}

export interface McpServerConfig {
  url: string;
  headers: Map<string, string>;
  disabled: boolean;
  tools: Map<string, McpToolGrant>;
}

export type McpConfig = Map<string, McpServerConfig>;

/** `service://<name>/<path>`: a private service bound to the agent's host, such as an MCP container. */
const SERVICE = "service:";

/** The name of the private service a server is, or undefined for a public one. */
export function serviceOf(server: McpServerConfig): string | undefined {
  const url = new URL(server.url);
  return url.protocol === SERVICE ? url.host : undefined;
}

/** Who gets a server's tokens. A private service never shares one with a public host of the same name. */
export function hostOf(server: McpServerConfig): string {
  const { protocol, host } = new URL(server.url);
  return protocol === SERVICE ? `${SERVICE}//${host}` : host;
}

/** A public name with a letter in its last part: no address, no "localhost", no name of a private network. */
export function isPublicHost(host: string): boolean {
  const name = host.replace(/:\d+$/, "");
  return /^([a-z0-9-]+\.)+[a-z0-9-]*[a-z][a-z0-9-]*$/.test(name) && !/\.(localhost|local|internal|intranet|lan|home|corp|arpa)$/.test(name);
}

/** The tokens a server's headers need, by name. */
export function secretNames(server: McpServerConfig): string[] {
  return [...new Set([...server.headers.values()].flatMap((value) => [...value.matchAll(PLACEHOLDER)].map((match) => match[1]!)))];
}

export function fillHeaders(server: McpServerConfig, values: Map<string, string>): Record<string, string> {
  return Object.fromEntries([...server.headers].map(([name, value]) => [name, value.replace(PLACEHOLDER, (_, secret: string) => values.get(secret) ?? "")]));
}

type Fields = Record<string, string>;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function urlProblem(value: unknown, services: string[]): string | undefined {
  if (typeof value !== "string" || !URL.canParse(value)) return "enter an address such as https://mcp.example.com/mcp";
  const url = new URL(value);
  if (url.username || url.password) return "the address cannot hold a user name or password";
  if (url.search || url.hash) return "the address cannot have a part after ? or #; send a token in a header";
  if (url.protocol === SERVICE) {
    if (services.includes(url.host)) return undefined;
    return services.length ? `the agent has no private service named ${url.host}; it has ${services.join(", ")}` : "the agent has no private services";
  }
  if (url.protocol !== "https:") return "the address must start with https://";
  if (!isPublicHost(url.host)) return `${url.host} is not a public host name`;
  return undefined;
}

/** What is wrong with a header. It never repeats the value, which may be a token pasted by mistake. */
function headerProblem(name: string, value: unknown): string | undefined {
  if (!HEADER_NAME.test(name)) return "is not a header name";
  if (RESERVED_HEADER.test(name)) return "cannot be set here";
  if (typeof value !== "string" || !/^[\x20-\x7e]{1,500}$/.test(value)) return "must be a line of plain text";
  const rest = value.replace(PLACEHOLDER, "");
  if (rest === value || rest.includes("${")) return "write a name such as ${DOCS_TOKEN} in place of the token, and enter the token separately";
  return undefined;
}

function parseServer(name: string, value: unknown, services: string[], fields: Fields): McpServerConfig | undefined {
  const at = `mcpServers.${name}`;
  const before = Object.keys(fields).length;
  const fail = (path: string, message: string) => void (fields[path ? `${at}.${path}` : at] ??= message);
  if (!SERVER_NAME.test(name)) fail("", "a name has letters, digits and dashes, 32 at most");
  if (!isRecord(value)) return fail("", "must be an object"), undefined;
  if ("command" in value) return fail("", "starts a local command, which is not supported; only servers at an https or service address are"), undefined;
  for (const key of Object.keys(value)) {
    if (!["type", "url", "headers", "disabled", "tools"].includes(key)) fail(key, "is not a known field; use type, url, headers, disabled and tools");
  }
  if (value.type !== undefined && value.type !== "http" && value.type !== "streamable-http") fail("type", 'must be "http" (Streamable HTTP)');
  if (value.disabled !== undefined && typeof value.disabled !== "boolean") fail("disabled", "must be true or false");
  const url = urlProblem(value.url, services);
  if (url) fail("url", url);

  const headers = new Map<string, string>();
  if (value.headers !== undefined && !isRecord(value.headers)) fail("headers", "must be an object of header names and values");
  else {
    const entries = Object.entries(value.headers ?? {});
    if (entries.length > MAX_HEADERS) fail("headers", `at most ${MAX_HEADERS} headers`);
    if (new Set(entries.map(([header]) => header.toLowerCase())).size < entries.length) fail("headers", "a header is listed twice");
    for (const [header, text] of entries) {
      const problem = headerProblem(header, text);
      if (problem) fail(`headers.${header.slice(0, 64)}`, problem);
      else headers.set(header, text as string);
    }
  }

  const tools: McpServerConfig["tools"] = new Map();
  if (value.tools !== undefined && !isRecord(value.tools)) fail("tools", 'must be an object of tool names, each "auto" or "confirm"');
  else {
    const entries = Object.entries(value.tools ?? {});
    if (entries.length > MAX_TOOLS) fail("tools", `at most ${MAX_TOOLS} tools`);
    for (const [tool, approval] of entries) {
      if (approval !== "auto" && approval !== "confirm") fail(`tools.${tool.slice(0, 128)}`, 'must be "auto" or "confirm"');
      else tools.set(tool, { approval, fingerprint: null, description: null });
    }
  }
  if (Object.keys(fields).length > before) return undefined;
  return { url: new URL(value.url as string).href, headers, disabled: value.disabled === true, tools };
}

/** Reads an `mcpServers` block that someone wrote; throws with the problems by field. `services` are the private ones it may name. */
export function parseMcpServers(input: unknown, services: string[]): McpConfig {
  const fields: Fields = {};
  const config: McpConfig = new Map();
  const block = isRecord(input) ? input.mcpServers : undefined;
  if (!isRecord(block)) fields.mcpServers = 'must be an object of servers by name: { "mcpServers": { "docs": { … } } }';
  else {
    if (Object.keys(input as object).length > 1) fields.config = "may hold only mcpServers";
    const entries = Object.entries(block);
    if (entries.length > MAX_SERVERS) fields.mcpServers = `at most ${MAX_SERVERS} servers`;
    for (const [name, value] of entries) {
      const server = parseServer(name, value, services, fields);
      if (server) config.set(name, server);
    }
  }
  if (Object.keys(fields).length) throw new ScheduleError("invalid", "the servers are not valid", fields);
  return config;
}

export function toJson(config: McpConfig): McpServersJson {
  const servers = [...config].map(([name, server]): [string, McpServerJson] => [
    name,
    {
      type: "http",
      url: server.url,
      ...(server.headers.size ? { headers: Object.fromEntries(server.headers) } : {}),
      ...(server.disabled ? { disabled: true } : {}),
      ...(server.tools.size ? { tools: Object.fromEntries([...server.tools].map(([tool, { approval }]) => [tool, approval])) } : {}),
    },
  ]);
  return { mcpServers: Object.fromEntries(servers) };
}

/** For the store: `toJson` with what was reviewed. */
export function serialize(config: McpConfig): string {
  return JSON.stringify([...config].map(([name, server]) => ({ name, ...server, headers: [...server.headers], tools: [...server.tools] })));
}

export function deserialize(text: string | undefined): McpConfig {
  type Row = { name: string; url: string; disabled: boolean; headers: [string, string][]; tools: [string, McpToolGrant][] };
  const rows = JSON.parse(text ?? "[]") as Row[];
  return new Map(rows.map(({ name, url, disabled, headers, tools }) => [name, { url, disabled, headers: new Map(headers), tools: new Map(tools) }]));
}
