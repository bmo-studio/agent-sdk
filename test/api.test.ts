import { beforeEach, describe, expect, it } from "vitest";
import { echoAgent } from "../examples/echo/agent.js";
import { createAdminApi, defineAgent, type AdminApi } from "../src/index.js";
import { createHarness, nodeSqliteStore, reply, scriptedModel, type Harness, type ScriptedModel } from "../src/testing/index.js";

const TOKEN = "t".repeat(40);
const channel = echoAgent.access.channels[0]!;
const agent = defineAgent({
  ...echoAgent,
  schedules: {
    enabled: true,
    tools: ["echo", "big_list", "write_note"],
    timezone: "Asia/Ho_Chi_Minh",
    definitions: [{ key: "weekly", name: "Weekly", cron: "0 9 * * 1", channel, prompt: "ping", tools: ["echo"] }],
  },
});

let h: Harness;
let model: ScriptedModel;
let api: AdminApi;

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await api(
    new Request(`https://agent.test/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
    }),
  );
  if (!response) throw new Error("not handled");
  const text = await response.text();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- response bodies are checked by assertions
  return { status: response.status, headers: response.headers, body: text ? (JSON.parse(text) as Record<string, any>) : null };
}

const valid = { name: "Needs plan", channelId: channel, prompt: "List issues that need a plan.", tools: ["echo"], cron: "0 9 * * 1", quiet: true };

beforeEach(async () => {
  model = scriptedModel();
  h = await createHarness({ agent, model, store: nodeSqliteStore() });
  await h.start();
  await h.tick();
  api = createAdminApi(h.runtime, { token: TOKEN, corsOrigins: ["https://ui.test"] });
});

describe("the admin API", () => {
  it("leaves other paths to the host", async () => {
    expect(await api(new Request("https://agent.test/health"))).toBeUndefined();
    expect(await api(new Request("https://agent.test/api/v10/agent"))).toBeUndefined();
  });

  it("needs the bearer token, and is off without a long enough one", async () => {
    expect((await call("GET", "/agent", undefined, { authorization: "Bearer wrong" })).status).toBe(401);
    expect((await call("GET", "/agent", undefined, { authorization: "" })).status).toBe(401);
    for (const token of [undefined, "short"]) {
      const off = createAdminApi(h.runtime, { token });
      const response = await off(new Request("https://agent.test/api/v1/agent", { headers: { authorization: `Bearer ${token}` } }));
      expect(response?.status).toBe(404);
    }
  });

  it("describes the agent and the tools a schedule may use", async () => {
    const { status, body } = await call("GET", "/agent");
    expect(status).toBe(200);
    expect(body).toMatchObject({ name: "echo", channels: [channel], schedules: { enabled: true, timezone: "Asia/Ho_Chi_Minh", minIntervalMinutes: 60 } });
    expect(body!.schedules.tools.map((t: { name: string }) => t.name)).toEqual(["echo", "big_list"]);
  });

  it("takes a percent-encoded actor, and falls back to api for one it cannot read", async () => {
    const createdBy = async (actor: string) => (await call("POST", "/schedules", valid, { "x-agent-actor": actor })).body!.createdBy as string;
    expect(await createdBy(encodeURIComponent("Lê Văn Hiếu"))).toBe("Lê Văn Hiếu");
    expect(await createdBy("%E0%A4%A")).toBe("api");
    expect(await createdBy(encodeURIComponent("a\nb"))).toBe("api");
  });

  it("creates, reads, updates and deletes a schedule, and audits who did it", async () => {
    const created = await call("POST", "/schedules", valid, { "x-agent-actor": "Lan PM" });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ ...valid, source: "api", timezone: "Asia/Ho_Chi_Minh", enabled: true, createdBy: "Lan PM", editable: true });
    expect(created.body!.nextRunAt).toBe(new Date(Date.UTC(2026, 0, 5, 2)).toISOString());
    const id = created.body!.id as string;

    expect((await call("GET", "/schedules")).body!.schedules.map((s: { id: string }) => s.id)).toEqual(["code:weekly", id]);
    expect((await call("GET", `/schedules/${id}`)).body).toMatchObject({ name: "Needs plan" });

    const updated = await call("PATCH", `/schedules/${id}`, { name: "Needs plan (weekly)", cron: "30 8 * * 2", timezone: "UTC" });
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({ name: "Needs plan (weekly)", cron: "30 8 * * 2", timezone: "UTC", nextRunAt: "2026-01-06T08:30:00.000Z" });

    const paused = await call("POST", `/schedules/${id}/pause`);
    expect(paused.body).toMatchObject({ enabled: false, nextRunAt: null });
    expect((await call("POST", `/schedules/${id}/resume`)).body).toMatchObject({ enabled: true });

    expect((await call("DELETE", `/schedules/${id}`)).status).toBe(204);
    expect((await call("GET", `/schedules/${id}`)).status).toBe(404);

    const changes = (await h.audit()).filter((r) => r.kind === "schedule_change" && r.data.schedule === id);
    expect(changes.map((r) => [r.actorId, r.data.change])).toEqual([
      ["Lan PM", "created"],
      ["api", "updated"],
      ["api", "paused"],
      ["api", "resumed"],
      ["api", "deleted"],
    ]);
  });

  it("leaves the fields an update omits unchanged, and audits only those sent", async () => {
    const created = await call("POST", "/schedules", { ...valid, quiet: true, enabled: false });
    const id = created.body!.id as string;

    const renamed = await call("PATCH", `/schedules/${id}`, { name: "Renamed" });
    expect(renamed.status).toBe(200);
    expect(renamed.body).toEqual({ ...created.body, name: "Renamed", updatedAt: renamed.body!.updatedAt });

    const switched = await call("PATCH", `/schedules/${id}`, { quiet: false, enabled: true });
    expect(switched.body).toMatchObject({ name: "Renamed", quiet: false, enabled: true });

    const updates = (await h.audit()).filter((r) => r.kind === "schedule_change" && r.data.schedule === id && r.data.change === "updated");
    expect(updates.map((r) => r.data.fields)).toEqual([["name"], ["quiet", "enabled"]]);
  });

  it("explains what is wrong, by field", async () => {
    const bad = await call("POST", "/schedules", { ...valid, cron: "0 9 * *", channelId: "1", tools: ["write_note", "schedule_create"], timezone: "Nowhere/Here" });
    expect(bad.status).toBe(422);
    expect(Object.keys(bad.body!.error.fields).sort()).toEqual(["channelId", "timezone", "tools"]);
    const often = await call("POST", "/schedules", { ...valid, cron: "*/30 * * * *" });
    expect(often.body!.error.fields.cron).toMatch(/30 minutes apart; the minimum is 60/);
    const missing = await call("POST", "/schedules", { name: "x" });
    expect(missing.body!.error.fields).toHaveProperty("prompt");
    const id = (await call("POST", "/schedules", valid)).body!.id as string;
    expect((await call("PATCH", `/schedules/${id}`, { source: "code" })).status).toBe(422);
    expect((await call("POST", "/schedules", "{not json")).status).toBe(400);
  });

  it("lets a code schedule be paused and run but not edited or deleted", async () => {
    expect((await call("PATCH", "/schedules/code:weekly", { name: "x" })).status).toBe(409);
    expect((await call("DELETE", "/schedules/code:weekly")).status).toBe(409);
    expect((await call("POST", "/schedules/code:weekly/pause")).body).toMatchObject({ enabled: false });
  });

  it("runs a schedule now and lists its runs", async () => {
    model.push(reply("ran"));
    const run = await call("POST", "/schedules/code:weekly/run");
    expect(run.status).toBe(202);
    await h.drain();
    const runs = await call("GET", "/schedules/code:weekly/runs?limit=5");
    expect(runs.body!.runs).toMatchObject([{ status: "posted", trigger: "manual", detail: "ran" }]);
  });

  it("previews the next run times of a cron", async () => {
    const { body } = await call("POST", "/schedules/preview", { cron: "0 9 * * 1", count: 2 });
    expect(body).toEqual({ runs: ["2026-01-05T02:00:00.000Z", "2026-01-12T02:00:00.000Z"] });
    expect((await call("POST", "/schedules/preview", { cron: "nope" })).status).toBe(422);
  });

  it("answers unknown routes and methods", async () => {
    expect((await call("GET", "/nothing")).status).toBe(404);
    expect((await call("PUT", "/schedules")).status).toBe(405);
    expect((await call("GET", "/schedules/code:weekly/explode")).status).toBe(404);
  });

  it("allows only the listed browser origins", async () => {
    const preflight = await api(new Request("https://agent.test/api/v1/schedules", { method: "OPTIONS", headers: { origin: "https://ui.test" } }));
    expect(preflight?.status).toBe(204);
    expect(preflight?.headers.get("access-control-allow-origin")).toBe("https://ui.test");
    const other = await api(new Request("https://agent.test/api/v1/schedules", { method: "OPTIONS", headers: { origin: "https://evil.test" } }));
    expect(other?.status).toBe(403);
    const { headers } = await call("GET", "/agent", undefined, { origin: "https://ui.test" });
    expect(headers.get("access-control-allow-origin")).toBe("https://ui.test");
  });

  it("refuses to make schedules for an agent that has them off", async () => {
    const off = await createHarness({ agent: defineAgent({ ...echoAgent, schedules: undefined }), model, store: nodeSqliteStore() });
    api = createAdminApi(off.runtime, { token: TOKEN });
    expect((await call("POST", "/schedules", valid)).body!.error.code).toBe("off");
    expect((await call("GET", "/agent")).body!.schedules).toMatchObject({ enabled: false, tools: [] });
  });
});
