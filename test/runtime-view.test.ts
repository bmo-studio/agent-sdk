import { afterEach, describe, expect, it, vi } from "vitest";
import { echoAgent } from "../examples/echo/agent.js";
import { createAdminApi, createHostService, HOST_STATUS_TIMEOUT_MS, type Host, type HostComponent, type RuntimeView } from "../src/index.js";
import { createHarness, nodeSqliteStore, scriptedModel } from "../src/testing/index.js";

const TOKEN = "t".repeat(40);
const NOW = Date.UTC(2026, 0, 1);
const vps: Host = {
  kind: "node",
  label: "VPS",
  channels: [{ name: "discord", status: async () => ({ connection: "connected" }) }],
  components: [{ role: "store", provider: "SQLite" }],
  lastTickAt: async () => NOW - 20_000,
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
      host: { kind: "node", label: "VPS", components: vps.components },
      channels: [{ name: "discord", connection: "connected", failure: null }],
      lastTickAt: new Date(NOW - 20_000).toISOString(),
      checkedAt: new Date(NOW).toISOString(),
    });
    expect((await call("GET", "wrong")).status).toBe(401);
    expect((await call("POST")).status).toBe(405);
  });

  it("answers for a host that does not describe itself", async () => {
    expect(await (await serve()).view()).toMatchObject({ host: null, channels: [], lastTickAt: null });
  });

  it("serves only the known fields of a component", async () => {
    const leaky = { role: "source", provider: "Postgres", name: "app", url: "postgres://u:hidden@db" } as HostComponent;
    const { view } = await serve({ ...vps, components: [leaky] });
    expect((await view()).host!.components).toEqual([{ role: "source", provider: "Postgres", name: "app" }]);
  });

  it("still describes the host, and its other channels, when one status fails or never comes", async () => {
    const unknown = { name: "zalo", connection: "unknown", failure: null };
    const discord = { name: "discord", connection: "connected", failure: null };
    const failing = await serve({ ...vps, channels: [...vps.channels, { name: "zalo", status: () => Promise.reject(new Error("no answer from zalo")) }] });
    expect(await failing.view()).toMatchObject({ host: { label: "VPS" }, channels: [discord, unknown], lastTickAt: expect.any(String) });
    expect(failing.h.log.join()).toContain("no answer from zalo");

    vi.useFakeTimers();
    const never = () => new Promise<never>(() => {});
    const hanging = createHostService({ host: { ...vps, channels: [...vps.channels, { name: "zalo", status: never }], lastTickAt: never }, clock: { now: () => NOW }, log: () => {} });
    const view = hanging.get();
    await vi.advanceTimersByTimeAsync(HOST_STATUS_TIMEOUT_MS);
    expect(await view).toMatchObject({ host: { label: "VPS" }, channels: [discord, unknown], lastTickAt: null });
  });
});
