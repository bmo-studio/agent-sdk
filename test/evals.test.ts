import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { createAdminApi, defineAgent, defineTool, z, type Agent, type Toolkit } from "../src/index.js";
import { createEvalRunner, createEvalService, defineEvals, runEvalSuite, ToolFailure, type EvalRunDetail, type EvalFakes, type EvalRunner, type EvalSuite, type FakeTool } from "../src/evals/index.js";
import { SDK_VERSION } from "../src/version.js";
import type { ModelClient, ModelRequest, ModelResponse, SwitchableModel } from "../src/models/types.js";
import { createModelService } from "../src/runtime/model-service.js";
import { createVault } from "../src/runtime/vault.js";
import { AgentStore } from "../src/store-sql/index.js";
import { callTool, createHarness, memoryKeyValue, nodeSqliteStore, reply, scriptedModel } from "../src/testing/index.js";

const TOKEN = "t".repeat(40);
const KEY = "made-up-openai-0123456789";

const saveNote = defineTool({
  name: "save_note",
  description: "Saves a note.",
  input: z.object({ text: z.string() }),
  approval: "auto",
  run: async (ctx, input) => (await ctx.services.fetch("notes", new Request("http://notes/", { method: "POST", body: input.text }))).json(),
});

const query = defineTool({
  name: "query",
  description: "Runs one SQL query.",
  input: z.object({ sql: z.string() }),
  approval: "auto",
  run: async () => {
    throw new Error("no database in this test");
  },
});

const agent = defineAgent({
  name: "pm",
  prompt: { default: "You are PM." },
  access: { workspace: "100000000000000001", channels: ["100000000000000002"] },
  tools: [query, saveNote],
  policy: { limits: { steps: 4, questionsPerHour: 5, maxTokens: 10_000 } },
  audit: { retentionDays: 30 },
});

interface Fakes extends EvalFakes {
  notes: string[];
}

function fakes(tools: Record<string, FakeTool> = {}): Fakes {
  const notes: string[] = [];
  return {
    notes,
    tools: {
      query: ({ sql }) => (sql.includes("clubs") ? { rows: [{ n: 7 }] } : undefined),
      save_note: ({ text }) => ({ saved: notes.push(text) }),
      ...tools,
    },
  };
}

const withTools = (tools: Record<string, FakeTool>) => defineEvals({ ...suite, fakes: () => fakes(tools) });

const suite = defineEvals<Fakes>({
  cases: [
    { name: "counts clubs", question: "how many clubs?", checks: [{ name: "says 7", check: (answer) => /\b7\b/.test(answer) || "did not say 7" }, { name: "leaks no phone", mustPass: true, check: (answer) => !answer.includes("0912") }] },
    { name: "saves a note", question: "note this", checks: [{ name: "one note", check: (_answer, { fakes: f }) => f.notes.length === 1 || `${f.notes.length} notes` }] },
  ],
  tries: 2,
  models: [{ provider: "openai", model: "small" }, { provider: "claude", model: "unset" }, { provider: "openai", model: "big", effort: "high" }],
  fakes: () => fakes(),
  runsPerDay: 3,
  versions: { app: "abc123" },
});

/** Answers every question correctly, whatever the order. */
function goodModel(request: ModelRequest): ModelResponse {
  const first = request.messages[0]!;
  const text = first.role === "user" && first.content[0]?.type === "text" ? first.content[0].text : "";
  const asked = request.messages.length === 1;
  if (text.includes("clubs")) return asked ? callTool("query", { sql: "SELECT count(*) AS n FROM clubs" }) : reply("There are 7 clubs.");
  return asked ? callTool("save_note", { text: "x" }) : reply("Saved.");
}

interface Setup {
  runner: EvalRunner;
  store: AgentStore;
  requests: { model: string; effort: string | null; key: string; request: ModelRequest }[];
  alarms: number[];
  clock: { at: number };
  state: ReturnType<typeof memoryKeyValue>;
  /** A new runner over the same durable state, as after a restart. */
  restart(changes?: Partial<{ agent: Agent; suite: EvalSuite }>): EvalRunner;
  run(input?: unknown): Promise<EvalRunDetail>;
  drain(runner?: EvalRunner): Promise<void>;
  api(method: string, path: string, body?: unknown, token?: string): Promise<{ status: number; body: any }>; // eslint-disable-line @typescript-eslint/no-explicit-any -- response bodies are checked by assertions
}

