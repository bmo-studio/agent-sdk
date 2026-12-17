import { describe, expect, it } from "vitest";
import { echoAgent } from "../examples/echo/agent.js";
import {
  defineAgent,
  McpClient,
  mcpTools,
  type Services,
} from "../src/index.js";
import {
  callTool,
  createHarness,
  lastToolResult,
  nodeSqliteStore,
  reply,
  scriptedModel,
} from "../src/testing/index.js";

/** A minimal Streamable HTTP MCP server, answering in SSE like gitea-mcp does. */
function fakeMcp() {
  const calls: { name: string; arguments: unknown }[] = [];
  const sessions = new Set<string>();
  const services: Services = {
    names: () => ["gitea"],
    async fetch(service, request) {
      expect(service).toBe("gitea");
      expect(new URL(request.url).pathname).toBe("/mcp");
      const body = (await request.json()) as {
        id?: number;
        method: string;
        params?: { name: string; arguments: unknown };
      };
      const session = request.headers.get("mcp-session-id");
      if (body.method !== "initialize" && !sessions.has(session ?? ""))
        return new Response("no session", { status: 404 });
      if (body.id === undefined) return new Response(null, { status: 202 });
      let result: unknown;
      if (body.method === "initialize") {
        sessions.add("s1");
        result = {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "fake", version: "1" },
        };
      } else if (body.method === "tools/list") {
        result = {
          tools: [
            {
              name: "list_issues",
              description: "List issues",
              inputSchema: {
                type: "object",
                properties: { repo: { type: "string" } },
              },
            },
            {
              name: "create_issue",
              description: "Create an issue",
              inputSchema: {
                type: "object",
                properties: { title: { type: "string" } },
              },
            },
            {
              name: "delete_repo",
              description: "Delete a repository",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        };
      } else if (body.method === "tools/call") {
        calls.push(body.params!);
        result = {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: true, tool: body.params!.name }),
            },
          ],
        };
      }
      const sse = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result })}\n\n`;
      return new Response(sse, {
        headers: {
          "content-type": "text/event-stream",
          "mcp-session-id": "s1",
        },
      });
    },
  };
  return { services, calls };
}

describe("mcpTools", () => {
  it("exposes only allowlisted tools and runs only read tools without Confirm", async () => {
    const mcp = fakeMcp();
    const agent = defineAgent({
      ...echoAgent,
      name: "mcp-agent",
      tools: [
        mcpTools({
          service: "gitea",
          allow: ["list_issues", "create_issue"],
          read: ["list_issues"],
        }),
      ],
    });
    const model = scriptedModel(
      (request) => {
        expect(
          request.tools
            .map((t) => t.name)
            .filter((n) => !n.startsWith("schedule_")),
        ).toEqual(["list_issues", "create_issue"]);
        return callTool("list_issues", { repo: "web" });
      },
      (request) => {
        expect(JSON.parse(lastToolResult(request)!)).toEqual({
          ok: true,
          tool: "list_issues",
        });
        return callTool("create_issue", { title: "Bug" });
      },
      reply("Confirm the issue."),
    );
    const h = await createHarness({
      agent,
      model,
      store: nodeSqliteStore(),
      services: mcp.services,
    });
    await h.start();
    const question = await h.say("file a bug", { as: h.staff });
    expect(mcp.calls.map((c) => c.name)).toEqual(["list_issues"]);
    const preview = h
      .repliesAfter(question)
      .find((m) => m.content?.includes("create_issue"))!;
    await h.click(preview.id, "Confirm", h.staff);
    expect(mcp.calls).toEqual([
      { name: "list_issues", arguments: { repo: "web" } },
      { name: "create_issue", arguments: { title: "Bug" } },
    ]);
  });

  it("refuses a read tool that is not allowed", () => {
    expect(() =>
      mcpTools({ service: "gitea", allow: ["a"], read: ["b"] }),
    ).toThrow();
  });

  it("treats an allowed tool missing from read as a write", async () => {
    const mcp = fakeMcp();
    const agent = defineAgent({
      ...echoAgent,
      name: "mcp-default",
      tools: [mcpTools({ service: "gitea", allow: ["create_issue"] })],
    });
    const model = scriptedModel(
      () => callTool("create_issue", { title: "Bug" }),
      reply("Confirm the issue."),
    );
    const h = await createHarness({
      agent,
      model,
      store: nodeSqliteStore(),
      services: mcp.services,
    });
    await h.start();
    const question = await h.say("file a bug", { as: h.staff });
    expect(mcp.calls).toEqual([]);
    expect(
      h.repliesAfter(question).some((m) => m.content?.includes("create_issue")),
    ).toBe(true);
  });

  it("puts the server's error text in the error, so a failed container start says why", async () => {
    const services: Services = {
      names: () => ["gitea"],
      fetch: async () =>
        new Response(
          "Failed to start container: ctx.exports.ContainerProxy is undefined",
          { status: 500 },
        ),
    };
    await expect(
      new McpClient(services, "gitea").callTool("list_issues", {}),
    ).rejects.toThrow(
      "MCP initialize: HTTP 500: Failed to start container: ctx.exports.ContainerProxy is undefined",
    );
  });
});
