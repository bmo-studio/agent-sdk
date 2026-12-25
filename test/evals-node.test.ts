import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createEvalRunner, createEvalService, defineEvals, type EvalRunDetail } from "../src/evals/index.js";
import type { ModelClient } from "../src/models/types.js";
import type { KeyValue, SqlStore } from "../src/ports.js";
import { createAdminApi, defineAgent } from "../src/index.js";
import { AgentStore } from "../src/store-sql/index.js";
import { createHarness, nodeSqliteStore, reply } from "../src/testing/index.js";

const TOKEN = "t".repeat(40);
const agent = defineAgent({
  name: "pm",
  prompt: "You are PM.",
  access: { workspace: "100000000000000001", channels: ["100000000000000002"] },
  tools: [],
  policy: { limits: { steps: 4, questionsPerHour: 5, maxTokens: 10_000 } },
  audit: { retentionDays: 30 },
});
const suite = defineEvals({ cases: [{ name: "pongs", question: "ping", checks: [{ name: "says pong", check: (answer) => answer === "pong" }] }], tries: 4 });

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).reverse().forEach((cleanup) => cleanup()));

function sqliteState(store: SqlStore): KeyValue {
  const ready = store.exec("CREATE TABLE IF NOT EXISTS host_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  return {
    async get<T>(key: string) {
      await ready;
      const [row] = await store.all<{ value: string }>("SELECT value FROM host_state WHERE key = ?", [key]);
      return row && (JSON.parse(row.value) as T);
    },
    async put(key, value) {
      await ready;
      await store.run("INSERT OR REPLACE INTO host_state (key, value) VALUES (?, ?)", [key, JSON.stringify(value)]);
    },
    async delete(key) {
      await ready;
      await store.run("DELETE FROM host_state WHERE key = ?", [key]);
    },
  };
}

/** What a server process does: a file, a timer, and nothing of Cloudflare's. */
async function boot(file: string, model: ModelClient) {
  const store = nodeSqliteStore(file);
  const { runtime } = await createHarness({ agent, model, store });
  const agentStore = new AgentStore(store, agent.name);
  const clock = { now: () => Date.now() };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dead = false;
  const runner = createEvalRunner({
    agent,
    suite,
    store: agentStore,
    model: runtime.model,
    sql: { names: () => [], connect: async () => Promise.reject(new Error("unused")) },
    liveSources: [],
    clock,
    host: {
      state: sqliteState(store),
      wakeAt: async (at) => {
        clearTimeout(timer);
        if (!dead) timer = setTimeout(() => void runner.wake(), Math.max(0, at - Date.now()));
      },
      tryStore: () => nodeSqliteStore(),
    },
  });
  const kill = () => {
    if (dead) return;
    dead = true;
    clearTimeout(timer);
    store.close();
  };
  cleanups.push(kill);
  await runner.resume();
  const api = createAdminApi(runtime, { token: TOKEN, evals: createEvalService({ suite, store: agentStore, model: runtime.model, runner, clock }) });
  const call = async (method: string, path: string) => (await api(new Request(`http://vps/api/v1${path}`, { method, headers: { authorization: `Bearer ${TOKEN}` } })))!.json();
  return { call, kill };
}

it("runs in a plain Node process with a file and a timer, and carries on after a restart", async () => {
  const folder = mkdtempSync(join(tmpdir(), "evals-node-"));
  cleanups.push(() => rmSync(folder, { recursive: true }));
  const file = join(folder, "agent.db");
  let asked = 0;
  const hanging: ModelClient = { id: "m", complete: async () => (++asked === 2 ? new Promise(() => {}) : reply("pong")) };
  const first = await boot(file, hanging);
  const { id } = (await first.call("POST", "/evals/runs")) as { id: string };
  await expect.poll(() => asked).toBe(2);
  first.kill();

  const second = await boot(file, hanging);
  const run = async () => (await second.call("GET", `/evals/runs/${id}`)) as EvalRunDetail;
  await expect.poll(async () => (await run()).finishedAt, { timeout: 5000 }).not.toBeNull();
  expect((await run()).cases[0]!.tries.map((t) => t.status)).toEqual(["pass", "interrupted", "pass", "pass"]);
  expect(asked).toBe(4);
});

it("resumes a run that stopped between two tries, when no try was cut off", async () => {
  const folder = mkdtempSync(join(tmpdir(), "evals-node-"));
  cleanups.push(() => rmSync(folder, { recursive: true }));
  const file = join(folder, "agent.db");
  const model: ModelClient = { id: "m", complete: async () => reply("pong") };
  const first = await boot(file, model);
  const { id } = (await first.call("POST", "/evals/runs")) as { id: string };
  first.kill();
  const second = await boot(file, model);
  await expect.poll(async () => ((await second.call("GET", `/evals/runs/${id}`)) as EvalRunDetail).status, { timeout: 5000 }).toBe("passed");
});
