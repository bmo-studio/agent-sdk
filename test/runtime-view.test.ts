import { afterEach, describe, expect, it, vi } from "vitest";
import { echoAgent } from "../examples/echo/agent.js";
import { createAdminApi, createHostService, HOST_STATUS_TIMEOUT_MS, type Host, type HostComponent, type RuntimeView } from "../src/index.js";
import { createHarness, nodeSqliteStore, scriptedModel } from "../src/testing/index.js";

const TOKEN = "t".repeat(40);
const NOW = Date.UTC(2026, 0, 1);
const vps: Host = {
  kind: "node",
  label: "VPS",
  channel: "discord",
  components: [{ role: "store", provider: "SQLite" }],
  status: async () => ({ connection: "connected", lastTickAt: NOW - 20_000 }),
};

async function serve(host?: Host) {
  const h = await createHarness({ agent: echoAgent, model: scriptedModel(), store: nodeSqliteStore(), now: NOW, ...(host ? { host } : {}) });
  const api = createAdminApi(h.runtime, { token: TOKEN });
  const call = async (method = "GET", token = TOKEN) =>
    (await api(new Request("https://agent.test/api/v1/runtime", { method, headers: { authorization: `Bearer ${token}` } })))!;
  return { h, call, view: async () => (await (await call()).json()) as RuntimeView };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("GET /runtime", () => {
  it("serves any host's description and status, behind the token", async () => {
    const { call, view } = await serve(vps);
    expect(await view()).toEqual({
      host: { kind: "node", label: "VPS", channel: "discord", components: vps.components },
      connection: "connected",
      failure: null,
      lastTickAt: new Date(NOW - 20_000).toISOString(),
      checkedAt: new Date(NOW).toISOString(),
    });
    expect((await call("GET", "wrong")).status).toBe(401);
    expect((await call("POST")).status).toBe(405);
  });

  it("answers for a host that does not describe itself", async () => {
    expect(await (await serve()).view()).toMatchObject({ host: null, connection: "unknown", lastTickAt: null });
  });

  it("serves only the known fields of a component", async () => {
    const leaky = { role: "source", provider: "Postgres", name: "app", url: "postgres://u:hidden@db" } as HostComponent;
    const { view } = await serve({ ...vps, components: [leaky] });
    expect((await view()).host!.components).toEqual([{ role: "source", provider: "Postgres", name: "app" }]);
  });

  it("still describes the host when its status fails or never comes", async () => {
    const failing = await serve({ ...vps, status: () => Promise.reject(new Error("gateway down")) });
    expect(await failing.view()).toMatchObject({ host: { label: "VPS" }, connection: "unknown", failure: null });
    expect(failing.h.log.join()).toContain("gateway down");

    vi.useFakeTimers();
    const hanging = createHostService({ host: { ...vps, status: () => new Promise(() => {}) }, clock: { now: () => NOW }, log: () => {} });
    const view = hanging.get();
    await vi.advanceTimersByTimeAsync(HOST_STATUS_TIMEOUT_MS);
    expect(await view).toMatchObject({ host: { label: "VPS" }, connection: "unknown" });
  });
});
