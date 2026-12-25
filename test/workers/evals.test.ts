import { createExecutionContext, env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { echoAgent } from "../../examples/echo/agent.js";
import { discordChannel } from "../../src/channels/discord/index.js";
import { defineEvals, type EvalOptionsView, type EvalRunDetail } from "../../src/evals/index.js";
import { createWorker, durableObjectStore, evalConfig } from "../../src/hosts/cloudflare/index.js";
import { AgentStore } from "../../src/store-sql/index.js";

const auth = { authorization: `Bearer ${env.AGENT_ADMIN_TOKEN}` };
const get = async <T>(path: string) => (await SELF.fetch(`https://agent/api/v1${path}`, { headers: auth })).json<T>();
const stub = () => env.EVALS.get(env.EVALS.idFromName("echo"));

describe("the eval Durable Object", () => {
  it("runs a suite from the API on its own alarms, and saves it to D1", async () => {
    expect(await get<EvalOptionsView>("/evals")).toMatchObject({ problem: null, tries: 2, runningId: null, runsPerDay: 10, runsLeft: 10, models: [{ model: "scripted", live: true }] });
    expect((await SELF.fetch("https://agent/api/v1/evals/runs", { method: "POST" })).status).toBe(401);
    const started = await SELF.fetch("https://agent/api/v1/evals/runs", { method: "POST", headers: { ...auth, "x-agent-actor": "an" } });
    expect(started.status).toBe(202);
    const { id } = await started.json<{ id: string }>();
    await expect.poll(async () => (await get<EvalRunDetail>(`/evals/runs/${id}`)).status, { timeout: 5000 }).toBe("passed");
    const run = await get<EvalRunDetail>(`/evals/runs/${id}`);
    expect(run).toMatchObject({ startedBy: "an", passed: 1, total: 1, tries: { pass: 2 } });
    expect(run.snapshot.versions.worker).toBeTruthy();
    expect(run.cases[0]!.tries.map((t) => t.answer)).toEqual(["pong", "pong"]);
    // The tries leave nothing in the live store.
    const { results } = await env.DB.prepare("SELECT kind FROM agent_audit").all<{ kind: string }>();
    expect(results.map((row) => row.kind)).toEqual(["eval_run"]);
    expect((await get<EvalOptionsView>("/evals")).runningId).toBeNull();
    // The alarm set in case the last try never came back finds nothing to do.
    expect(await runDurableObjectAlarm(stub())).toBe(true);
    expect(await get<EvalRunDetail>(`/evals/runs/${id}`)).toEqual(run);
    expect(await runDurableObjectAlarm(stub())).toBe(false);
  });

  it("passes a refusal on with its status", async () => {
    const refused = await SELF.fetch("https://agent/api/v1/evals/runs", { method: "POST", headers: auth, body: JSON.stringify({ model: { provider: "openai", model: "x" } }) });
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({ error: { code: "invalid", fields: { model: expect.any(String) } } });
  });

  it("asks the model with the key entered in the admin, decrypted in its own object", async () => {
    const key = "made-up-openai-0123456789";
    const sent: (string | null)[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/models")) return Response.json({ data: [] });
      sent.push(new Headers(init?.headers).get("authorization"));
      return Response.json({ error: { message: `Incorrect API key provided: ${key}` } }, { status: 401 });
    });
    const suite = defineEvals({ cases: [{ name: "a", question: "b", checks: [{ name: "c", check: () => true }] }], tries: 1 });
    const worker = createWorker(echoAgent, { channel: discordChannel(), evals: suite, log: () => {} });
    const vars = { ...env, MODEL_PROVIDER: "openai", MODEL_NAME: "gpt-6-luna" };
    try {
      const saved = await worker.fetch(new Request("https://agent/api/v1/model/keys/openai", { method: "PUT", headers: auth, body: JSON.stringify({ key }) }), vars, createExecutionContext());
      expect(saved.status).toBe(200);
      const id = await runInDurableObject(env.EVALS.get(env.EVALS.idFromName("keys")), async (_instance, state) => {
        const evals = new worker.Evals(state, vars) as unknown as { start(input: unknown, actor: string): Promise<{ id: string }>; alarm(): Promise<void> };
        const started = await evals.start({}, "an");
        await evals.alarm();
        await state.storage.deleteAlarm();
        return started.id;
      });
      expect(sent).toEqual([`Bearer ${key}`]);
      const run = await get<EvalRunDetail>(`/evals/runs/${id}`);
      expect(run).toMatchObject({ status: "error", model: { provider: "openai", model: "gpt-6-luna" } });
      expect(JSON.stringify(run)).not.toContain(key);
    } finally {
      vi.unstubAllGlobals();
      await env.DB.prepare("DELETE FROM agent_provider_keys").run();
    }
  });

  it("counts changes as D1 does, without index rows", async () => {
    await runInDurableObject(stub(), async (_instance, state) => {
      const store = new AgentStore(durableObjectStore(state.storage), "counting");
      await store.migrate();
      expect(await store.claimJob("a", 1)).toBe(true);
      expect(await store.claimJob("a", 1)).toBe(false);
      await store.recordQuestion("an", 1);
      expect((await store.sql.run("DELETE FROM agent_questions WHERE agent = 'counting'")).changes).toBe(1);
    });
  });
});