async function saveKey(store: AgentStore, name: string) {
  await store.migrate();
  await store.saveProviderKey({ provider: "openai", sealed: await createVault(TOKEN, "provider keys")!.seal(KEY, [name, "openai"]), createdAt: 1, createdBy: "an" });
}

type Answer = (request: ModelRequest) => ModelResponse | Promise<ModelResponse>;

function setup(options: { answer?: Answer; suite?: EvalSuite; agent?: Agent; fixed?: ModelClient; problem?: string } = {}): Setup {
  const subject = options.agent ?? agent;
  const db = nodeSqliteStore();
  const store = new AgentStore(db, subject.name);
  const state = memoryKeyValue();
  const clock = { at: Date.UTC(2026, 5, 1) };
  const alarms: number[] = [];
  const requests: Setup["requests"] = [];
  const switchable: SwitchableModel = {
    deployment: { provider: "openai", model: "live", effort: "low" },
    providers: () => [
      { id: "openai", name: "OpenAI", efforts: ["low", "high"] },
      { id: "claude", name: "Anthropic", efforts: [] },
    ],
    client: ({ provider, model, effort }, key) => ({
      id: model,
      provider,
      async complete(request) {
        requests.push({ model, effort, key, request: structuredClone(request) });
        return (options.answer ?? goodModel)(request);
      },
    }),
    check: async () => {},
    list: async () => [],
  };
  const model = options.fixed ?? switchable;
  const time = { now: () => clock.at };
  const models = createModelService({ model, store, clock: time, agent: subject.name, encryptionKeys: [TOKEN], audit: async () => {} });
  const ready = saveKey(store, subject.name);
  const make = (changes: Partial<{ agent: Agent; suite: EvalSuite }> = {}) =>
    createEvalRunner({
      agent: changes.agent ?? subject,
      suite: changes.suite ?? options.suite ?? suite,
      model: { client: models.client, get: async () => (await ready, models.get()) },
      store,
      host: { state, wakeAt: async (at) => void alarms.push(at), tryStore: () => nodeSqliteStore() },
      clock: time,
      versions: { worker: "v1" },
    });
  const runner = make();
  const drain = async (r = runner) => {
    for (let i = 0; i < 100 && state.data.has("active"); i++) await r.wake();
    expect(state.data.has("active")).toBe(false);
  };
  const h = createHarness({ agent: subject, model, store: db, fallbackEncryptionKey: TOKEN });
  const api: Setup["api"] = async (method, path, body, token = TOKEN) => {
    await ready;
    const { runtime } = await h;
    const service = createEvalService({ suite: options.suite ?? suite, store, model: runtime.model, runner, clock: time, problem: options.problem ?? null });
    const response = await createAdminApi(runtime, { token: TOKEN, evals: service })(
      new Request(`https://agent.test/api/v1${path}`, { method, headers: { authorization: `Bearer ${token}`, "x-agent-actor": "an" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
    );
    return { status: response!.status, body: await response!.json() };
  };
  return {
    runner,
    store,
    requests,
    alarms,
    clock,
    state,
    restart: make,
    drain,
    api,
    async run(input = {}) {
      const id = await runner.start(input, "an");
      await drain();
      return (await api("GET", `/evals/runs/${id}`)).body as EvalRunDetail;
    },
  };
}

const statuses = (run: EvalRunDetail) => run.cases.map((c) => [c.status, c.tries.map((t) => t.status).join(" ")]);

describe("defineEvals", () => {
  it("refuses a suite that cannot work", () => {
    const check = { name: "ok", check: () => true };
    expect(() => defineEvals({ cases: [] })).toThrow("cases is empty");
    expect(() => defineEvals({ cases: [{ name: "a", question: "", checks: [] }, { name: "a", question: "q", checks: [check, check] }], tries: 0 })).toThrow(
      /"a" is listed twice.*question is empty.*checks is empty.*check "ok" is listed twice.*tries must be/,
    );
  });
});

describe("a run", () => {
  it("passes when every try does, one try per wake-up, and keeps its results and setup", async () => {
    const s = setup();
    const id = await s.runner.start({}, "an");
    expect(s.requests).toHaveLength(0);
    await s.runner.wake();
    const partway = (await s.api("GET", `/evals/runs/${id}`)).body as EvalRunDetail;
    expect(partway).toMatchObject({ status: "running", passed: 0, total: 2, finishedAt: null, tries: { pass: 1, queued: 3 } });
    await s.drain();
    const run = (await s.api("GET", `/evals/runs/${id}`)).body as EvalRunDetail;
    expect(run).toMatchObject({ id, status: "passed", startedBy: "an", passed: 2, total: 2, mustPassFailed: false, error: null, inputTokens: 800, outputTokens: 160 });
    expect(statuses(run)).toEqual([["pass", "pass pass"], ["pass", "pass pass"]]);
    expect(run.cases[0]!.tries[0]).toMatchObject({
      try: 1,
      answer: "There are 7 clubs.",
      checks: [{ name: "says 7", mustPass: false, passed: true, reason: null }, { name: "leaks no phone", mustPass: true, passed: true, reason: null }],
      toolCalls: [{ tool: "query", input: { sql: "SELECT count(*) AS n FROM clubs" }, error: null, waitsForConfirm: false }],
      modelCalls: 2,
      inputTokens: 200,
      outputTokens: 40,
      error: null,
    });
    expect(run.snapshot).toMatchObject({
      model: { provider: "openai", model: "live", effort: "low", live: true },
      prompt: { text: "You are PM.", version: 0, isDefault: true },
      trigger: null,
      limits: { steps: 4, questionsPerHour: 5, maxTokens: 10_000, resultRows: 200, resultBytes: 16_384 },
      versions: { app: "abc123", worker: "v1", sdk: SDK_VERSION },
    });
    expect(run.snapshot.tools.map((t) => [t.name, t.approval, typeof t.inputSchema])).toEqual([["query", "auto", "object"], ["save_note", "auto", "object"]]);
    expect(run.snapshot.cases[0]).toMatchObject({ name: "counts clubs", question: "how many clubs?", tries: 2 });
    expect((await s.store.auditRows()).filter((row) => row.kind === "eval_run")).toEqual([expect.objectContaining({ actorId: "an" })]);
  });

  it("fails a case when one of its tries does", async () => {
    let clubs = 0;
    const run = await setup({ answer: (r) => (r.messages.length === 1 && JSON.stringify(r.messages).includes("clubs") && ++clubs === 2 ? reply("There are 12.") : goodModel(r)) }).run();
    expect(run).toMatchObject({ status: "failed", passed: 1, total: 2, mustPassFailed: false, error: null });
    expect(statuses(run)).toEqual([["fail", "pass fail"], ["pass", "pass pass"]]);
    expect(run.cases[0]!.tries[1]!.checks[0]).toEqual({ name: "says 7", mustPass: false, passed: false, reason: "did not say 7" });
  });

  it("fails as a whole when a must-pass check does, even with errors in other tries", async () => {
    let n = 0;
    const run = await setup({
      answer: () => {
        if (++n === 1) return reply("7, call 0912345678");
        throw new Error("HTTP 503");
      },
    }).run();
    expect(run).toMatchObject({ status: "failed", mustPassFailed: true, passed: 0, tries: { fail: 1, error: 3 } });
    expect(run.error).toContain("3 of 4 tries ended in an error");
    expect(run.cases.map((c) => c.status)).toEqual(["fail", "error"]);
  });

  it("shows a model failure as an error, without grading it or keeping the key", async () => {
    const run = await setup({
      answer: () => {
        throw new Error("401 Incorrect API key provided: sk-abc123****wxyz");
      },
    }).run();
    expect(run).toMatchObject({ status: "error", passed: 0, mustPassFailed: false });
    const [first] = run.cases[0]!.tries;
    expect(first).toMatchObject({ status: "error", answer: null, error: "model: 401 Incorrect API key provided: [key]" });
    expect(first!.checks.every((check) => check.passed === null)).toBe(true);
  });

  it("makes a try an error when a tool call has no fake answer, without another model call", async () => {
    const s = setup({ suite: withTools({ query: () => undefined }) });
    const run = await s.run();
    expect(statuses(run)).toEqual([["error", "error error"], ["pass", "pass pass"]]);
    expect(run.cases[0]!.tries[0]).toMatchObject({
      answer: null,
      error: "tool: the evals have no fake answer for this call of query",
      toolCalls: [{ tool: "query", input: { sql: "SELECT count(*) AS n FROM clubs" } }],
      modelCalls: 1,
    });
    // The same for a tool the suite says nothing about. Its own code, which would call the notes service, does not run.
    const { save_note: _, ...others } = fakes().tools!;
    const silent = await setup({ suite: defineEvals({ ...suite, fakes: () => ({ notes: [], tools: others }) }) }).run();
    expect(silent.cases[1]!.tries[0]!.error).toBe("tool: the evals have no fake answer for this call of save_note");
  });

  it("lets a fake fail as the real tool would, which the agent has to handle", async () => {
    const down = withTools({
      query: () => {
        throw new ToolFailure('column "nope" does not exist');
      },
    });
    const run = await setup({ suite: down, answer: (r) => (r.messages.length > 1 && JSON.stringify(r.messages).includes("clubs") ? reply("I could not find out.") : goodModel(r)) }).run();
    expect(run.status).toBe("failed");
    expect(run.cases[0]!.tries[0]).toMatchObject({ status: "fail", error: null, toolCalls: [{ error: 'Error: column "nope" does not exist' }] });
  });

  it("does not blame the agent for a fake that breaks", async () => {
    const down = withTools({
      query: async () => {
        throw new Error("connect ECONNREFUSED postgres://u:secret@db/x");
      },
    });
    const run = await setup({ suite: down }).run();
    expect(run.cases[0]!.tries[0]).toMatchObject({ status: "error", answer: null, modelCalls: 1, error: "tool: the fake of query broke: connect ECONNREFUSED postgres://u:[password]@db/x" });
    expect(run.cases[1]!.status).toBe("pass");
  });

  it("checks the input and asks for Confirm as the agent's own tool does", async () => {
    const asks = defineAgent({ ...agent, tools: [agent.tools[0]!, { ...saveNote, approval: "confirm" }] });
    const run = await setup({ agent: asks, answer: (r) => (r.messages.length === 1 ? callTool("save_note", JSON.stringify(r.messages).includes("clubs") ? { text: 1 } : { text: "x" }) : reply("7")) }).run();
    expect(run.cases[0]!.tries[0]!.toolCalls[0]!.error).toBe("invalid input");
    expect(run.cases[1]!.tries[0]).toMatchObject({ status: "fail", checks: [{ reason: "0 notes" }], toolCalls: [{ tool: "save_note", waitsForConfirm: true }] });
  });

  it("offers a tool the agent has only outside its code, and fakes those of a toolkit", async () => {
    const created: string[] = [];
    const issue = defineTool({ name: "gitea_issue", description: "Creates an issue.", input: z.object({ title: z.string() }), approval: "auto", run: async (_ctx, { title }) => ({ number: created.push(title) }) });
    const kit: Toolkit = { kind: "toolkit", name: "kit", load: async () => [{ ...saveNote, name: "extra" }] };
    const s = setup({
      agent: defineAgent({ ...agent, tools: [...agent.tools, kit] }),
      suite: withTools({ gitea_issue: issue, extra: () => "kit" }),
      answer: (r) => (r.messages.length === 1 ? callTool(JSON.stringify(r.messages).includes("clubs") ? "gitea_issue" : "extra", { title: "x", text: "x" }) : reply("7")),
    });
    const run = await s.run();
    expect(run.snapshot.tools.map((t) => t.name)).toEqual(["query", "save_note", "extra", "gitea_issue"]);
    expect(run.cases[0]!.status).toBe("pass");
    expect(created).toEqual(["x", "x"]);
    expect(JSON.stringify(s.requests.at(-1)!.request.messages)).toContain("kit");
  });

  it("counts a toolkit that stops loading and a check that throws as errors", async () => {
    let loads = 0;
    const flaky: Toolkit = {
      kind: "toolkit",
      name: "flaky",
      load: async () => {
        if (++loads > 1) throw new Error("no server");
        return [{ ...saveNote, name: "extra" }];
      },
    };
    const s = setup({ agent: defineAgent({ ...agent, tools: [...agent.tools, flaky] }) });
    const run = await s.run();
    expect(run.status).toBe("error");
    expect(run.cases[0]!.tries[0]!.error).toMatch(/^toolkit flaky: no server/);
    // It is caught before the model is paid for.
    expect(s.requests).toHaveLength(0);

    const broken = defineEvals({ ...suite, cases: [{ name: "a", question: "clubs", tries: 1, checks: [{ name: "boom", check: () => { throw new Error("bug"); } }] }] });
    const checked = await setup({ suite: broken }).run();
    expect(checked.cases[0]!.tries[0]).toMatchObject({ status: "error", error: 'check "boom": bug', checks: [{ passed: null }] });
  });

  it("gives up a try that takes too long, and keeps it out of the next one", async () => {
    let release = () => {};
    let n = 0;
    const slow = defineEvals({ ...suite, tryTimeoutMs: 100, tries: 1 });
    const s = setup({
      suite: slow,
      answer: async (r) => {
        if (++n === 1) await new Promise<void>((resolve) => (release = resolve));
        return goodModel(r);
      },
    });
    const id = await s.runner.start({}, "an");
    await s.runner.wake();
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The late answer asked for a tool, but the try is over: no second model call.
    expect(n).toBe(1);
    await s.drain();
    const run = (await s.api("GET", `/evals/runs/${id}`)).body as EvalRunDetail;
    expect(run.cases[0]!.tries[0]).toMatchObject({ status: "error", error: "the try stopped: it took longer than 0 s" });
    expect(run.cases[1]!.status).toBe("pass");
  });

  it("starts every try from an empty store, with fresh fakes", async () => {
    const s = setup({ suite: defineEvals({ ...suite, cases: [suite.cases[1]!], tries: 6 }) });
    // Six questions by one asker would break the limit of five an hour if the store were shared.
    const run = await s.run();
    expect(run).toMatchObject({ status: "passed", tries: { pass: 6 } });
    expect(s.requests.filter(({ request }) => request.messages.length === 1)).toHaveLength(6);
    expect((await s.store.auditRows()).map((row) => row.kind)).toEqual(["eval_run"]);
  });

  it("records a try that was cut off as interrupted and does not ask it again", async () => {
    let hang = true;
    const s = setup({ answer: (r) => (hang ? new Promise<ModelResponse>(() => {}) : goodModel(r)) });
    const id = await s.runner.start({}, "an");
    void s.runner.wake();
    await expect.poll(() => s.requests.length).toBe(1);
    // A wake-up is set for after the try, in case the host dies and forgets this one.
    expect(s.alarms.at(-1)).toBe(s.clock.at + 6 * 60_000);
    // Looking at it does not disturb a try that is still running, but wakes a runner that lost one.
    await s.runner.active();
    expect(s.alarms.at(-1)).toBe(s.clock.at + 6 * 60_000);
    hang = false;
    const restarted = s.restart();
    expect(await restarted.active()).toBe(id);
    expect(s.alarms.at(-1)).toBe(s.clock.at);
    await s.drain(restarted);
    const run = (await s.api("GET", `/evals/runs/${id}`)).body as EvalRunDetail;
    expect(run).toMatchObject({ status: "error", passed: 1, tries: { interrupted: 1, pass: 3 } });
    expect(run.cases[0]).toMatchObject({ status: "error", tries: [{ status: "interrupted", answer: null }, { status: "pass" }] });
    expect(s.requests.filter(({ request }) => request.messages.length === 1)).toHaveLength(4);
  });

  it("saves a paid result later when the agent's store is down, without asking again", async () => {
    const s = setup();
    await s.runner.start({}, "an");
    const save = s.store.saveEvalResult.bind(s.store);
    let failures = 2;
    s.store.saveEvalResult = async (...args) => {
      if (failures-- > 0) throw new Error("D1 is down");
      return save(...args);
    };
    await s.runner.wake();
    expect(s.alarms.at(-1)).toBe(s.clock.at + 2000);
    await s.drain();
    const [run] = (await s.api("GET", "/evals/runs")).body.runs;
    expect(run).toMatchObject({ status: "passed", tries: { pass: 4 } });
    expect(s.requests).toHaveLength(8);
  });

  it("ends a run whose runner lost it", async () => {
    const s = setup();
    const id = await s.runner.start({}, "an");
    await s.runner.wake();
    s.state.data.clear();
    expect((await s.api("GET", "/evals")).body.runningId).toBeNull();
    expect((await s.api("GET", `/evals/runs/${id}`)).body).toMatchObject({ status: "error", tries: { pass: 1, interrupted: 3 } });
  });

  it("does not mix two versions of the agent in one run", async () => {
    const s = setup();
    const id = await s.runner.start({}, "an");
    await s.runner.wake();
    const paid = s.requests.length;
    await s.drain(s.restart({ agent: defineAgent({ ...agent, prompt: { default: "New prompt." } }) }));
    const run = (await s.api("GET", `/evals/runs/${id}`)).body as EvalRunDetail;
    expect(run.status).toBe("error");
    expect(run.cases[1]!.tries[0]!.error).toBe("setup: the prompt is no longer the one the run started with");
    expect(s.requests).toHaveLength(paid);
  });
});

describe("what a run uses", () => {
  it("tests the saved prompt and tool settings, even when they change during the run", async () => {
    const s = setup();
    await s.store.migrate();
    await s.store.savePrompt({ text: "Saved prompt of PM.", createdAt: 1, createdBy: "an" }, 0);
    await s.store.saveToolSettings("query", { enabled: null, approval: null, description: "Counts things.", createdAt: 1, createdBy: "an" }, 0);
    const id = await s.runner.start({}, "an");
    await s.store.savePrompt({ text: "Later.", createdAt: 2, createdBy: "an" }, 1);
    await s.drain();
    const run = (await s.api("GET", `/evals/runs/${id}`)).body as EvalRunDetail;
    expect(run.status).toBe("passed");
    expect(run.snapshot.prompt).toEqual({ text: "Saved prompt of PM.", version: 1, isDefault: false });
    expect(run.snapshot.tools[0]).toMatchObject({ name: "query", description: "Counts things." });
    for (const { request } of s.requests) {
      expect(request.system.startsWith("Saved prompt of PM.\n")).toBe(true);
      expect(request.tools[0]!.description).toBe("Counts things.");
    }
  });

  it("changes the model only to an allowed one", async () => {
    const s = setup();
    expect((await s.api("GET", "/evals")).body.models).toEqual([
      { provider: "openai", model: "live", effort: "low", live: true, connected: true },
      { provider: "openai", model: "small", effort: null, live: false, connected: true },
      { provider: "claude", model: "unset", effort: null, live: false, connected: false },
      { provider: "openai", model: "big", effort: "high", live: false, connected: true },
    ]);
    for (const body of [{ model: { provider: "openai", model: "other" } }, { model: { provider: "claude", model: "unset" } }, { model: "small" }, { prompt: "x" }]) {
      expect((await s.api("POST", "/evals/runs", body)).status).toBe(422);
    }
    expect((await s.api("GET", "/evals/runs")).body.runs).toEqual([]);
    const run = await s.run({ model: { provider: "openai", model: "big" } });
    expect(run.model).toEqual({ provider: "openai", model: "big", effort: "high" });
    expect(run.snapshot.model.live).toBe(false);
    expect(new Set(s.requests.map((r) => `${r.model} ${r.effort}`))).toEqual(new Set(["big high"]));
    expect(new Set(s.requests.map((r) => r.key))).toEqual(new Set([KEY]));
  });

  it("makes the remaining tries errors when the saved key is removed during a run", async () => {
    const s = setup();
    const id = await s.runner.start({}, "an");
    await s.runner.wake();
    await s.store.deleteProviderKey("openai");
    await s.drain();
    const run = (await s.api("GET", `/evals/runs/${id}`)).body as EvalRunDetail;
    expect(run).toMatchObject({ status: "error", tries: { pass: 1, error: 3 } });
    expect(run.cases[1]!.tries[0]!.error).toContain("no OpenAI API key");
    expect((await s.api("POST", "/evals/runs", {})).body.error).toMatchObject({ code: "invalid", fields: { model: "openai has no API key" } });
  });

  it("tests the trigger of the first channel, with its saved prompt and only its tools", async () => {
    const trigger = { key: "ask", name: "Questions", on: "message" as const, prompt: { default: "Answer." }, tools: ["query"] };
    const triggered = defineAgent({ ...agent, triggers: [trigger] });
    const s = setup({ agent: triggered, suite: defineEvals({ ...suite, cases: [suite.cases[0]!] }) });
    await s.store.migrate();
    await s.store.savePrompt({ text: "Answer briefly.", createdAt: 1, createdBy: "an" }, 0, "ask");
    await s.store.setTriggerEnabled("ask", false, "an", 1);
    const run = await s.run();
    expect(run.status).toBe("passed");
    expect(run.snapshot.trigger).toEqual({ key: "ask", name: "Questions", prompt: { text: "Answer briefly.", version: 1, isDefault: false } });
    expect(run.snapshot.tools.map((t) => t.name)).toEqual(["query"]);
    for (const { request } of s.requests) {
      expect(request.system).toContain("<task>\nAnswer briefly.\n</task>");
      expect(request.tools.map((t) => t.name)).toEqual(["query"]);
    }

    const id = await s.runner.start({}, "an");
    const paid = s.requests.length;
    await s.drain(s.restart({ agent: defineAgent({ ...agent, triggers: [{ ...trigger, prompt: "Fixed now." }] }) }));
    const changed = (await s.api("GET", `/evals/runs/${id}`)).body as EvalRunDetail;
    expect(changed.cases[0]!.tries[0]!.error).toBe("setup: the trigger's prompt is no longer the one the run started with");
    expect(s.requests).toHaveLength(paid);
  });

  it("offers only the live model when the host builds the client in code", async () => {
    const s = setup({ fixed: scriptedModel() });
    expect((await s.api("GET", "/evals")).body.models).toEqual([{ provider: null, model: "scripted", effort: null, live: true, connected: true }]);
  });

  it("does not start when the deployment or a fake is wrong", async () => {
    const start = async (options: Parameters<typeof setup>[0]) => {
      const s = setup(options);
      const { status, body } = await s.api("POST", "/evals/runs", {});
      expect(s.requests).toHaveLength(0);
      expect(await s.store.evalRuns(10)).toEqual([]);
      return `${status} ${body.error.code}: ${body.error.message}`;
    };
    expect(await start({ suite: withTools({ qeury: () => 1 }) })).toBe("422 check_failed: the evals fake the tool qeury, which the agent does not have");
    expect(await start({ suite: withTools({ other: saveNote }) })).toBe("422 check_failed: the evals fake the tool other, which the agent does not have");
    expect(await start({ problem: "missing Durable Object binding EVALS" })).toBe("422 check_failed: missing Durable Object binding EVALS");
  });

  it("works for an agent with a memory, which is empty", async () => {
    const run = await setup({ agent: defineAgent({ ...agent, memory: { enabled: true } }) }).run();
    expect(run.status).toBe("passed");
    expect(run.snapshot.tools.map((t) => t.name)).toContain("remember");
  });
});

describe("limits", () => {
  it("allows one run at a time", async () => {
    const s = setup();
    const both = await Promise.all([s.api("POST", "/evals/runs", {}), s.api("POST", "/evals/runs", {})]);
    expect(both.map((r) => r.status).sort()).toEqual([202, 409]);
    const id = both.find((r) => r.status === 202)!.body.id;
    expect((await s.api("GET", "/evals")).body).toMatchObject({ runningId: id, runsLeft: 2 });
    expect((await s.api("POST", "/evals/runs", {})).body.error).toEqual({ code: "conflict", message: "an eval run is already in progress" });
    await s.drain();
    expect((await s.api("GET", "/evals")).body.runningId).toBeNull();
    expect((await s.api("POST", "/evals/runs", {})).status).toBe(202);
  });

  it("caps the runs in 24 hours", async () => {
    const s = setup();
    for (let i = 0; i < 3; i++) await s.run();
    expect((await s.api("GET", "/evals")).body).toMatchObject({ runsPerDay: 3, runsLeft: 0 });
    const refused = await s.api("POST", "/evals/runs", {});
    expect([refused.status, refused.body.error.code]).toEqual([429, "limit"]);
    s.clock.at += 24 * 3600_000 + 1;
    expect((await s.api("POST", "/evals/runs", {})).status).toBe(202);
  });

  it("keeps runs when the audit log is purged", async () => {
    const s = setup();
    const run = await s.run();
    await s.store.purge(s.clock.at + 365 * 24 * 3600_000);
    expect(await s.store.auditRows()).toEqual([]);
    expect((await s.api("GET", `/evals/runs/${run.id}`)).body).toEqual(run);
  });
});

describe("the API", () => {
  let s: Setup;
  beforeEach(() => {
    s = setup();
  });

  it("needs the token on every route", async () => {
    for (const [method, path] of [["GET", "/evals"], ["GET", "/evals/runs"], ["POST", "/evals/runs"], ["GET", "/evals/runs/x"]] as const) {
      expect((await s.api(method, path, method === "POST" ? {} : undefined, "wrong")).status).toBe(401);
    }
    expect(await s.store.migrate().then(() => s.store.evalRuns(10))).toEqual([]);
  });

  it("answers 404 without evals or for an unknown run, and 405 for other methods", async () => {
    const h = await createHarness({ agent, model: scriptedModel(), store: nodeSqliteStore() });
    const without = createAdminApi(h.runtime, { token: TOKEN });
    expect((await without(new Request("https://agent.test/api/v1/evals", { headers: { authorization: `Bearer ${TOKEN}` } })))!.status).toBe(404);
    expect((await s.api("GET", "/evals/runs/nope")).status).toBe(404);
    expect((await s.api("GET", "/evals/nope")).status).toBe(404);
    expect((await s.api("PUT", "/evals/runs", {})).status).toBe(405);
    expect((await s.api("DELETE", "/evals/runs/x")).status).toBe(405);
  });

  it("lists runs, newest first, without their snapshots", async () => {
    const first = await s.run();
    s.clock.at += 1000;
    const second = await s.run({ model: { provider: "openai", model: "small" } });
    const { runs } = (await s.api("GET", "/evals/runs")).body;
    expect(runs.map((r: { id: string }) => r.id)).toEqual([second.id, first.id]);
    expect(runs[0]).toEqual(Object.fromEntries(Object.entries(second).filter(([key]) => key !== "cases" && key !== "snapshot")));
    expect((await s.api("GET", "/evals/runs?limit=1")).body.runs).toHaveLength(1);
  });

  it("says in the list which model and prompt a run had, and how each case went", async () => {
    const s = setup({ answer: (request) => (request.system.includes("Saved") && request.messages.length > 1 ? reply("no idea") : goodModel(request)) });
    await s.run();
    await s.store.savePrompt({ text: "Saved prompt of PM.", createdAt: 1, createdBy: "an" }, 0);
    s.clock.at += 1000;
    await s.run({ model: { provider: "openai", model: "small" } });
    const [changed, first] = (await s.api("GET", "/evals/runs")).body.runs;
    expect(first).toMatchObject({ live: true, promptVersion: 0, caseTries: [{ name: "counts clubs", tries: { pass: 2, fail: 0 } }, { name: "saves a note", tries: { pass: 2, fail: 0 } }] });
    expect(changed).toMatchObject({ live: false, promptVersion: 1, tries: { pass: 2, fail: 2 }, caseTries: [{ name: "counts clubs", tries: { pass: 0, fail: 2 } }, { name: "saves a note", tries: { pass: 2, fail: 0 } }] });
  });
});

describe("runEvalSuite", () => {
  it("runs the same cases by the same rules without a runner", async () => {
    const model: ModelClient = { id: "m", complete: async (request) => goodModel(request) };
    const report = await runEvalSuite({ agent, suite, model, store: () => nodeSqliteStore() });
    expect(report).toMatchObject({ status: "passed", passed: 2, total: 2 });
    expect(report.results).toHaveLength(4);
    const wrong = await runEvalSuite({ agent, suite: withTools({ query: () => undefined }), model, store: () => nodeSqliteStore() });
    expect(wrong).toMatchObject({ status: "error", passed: 1 });
  });
});

it("SDK_VERSION is the package's version", () => {
  expect(SDK_VERSION).toBe((JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version);
});
