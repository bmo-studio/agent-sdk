import type { ParseResult } from "../../runtime/define.js";
import type { JsonSchema } from "../../models/types.js";

export const MCP_PROTOCOL_VERSION = "2025-06-18";

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: JsonSchema;
}

interface RpcResponse {
  jsonrpc: "2.0";
  id?: number | string;
  result?: unknown;
  error?: { code: number; message: string };
}

export class McpError extends Error {}

function parseSse(text: string): unknown[] {
  const messages: unknown[] = [];
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n");
    if (data) {
      try {
        messages.push(JSON.parse(data));
      } catch {
        // a keep-alive or a partial event
      }
    }
  }
  return messages;
}

/** A Streamable HTTP MCP client; a subclass says how its messages reach the server. */
export abstract class McpSession {
  private sessionId?: string;
  private initialized?: Promise<void>;
  private nextId = 1;

  /** Sends one POST. `method` is the MCP method, such as `tools/call`. */
  protected abstract send(
    method: string,
    headers: Record<string, string>,
    body: string,
  ): Promise<Response>;

  private async post(message: {
    jsonrpc: "2.0";
    id?: number;
    method: string;
    params?: unknown;
  }): Promise<Response> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
    };
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
    return this.send(message.method, headers, JSON.stringify(message));
  }

  private async rpc(
    method: string,
    params: unknown,
    retried = false,
  ): Promise<unknown> {
    if (method !== "initialize") await this.initialize();
    const id = this.nextId++;
    const response = await this.post({ jsonrpc: "2.0", id, method, params });
    if (response.status === 404 && this.sessionId && !retried) {
      this.sessionId = undefined;
      this.initialized = undefined;
      return this.rpc(method, params, true);
    }
    if (!response.ok) {
      const detail = (await response.text().catch(() => ""))
        .trim()
        .slice(0, 500);
      throw new McpError(
        `MCP ${method}: HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
      );
    }
    if (method === "initialize")
      this.sessionId = response.headers.get("mcp-session-id") ?? undefined;
    const type = response.headers.get("content-type") ?? "";
    const text = await response.text();
    const messages = type.includes("text/event-stream")
      ? parseSse(text)
      : [JSON.parse(text) as unknown];
    const reply = messages
      .flat()
      .find(
        (m): m is RpcResponse =>
          typeof m === "object" && m !== null && (m as RpcResponse).id === id,
      );
    if (!reply) throw new McpError(`MCP ${method}: no response`);
    if (reply.error)
      throw new McpError(`MCP ${method}: ${reply.error.message}`);
    return reply.result;
  }

  initialize(): Promise<void> {
    this.initialized ??= (async () => {
      await this.rpc("initialize", {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "bmo-agent-sdk", version: "0.1.0" },
      });
      await this.post({ jsonrpc: "2.0", method: "notifications/initialized" });
    })().catch((error: unknown) => {
      this.initialized = undefined;
      throw error;
    });
    return this.initialized;
  }

  async listTools(): Promise<McpToolInfo[]> {
    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const result = (await this.rpc(
        "tools/list",
        cursor ? { cursor } : {},
      )) as { tools?: McpToolInfo[]; nextCursor?: string };
      tools.push(...(result.tools ?? []));
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    return tools;
  }

  async callTool(name: string, args: unknown): Promise<unknown> {
    const result = (await this.rpc("tools/call", {
      name,
      arguments: args ?? {},
    })) as {
      content?: { type: string; text?: string }[];
      structuredContent?: unknown;
      isError?: boolean;
    };
    const text = (result.content ?? [])
      .filter((part) => part.type === "text")
      .map((part) => part.text ?? "")
      .join("\n");
    if (result.isError) throw new McpError(text || "the MCP tool failed");
    if (result.structuredContent !== undefined) return result.structuredContent;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }
}

export const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

export function objectCheck(input: unknown): ParseResult {
  return input !== null && typeof input === "object" && !Array.isArray(input)
    ? { ok: true, value: input }
    : { ok: false, error: "the input must be an object" };
}

export function objectSchema(info: McpToolInfo): JsonSchema {
  return info.inputSchema && info.inputSchema.type === "object"
    ? info.inputSchema
    : { type: "object", properties: {} };
}
