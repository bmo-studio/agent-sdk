import { redactKeys } from "../models/provider-message.js";
import type { ModelClient, ModelRequest, ModelToolSpec } from "../models/types.js";
import type { PgClient, SqlSource, SqlStore } from "../ports.js";
import type { Agent, Tool, TriggerDefinition } from "../runtime/define.js";
import { operatorTask } from "../runtime/runtime.js";
import { AgentStore, type EvalCheckResult, type EvalResultRow, type EvalToolCall, type ToolSettingsVersion } from "../store-sql/index.js";
import { createHarness, type Harness } from "../testing/harness.js";
import { summarize, type EvalSummary } from "./status.js";
import { DEFAULT_EVAL_TRY_TIMEOUT_MS, triesOf, type EvalFakes, type EvalSuite, type EvalSuiteCase } from "./suite.js";

export type EvalTryResult = Omit<EvalResultRow, "position" | "caseName" | "tryNumber" | "startedAt" | "durationMs"> & {
  startedAt: number;
  durationMs: number;
};

const MAX_ANSWER = 16_000;
const MAX_INPUT = 8_000;
const MAX_ERROR = 2_000;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** What people saved for the live agent, which an eval tests in place of the code's defaults. */
export interface SavedSetup {
  /** `null` uses the default from code. */
  prompt: string | null;
  /** The same for the trigger that `evalTrigger` finds. */
  triggerPrompt?: string | null;
  tools: ToolSettingsVersion[];
}

/** The prompt and tools a run was started with. A try that would use others, after a deploy, is an error. */
export interface ExpectedSetup {
  prompt: string;
  triggerPrompt: string | null;
  tools: ModelToolSpec[];
}

/** The message trigger the questions run on: they are asked in the first of the agent's channels. */
export function evalTrigger(agent: Agent): TriggerDefinition | undefined {
  const channel = agent.access.channels[0]!;
  return agent.triggers?.find((trigger) => (trigger.channels ?? agent.access.channels).includes(channel));
}

export interface EvalTryOptions {
  agent: Agent;
  suite: EvalSuite;
  evalCase: EvalSuiteCase;
  model: ModelClient;
  /** The test databases, by source name. Each must be the one `suite.databases` names. */
  sql?: SqlSource;
  /** An empty store, for this try only. */
  store: SqlStore;
  saved?: SavedSetup;
  expected?: ExpectedSetup;
  /** Removes secrets from an error before it is kept. */
  redact?: (text: string) => string;
  now?: () => number;
}

/** SQLSTATEs that say the server, not the query, is at fault: connection, resources, shutdown, system, internal. */
const SERVER_FAULT = /^(08|53|57P|58|XX)/;

/** Postgres refused the query itself, which is the model's doing. Errors without a SQLSTATE come from the connection. */
function isQueryError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^(?=.*\d)[0-9A-Z]{5}$/.test(code) && !SERVER_FAULT.test(code);
}

/**
 * The suite's test databases and nothing else: every new connection must be to the database the suite names for its source.
 * `onError` hears of each failure of the database, but not of a bad query.
 */
export function testSource(databases: Record<string, string>, inner: SqlSource | undefined, onError: (error: unknown) => void = () => {}): SqlSource {
  async function connect(name: string): Promise<PgClient> {
    const expected = Object.hasOwn(databases, name) ? databases[name] : undefined;
    if (!expected || !inner) throw new Error(`the evals have no test database for the source ${name}`);
    const client = await inner.connect(name);
    try {
      const { rows } = await client.query("SELECT current_database() AS name");
      if (rows[0]?.name !== expected) throw new Error(`the source ${name} is connected to "${String(rows[0]?.name)}", not to the test database "${expected}"`);
    } catch (error) {
      await client.release().catch(() => {});
      throw error;
    }
    return {
      query: (text, values) =>
        client.query(text, values).catch((error: unknown) => {
          if (!isQueryError(error)) onError(error);
          throw error;
        }),
      release: () => client.release(),
    };
  }
  return {
    names: () => Object.keys(databases),
    connect: (name) =>
      connect(name).catch((error: unknown) => {
        onError(error);
        throw error;
      }),
  };
}

const specOf = ({ name, description, inputSchema }: ModelToolSpec | Tool): ModelToolSpec => ({ name, description, inputSchema });

