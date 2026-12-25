import { httpsOutbound, type Outbound } from "../../src/index.js";

export interface FakeTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

const object = (properties: Record<string, unknown> = {}) => ({ type: "object", properties });

/** Remote MCP servers by host, reached through the real `httpsOutbound`. Records every request that would leave. */
export function fakeRemote() {
  const requests: { url: string; headers: Record<string, string>; body: { id?: number; method: string; params?: { name: string; arguments: unknown } } }[] = [];
  const server = {
    /** The Authorization header it accepts; undefined for any. */
    authorization: undefined as string | undefined,
    /** Answers in place of the protocol when set. */
    respond: undefined as ((request: Request) => Response | Promise<Response>) | undefined,
    tools: [
      { name: "search", description: "Searches the documentation.", inputSchema: object({ query: { type: "string", description: "What to look for." } }) },
      { name: "read_page", description: "Reads one page.", inputSchema: object({ id: { type: "string" } }) },
      { name: "delete_page", description: "Deletes a page.", inputSchema: object({ id: { type: "string" } }) },
    ] as FakeTool[],
    result: (name: string, args: unknown): unknown => ({ ran: name, args }),
  };
  const outbound: Outbound = httpsOutbound(async (request) => {
    const body = (await request.clone().json()) as (typeof requests)[number]["body"];
    requests.push({ url: request.url, headers: Object.fromEntries(request.headers), body });
    if (server.respond) return server.respond(request);
    if (server.authorization && request.headers.get("authorization") !== server.authorization) {
      return new Response(`bad credentials: ${request.headers.get("authorization")}`, { status: 401 });
    }
    if (body.id === undefined) return new Response(null, { status: 202 });
    const result =
      body.method === "tools/list"
        ? { tools: server.tools }
        : body.method === "tools/call"
          ? { content: [{ type: "text", text: JSON.stringify(server.result(body.params!.name, body.params!.arguments)) }] }
          : { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } };
    return Response.json({ jsonrpc: "2.0", id: body.id, result }, { headers: { "mcp-session-id": "s1" } });
  });
  return { server, requests, outbound, calls: () => requests.filter((r) => r.body.method === "tools/call").map((r) => r.body.params!) };
}