describe("evalConfig", () => {
  const db = { connectionString: "postgres://x" };
  const names = { sources: { app: "APP_DB" }, evalSources: { app: "EVAL_DB" } };

  it("needs a runner and a separate test database for every live source", () => {
    expect(evalConfig({ EVALS: {}, APP_DB: db, EVAL_DB: db }, names, ["app"])).toMatchObject({ problem: null, sources: { app: "postgres://x" } });
    expect(evalConfig({ APP_DB: db }, names, ["app"]).problem).toBe("missing Durable Object binding EVALS; missing Hyperdrive binding EVAL_DB");
    expect(evalConfig({ EVALS: {}, APP_DB: db }, { sources: { app: "APP_DB" } }, []).problem).toBe("the evals have no test database for the source app");
    expect(evalConfig({ EVALS: {}, APP_DB: db }, { sources: { app: "APP_DB" } }, ["app"]).problem).toBe("bindings.evalSources has no test database for the source app");
    const same = evalConfig({ EVALS: {}, APP_DB: db }, { sources: { app: "APP_DB" }, evalSources: { app: "APP_DB" } }, ["app"]);
    expect(same).toMatchObject({ problem: "the test database of the source app uses the live binding APP_DB", sources: {} });
  });

  it("limits a try to what an alarm allows", () => {
    const evals = defineEvals({ cases: [{ name: "a", question: "b", checks: [{ name: "c", check: () => true }] }], tryTimeoutMs: 20 * 60_000 });
    expect(() => createWorker(echoAgent, { channel: discordChannel(), evals })).toThrow("tryTimeoutMs can be at most 720000 on Cloudflare");
  });

  it("leaves the agent running when only its evals are set up wrong", async () => {
    const suite = defineEvals({ cases: [{ name: "a", question: "b", checks: [{ name: "c", check: () => true }] }], databases: { app: "agent_eval" } });
    const worker = createWorker(echoAgent, { channel: discordChannel(), model: () => ({ id: "m", complete: async () => { throw new Error("unused"); } }), evals: suite, log: () => {} });
    const send = (path: string, method = "GET") => worker.fetch(new Request(`https://agent/api/v1${path}`, { method, headers: auth }), { ...env, EVALS: undefined }, createExecutionContext());
    expect((await send("/agent")).status).toBe(200);
    expect(await (await send("/evals")).json()).toMatchObject({ problem: expect.stringContaining("missing Durable Object binding EVALS") });
    expect((await send("/evals/runs", "POST")).status).toBe(422);
  });
});