async function openHarness(options: Pick<EvalTryOptions, "agent" | "store" | "saved">, model: ModelClient, fakes: EvalFakes, sql: SqlSource, now: number): Promise<Harness> {
  const { agent, saved } = options;
  const store = new AgentStore(options.store, agent.name);
  await store.migrate();
  if (saved?.prompt != null) await store.savePrompt({ text: saved.prompt, createdAt: now, createdBy: "evals" }, 0);
  const trigger = evalTrigger(agent);
  if (trigger && saved?.triggerPrompt != null) await store.savePrompt({ text: saved.triggerPrompt, createdAt: now, createdBy: "evals" }, 0, trigger.key);
  for (const { tool, ...settings } of saved?.tools ?? []) await store.saveToolSettings(tool, settings, 0);
  // No `outbound`, and none of the servers admins added: an eval can reach only its fakes.
  return createHarness({
    agent,
    model,
    store: options.store,
    sql,
    ...(fakes.services ? { services: fakes.services } : {}),
    secrets: fakes.secrets ?? {},
    now,
  });
}

/** The prompt and tools that a try with these options would use, and the toolkits that do not load. Calls no model. */
export async function describeSetup(options: Pick<EvalTryOptions, "agent" | "suite" | "store" | "saved">): Promise<{ prompt: string; triggerPrompt: string | null; tools: Tool[]; errors: string[] }> {
  const model: ModelClient = {
    id: "none",
    complete: async () => {
      throw new Error("no model is called here");
    },
  };
  const harness = await openHarness(options, model, options.suite.fakes?.() ?? {}, testSource({}, undefined), Date.now());
  const trigger = evalTrigger(options.agent);
  const all = await harness.runtime.tools();
  const tools = trigger ? all.filter((tool) => trigger.tools.includes(tool.name)) : all;
  const failed = (await harness.audit()).filter((row) => row.kind === "error");
  return {
    prompt: await harness.runtime.prompt.current(),
    triggerPrompt: trigger ? await harness.runtime.triggers.prompt(trigger.key).current() : null,
    tools,
    errors: failed.map((row) => `${String(row.data.toolkit)}: ${String(row.data.error)}`),
  };
}

/** A store that stops working once its try is over, so that a try given up cannot write into the next one's. */
function whileOpen(store: SqlStore, assertOpen: () => void): SqlStore {
  return {
    run: async (sql, params) => (assertOpen(), store.run(sql, params)),
    all: async (sql, params) => (assertOpen(), store.all(sql, params)),
    exec: async (sql) => (assertOpen(), store.exec(sql)),
  };
}

function toolCallsOf(rows: Awaited<ReturnType<Harness["audit"]>>): EvalToolCall[] {
  return rows
    .filter((row) => row.kind === "tool_call" || (row.kind === "confirmation" && row.data.status === "requested"))
    .map(({ kind, data }) => {
      const input = JSON.stringify(data.input ?? null);
      return {
        tool: String(data.tool),
        input: input.length > MAX_INPUT ? `${input.slice(0, MAX_INPUT)}…` : (data.input ?? null),
        error: data.error == null ? null : String(data.error).slice(0, MAX_ERROR),
        waitsForConfirm: kind === "confirmation",
      };
    });
}

/**
 * Asks one question on a fresh harness and checks the answer. It never throws. A failure of the model, the database,
 * a toolkit or a check is an `error`, whatever the agent answered: it does not say whether the agent is right.
 */
