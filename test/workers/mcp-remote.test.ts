import { afterEach, expect, it, vi } from "vitest";
import { httpsOutbound } from "../../src/ports.js";
import { createVault } from "../../src/runtime/vault.js";
import { RemoteMcpClient } from "../../src/toolkits/mcp-client/remote.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("seals tokens and calls an added MCP server in the Workers runtime, without following a redirect", async () => {
  const vault = createVault("k".repeat(32), "mcp secrets")!;
  const sealed = await vault.seal("docs-secret-1", ["echo", "docs"]);
  expect(atob(sealed)).not.toContain("docs-secret-1");
  await expect(vault.open(sealed, ["echo", "other"])).rejects.toThrow();
  const token = await vault.open(sealed, ["echo", "docs"]);

  let redirect = false;
  const sent: Request[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    sent.push(request);
    if (redirect) return new Response(null, { status: 302, headers: { location: "https://evil.example.com/" } });
    const { id, method } = await request.json<{ id?: number; method: string }>();
    if (id === undefined) return new Response(null, { status: 202 });
    return Response.json({ jsonrpc: "2.0", id, result: method === "tools/list" ? { tools: [{ name: "search", description: `for ${token}` }] } : {} });
  });
  const client = () =>
    new RemoteMcpClient({
      outbound: httpsOutbound((request) => fetch(request)),
      host: "mcp.example.com",
      url: "https://mcp.example.com/mcp",
      headers: { Authorization: `Bearer ${token}` },
      secrets: [token],
    });
  expect(await client().listTools()).toEqual([{ name: "search", description: "for [secret]" }]);
  expect(sent[0]!.headers.get("authorization")).toBe("Bearer docs-secret-1");
  expect(sent[0]!.redirect).toBe("manual");
  redirect = true;
  await expect(client().listTools()).rejects.toThrow("redirect, which is not followed");
});
