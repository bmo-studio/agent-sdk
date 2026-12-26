import { describe, expect, it } from "vitest";
import { echoAgent } from "../examples/echo/agent.js";
import { defineAgent, type McpInput, type Services } from "../src/index.js";
import {
  callTool,
  createHarness,
  nodeSqliteStore,
  reply,
  scriptedModel,
} from "../src/testing/index.js";

const agent = defineAgent({ ...echoAgent, name: "mcp-agent" });
const URL_ = "service://gitea/mcp";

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

const config = (tools: Record<string, "auto" | "confirm"> = {}, more: object = {}) => ({ mcpServers: { git: { type: "http" as const, url: URL_, ...more, tools } } });

async function start(services: Services, model = scriptedModel()) {
  const store = nodeSqliteStore();
  const h = await createHarness({ agent, model, store, services, encryptionKey: "k".repeat(44) });
  await h.start();
  /** Saves as a person does: preview, then with what it showed. */
  const save = async (input: McpInput) => {
    const { reviewed, warnings } = await h.runtime.mcp.preview(input);
    return { warnings, view: await h.runtime.mcp.save({ ...input, reviewed }, "Lan") };
  };
  return { h, model, store, save };
}

describe("a private service as an MCP server", () => {
  it("is added by an admin, with only the tools they turn on", async () => {
    const mcp = fakeMcp();
    const { h, model, save } = await start(mcp.services);
    expect(await h.runtime.mcp.list()).toMatchObject({ services: ["gitea"], servers: [] });
    const { view } = await save({ config: config({ list_issues: "auto", create_issue: "confirm" }), version: 0 });
    expect(view.servers).toMatchObject([
      { name: "git", url: URL_, status: "connected", tools: [{ name: "list_issues", state: "on" }, { name: "create_issue", state: "on" }, { name: "delete_repo", state: "off" }] },
    ]);

    model.push(callTool("git_list_issues", { repo: "web" }), callTool("git_create_issue", { title: "Bug" }), reply("Confirm the issue."));
    const question = await h.say("file a bug", { as: h.staff });
    expect(model.requests[0]!.tools.map((t) => t.name).filter((name) => name.startsWith("git_"))).toEqual(["git_list_issues", "git_create_issue"]);
    expect(mcp.calls.map((c) => c.name)).toEqual(["list_issues"]);
    const preview = h.repliesAfter(question).find((m) => m.content?.includes("create_issue"))!;
    await h.click(preview.id, "Confirm", h.staff);
    expect(mcp.calls).toEqual([
      { name: "list_issues", arguments: { repo: "web" } },
      { name: "create_issue", arguments: { title: "Bug" } },
    ]);
  });

  it("must be one the deployment has", async () => {
    const { h } = await start(fakeMcp().services);
    const input = { config: { mcpServers: { git: { type: "http" as const, url: "service://other/mcp" } } }, version: 0 };
    await expect(h.runtime.mcp.save(input, "Lan")).rejects.toMatchObject({ fields: { "mcpServers.git.url": "the agent has no private service named other; it has gitea" } });
  });

  it("stops working when a deploy drops the service", async () => {
    const { h, store, save } = await start(fakeMcp().services);
    await save({ config: config({ list_issues: "auto" }), version: 0 });
    const names = () => h.runtime.tools().then((tools) => tools.map((t) => t.name));
    expect(await names()).toContain("git_list_issues");
    const later = await createHarness({ agent, model: scriptedModel(), store, services: { names: () => [], fetch: () => Promise.reject(new Error("must not be called")) } });
    expect((await later.runtime.tools()).map((t) => t.name)).not.toContain("git_list_issues");
    expect((await later.runtime.mcp.list()).servers[0]).toMatchObject({ status: "failed", error: "the agent cannot reach service://gitea" });
  });

  it("does not share a token with a public server", async () => {
    const { h, save } = await start(fakeMcp().services);
    const headers = { Authorization: "Bearer ${GIT_TOKEN}" };
    await save({ config: config({}, { headers }), secrets: { git: { GIT_TOKEN: "token-0123456789" } }, version: 0 });
    const moved = { config: config({}, { headers, url: "https://git.example.com/mcp" }), version: 1 };
    await expect(h.runtime.mcp.save(moved, "Lan")).rejects.toMatchObject({ fields: { "secrets.git.GIT_TOKEN": expect.stringContaining("another host") } });
  });

  it("shows the server's error text, so a failed container start says why", async () => {
    const { save } = await start({
      names: () => ["gitea"],
      fetch: async () => new Response("Failed to start container: ctx.exports.ContainerProxy is undefined", { status: 500 }),
    });
    const { warnings } = await save({ config: config(), version: 0 });
    expect(warnings[0]).toContain("MCP initialize: HTTP 500: Failed to start container: ctx.exports.ContainerProxy is undefined");
  });
});