export async function runEvalTry(options: EvalTryOptions): Promise<EvalTryResult> {
  const { agent, suite, evalCase, expected } = options;
  const now = options.now ?? (() => Date.now());
  const redact = options.redact ?? redactKeys;
  const startedAt = now();
  const errors: string[] = [];
  const fail = (what: string, error: unknown) => {
    const text = `${what}: ${message(error)}`;
    if (!errors.includes(text)) errors.push(text);
  };
  const usage = { modelCalls: 0, inputTokens: 0, outputTokens: 0 };
  let open = true;
  const assertOpen = () => {
    if (!open) throw new Error("this try is over");
  };

  function assertExpected(request: ModelRequest): void {
    if (!expected) return;
    if (!request.system.startsWith(`${expected.prompt}\n`)) throw new Error("the prompt is no longer the one the run started with");
    if (expected.triggerPrompt !== null && !request.system.endsWith(`\n${operatorTask(expected.triggerPrompt)}`)) throw new Error("the trigger's prompt is no longer the one the run started with");
    if (JSON.stringify(request.tools.map(specOf)) !== JSON.stringify(expected.tools)) throw new Error("the tools are no longer the ones the run started with");
  }

  const model: ModelClient = {
    id: options.model.id,
    ...(options.model.provider ? { provider: options.model.provider } : {}),
    async complete(request) {
      assertOpen();
      try {
        assertExpected(request);
      } catch (error) {
        fail("setup", error);
        throw error;
      }
      usage.modelCalls++;
      try {
        const response = await options.model.complete(request);
        usage.inputTokens += response.usage.inputTokens;
        usage.outputTokens += response.usage.outputTokens;
        return response;
      } catch (error) {
        fail("model", error);
        throw error;
      }
    },
  };
  const source = testSource(suite.databases ?? {}, options.sql, (error) => fail("database", error));
  const sql: SqlSource = { names: source.names, connect: async (name) => (assertOpen(), source.connect(name)) };

  let answer: string | null = null;
  let toolCalls: EvalToolCall[] = [];
  let checks: EvalCheckResult[] = evalCase.checks.map(({ name, mustPass }) => ({ name, mustPass: mustPass === true, passed: null, reason: null }));

  async function ask(): Promise<void> {
    const fakes = suite.fakes?.() ?? {};
    const harness = await openHarness({ ...options, store: whileOpen(options.store, assertOpen) }, model, fakes, sql, startedAt);
    await harness.start();
    const question = await harness.say(evalCase.question, { as: harness.staff });
    const text = harness
      .repliesAfter(question)
      .map((m) => m.content ?? "")
      .join("\n");
    const audit = await harness.audit();
    assertOpen();
    for (const { kind, data } of audit) {
      const detail = String(kind === "refusal" ? data.reason : data.error).replace(/^\w*Error: /, "");
      if (kind === "error" && data.toolkit) errors.unshift(`toolkit ${String(data.toolkit)}: ${detail}`);
      else if (kind === "error" && !errors.some((known) => known.endsWith(detail))) fail("agent", detail);
      if (kind === "refusal") fail("the agent refused the question", detail);
    }
    if (!audit.some((row) => row.kind === "reply")) {
      if (!errors.length) fail("agent", "it did not answer");
      return;
    }
    answer = text;
    const graded: EvalCheckResult[] = [];
    for (const check of evalCase.checks) {
      const base = { name: check.name, mustPass: check.mustPass === true };
      try {
        const verdict = await check.check(text, { harness, fakes });
        graded.push({ ...base, passed: verdict === true, reason: typeof verdict === "string" ? redact(verdict).slice(0, MAX_ERROR) : null });
      } catch (error) {
        assertOpen();
        fail(`check "${check.name}"`, error);
        graded.push({ ...base, passed: null, reason: null });
      }
    }
    assertOpen();
    checks = graded;
  }

  const limit = suite.tryTimeoutMs ?? DEFAULT_EVAL_TRY_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const asked = ask();
    asked.catch(() => {});
    await Promise.race([
      asked,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`it took longer than ${Math.round(limit / 1000)} s`)), limit);
      }),
    ]);
  } catch (error) {
    fail("the try stopped", error);
  } finally {
    clearTimeout(timer);
    open = false;
  }
  try {
    toolCalls = toolCallsOf(await new AgentStore(options.store, agent.name).auditRows());
  } catch (error) {
    fail("store", error);
  }
  return {
    status: errors.length ? "error" : checks.every((check) => check.passed) ? "pass" : "fail",
    checks,
    answer: answer === null ? null : (answer as string).slice(0, MAX_ANSWER),
    toolCalls,
    startedAt,
    durationMs: now() - startedAt,
    ...usage,
    error: errors.length ? redact(errors.join("; ")).slice(0, MAX_ERROR) : null,
  };
}

export interface EvalSuiteReport extends EvalSummary {
  results: EvalResultRow[];
}

/** Runs a whole suite at once, for a command line or CI, by the same rules as the runs in the admin. Saves nothing. */
export async function runEvalSuite(
  options: Omit<EvalTryOptions, "evalCase" | "store" | "suite"> & {
    suite: EvalSuite;
    /** Returns a new, empty store for every try, such as `nodeSqliteStore()`. */
    store: () => SqlStore;
    onResult?: (result: EvalResultRow) => void;
  },
): Promise<EvalSuiteReport> {
  const { suite, store, onResult, ...rest } = options;
  const results: EvalResultRow[] = [];
  for (const evalCase of suite.cases) {
    for (let tryNumber = 1; tryNumber <= triesOf(suite, evalCase); tryNumber++) {
      const result = { position: results.length, caseName: evalCase.name, tryNumber, ...(await runEvalTry({ ...rest, suite, evalCase, store: store() })) };
      results.push(result);
      onResult?.(result);
    }
  }
  return { ...summarize(results), results };
}
