import { z } from "zod";
import { redactKeys } from "../models/provider-message.js";
import type { KeyValue, SqlSource, SqlStore } from "../ports.js";
import type { Agent, AgentLimits, Approval } from "../runtime/define.js";
import { parseInput } from "../runtime/input.js";
import type { ModelService, ModelView } from "../runtime/model-service.js";
import { ScheduleError } from "../runtime/schedule-service.js";
import { randomId } from "../runtime/text.js";
import { DEFAULT_RESULT_LIMITS } from "../runtime/truncate.js";
import type { JsonSchema } from "../models/types.js";
import type { AgentStore, EvalRunRow } from "../store-sql/index.js";
import { SDK_VERSION } from "../version.js";
import { summarize } from "./status.js";
import { DEFAULT_EVAL_RUNS_PER_DAY, DEFAULT_EVAL_TRY_TIMEOUT_MS, triesOf, type EvalSuite } from "./suite.js";
import { describeSetup, evalTrigger, runEvalTry, testSource, type EvalTryResult, type SavedSetup } from "./try.js";

const DAY = 24 * 3600_000;
const ACTIVE = "active";
const RETRY_MS = 2_000;
const MAX_RETRY_MS = 5 * 60_000;
/** About an hour of an agent store that cannot be written. */
const MAX_SAVE_FAILURES = 20;

const startInput = z
  .object({
    /** One of the models `GET /evals` lists; left out, the live one. */
    model: z.object({ provider: z.string().min(1).max(64), model: z.string().min(1).max(128) }).strict().optional(),
  })
  .strict();

export type EvalStartInput = z.input<typeof startInput>;

export interface EvalCaseInfo {
  name: string;
  question: string;
  tries: number;
  checks: { name: string; mustPass: boolean }[];
}

/** Everything a run was made with, kept with it: later changes to the agent do not change what it says. */
export interface EvalSnapshot {
  /** `live`: it was the model staff got when the run started. */
  model: { provider: string | null; model: string; effort: string | null; live: boolean };
  /** The exact text used. `version` is the one in the prompt's history, 0 for the default from code. */
  prompt: { text: string; version: number; isDefault: boolean };
  /** The message trigger the questions ran on, whose prompt follows the agent's and whose tools are the only ones; null without one. */
  trigger: { key: string; name: string; prompt: { text: string; version: number; isDefault: boolean } } | null;
  tools: { name: string; description: string; approval: Approval; inputSchema: JsonSchema }[];
  limits: Required<AgentLimits>;
  cases: EvalCaseInfo[];
  databases: Record<string, string>;
  versions: Record<string, string>;
}

export interface EvalModelOption {
  provider: string | null;
  model: string;
  effort: string | null;
  live: boolean;
  /** Whether its provider has an API key that can be used. */
  connected: boolean;
}

/** What a run in progress needs, kept by the host so that it survives a restart. */
interface ActiveRun {
  run: Pick<EvalRunRow, "id" | "startedBy" | "provider" | "model" | "effort" | "total" | "startedAt">;
  snapshot: EvalSnapshot;
  saved: SavedSetup;
  tries: { caseName: string; tryNumber: number }[];
  /** The run is in the agent's store. */
  created: boolean;
  next: number;
  /** Set before a try's first model call and removed with its result, so one found here was cut off. */
  current?: { startedAt: number };
  /** The result of the try `next`, not yet in the agent's store. */
  finished?: EvalTryResult;
  saveFailures: number;
}

/** What a host gives the runner: any place that can keep a little state and call it back, such as a process with a timer. */
export interface EvalHost {
  /** Survives a restart. */
  state: KeyValue;
  /** Calls the runner's `wake()` once at that time, replacing an earlier call. If this does not survive a restart, call `resume()` after one. */
  wakeAt(atMs: number): Promise<void>;
  /** Returns the store of one try, emptied. */
  tryStore(): SqlStore;
}

export interface EvalRunnerDeps {
  agent: Agent;
  suite: EvalSuite;
  /** The live model, and the saved keys of the others. */
  model: Pick<ModelService, "get" | "client">;
  /** The agent's own store, where runs are saved and the live prompt and tool settings are read. */
  store: AgentStore;
  /** The test databases only. */
  sql: SqlSource;
  /** The names of the live SqlSources; each needs a test database. */
  liveSources: string[];
  host: EvalHost;
  clock: { now(): number };
  versions?: Record<string, string>;
  redact?: (text: string) => string;
  log?: (line: string) => void;
}

/** Runs one suite at a time, one try per `wake()`. There must be a single runner for each agent. */
export interface EvalRunner {
  /** Checks that a run may start and starts it. Returns its id. */
  start(input: unknown, actor: string): Promise<string>;
  /** The id of the run in progress. If a restart cut it off, this gets it going again at once. */
  active(): Promise<string | null>;
  /** Runs the next try. It does not throw: a host that retries would pay for the try again. */
  wake(): Promise<void>;
  /** Carries on with a run that was in progress. For hosts whose wake-ups do not survive a restart. */
  resume(): Promise<void>;
}

export function caseInfo(suite: EvalSuite): EvalCaseInfo[] {
  return suite.cases.map((c) => ({
    name: c.name,
    question: c.question,
    tries: triesOf(suite, c),
    checks: c.checks.map(({ name, mustPass }) => ({ name, mustPass: mustPass === true })),
  }));
}

/** The live model first, then the suite's others. A client that the host builds in code cannot be changed. */
export function modelOptions(suite: EvalSuite, live: ModelView): EvalModelOption[] {
  const connected = (provider: string | null) => !live.editable || live.providers.some((p) => p.id === provider && p.connected);
  const others = live.editable ? (suite.models ?? []).filter((m) => m.provider !== live.provider || m.model !== live.model) : [];
  return [
    { provider: live.provider, model: live.model, effort: live.effort, live: true, connected: connected(live.provider) },
    ...others.map((m) => ({ provider: m.provider, model: m.model, effort: m.effort ?? null, live: false, connected: connected(m.provider) })),
  ];
}

export function runsPerDay(suite: EvalSuite): number {
  return suite.runsPerDay ?? DEFAULT_EVAL_RUNS_PER_DAY;
}

/** Runs in the last 24 hours. */
export function recentRuns(store: AgentStore, now: number): Promise<number> {
  return store.evalRunsSince(now - DAY);
}

export function createEvalRunner(deps: EvalRunnerDeps): EvalRunner {
  const { agent, suite, store, host, clock } = deps;
  const { state } = host;
  const log = deps.log ?? (() => {});
  const redact = deps.redact ?? redactKeys;
  const databases = suite.databases ?? {};
  let starting = false;
  let busy = false;

  const active = () => state.get<ActiveRun>(ACTIVE);
  const save = (run: ActiveRun) => state.put(ACTIVE, run);

  async function checkDatabases(): Promise<void> {
    const missing = deps.liveSources.filter((name) => !Object.hasOwn(databases, name));
    if (missing.length) throw new ScheduleError("check_failed", `the evals have no test database for ${missing.join(", ")}`);
    const source = testSource(databases, deps.sql);
    for (const name of source.names()) {
      try {
        await (await source.connect(name)).release();
      } catch (error) {
        throw new ScheduleError("check_failed", redact(error instanceof Error ? error.message : String(error)));
      }
    }
  }

  /** Ends runs that the store still calls running but that this runner no longer has, such as after its state was lost. */
  async function reconcile(activeId: string | undefined): Promise<void> {
    for (const run of await store.runningEvalRuns()) {
      if (run.id === activeId) continue;
      for (const result of await store.evalResults(run.id)) {
        if (result.status !== "queued" && result.status !== "running") continue;
        await store.saveEvalResult(run.id, { ...result, status: "interrupted", error: result.status === "queued" ? "it did not run: the run was cut off" : "it was cut off" });
      }
      await refresh(run.id);
    }
  }

  /** Works out a run's totals from its tries, and ends it when they are all over. */
  async function refresh(runId: string): Promise<boolean> {
    const summary = summarize(await store.evalResults(runId));
    const over = summary.status !== "running";
    await store.updateEvalRun(runId, { ...summary, finishedAt: over ? clock.now() : null });
    return over;
  }

  async function begin(input: unknown, actor: string): Promise<string> {
    const wanted = parseInput(startInput, input).model;
    const running = await active();
    await store.migrate();
    await reconcile(running?.run.id);
    if (running) throw new ScheduleError("conflict", "an eval run is already in progress");
    const cap = runsPerDay(suite);
    if ((await recentRuns(store, clock.now())) >= cap) throw new ScheduleError("limit", `the limit of ${cap} eval runs in 24 hours is reached`);

    const live = await deps.model.get();
    const option = modelOptions(suite, live).find((m) => (wanted ? m.provider === wanted.provider && m.model === wanted.model : m.live));
    if (!option) throw new ScheduleError("invalid", "the request is not valid", { model: "not one of the models the evals may use" });
    if (!option.connected) throw new ScheduleError("invalid", "the request is not valid", { model: `${option.provider} has no API key` });
    await checkDatabases();

    const prompt = typeof agent.prompt === "string" ? undefined : await store.latestPrompt();
    const trigger = evalTrigger(agent);
    const triggerPrompt = trigger && typeof trigger.prompt !== "string" ? await store.latestPrompt(trigger.key) : undefined;
    const saved: SavedSetup = { prompt: prompt?.text ?? null, triggerPrompt: triggerPrompt?.text ?? null, tools: await store.latestToolSettings() };
    const setup = await describeSetup({ agent, suite, store: host.tryStore(), saved });
    if (setup.errors.length) throw new ScheduleError("check_failed", redact(`a toolkit did not load: ${setup.errors.join("; ")}`));

    const cases = caseInfo(suite);
    const { live: isLive, provider, model, effort } = option;
    const run: ActiveRun = {
      run: { id: randomId(), startedBy: actor, provider, model, effort, total: cases.length, startedAt: clock.now() },
      snapshot: {
        model: { provider, model, effort, live: isLive },
        prompt: { text: setup.prompt, version: prompt?.version ?? 0, isDefault: saved.prompt === null },
        trigger: trigger
          ? { key: trigger.key, name: trigger.name, prompt: { text: setup.triggerPrompt!, version: triggerPrompt?.version ?? 0, isDefault: triggerPrompt?.text == null } }
          : null,
        tools: setup.tools.map(({ name, description, approval, inputSchema }) => ({ name, description, approval, inputSchema })),
        limits: {
          ...agent.policy.limits,
          resultRows: agent.policy.limits.resultRows ?? DEFAULT_RESULT_LIMITS.rows,
          resultBytes: agent.policy.limits.resultBytes ?? DEFAULT_RESULT_LIMITS.bytes,
        },
        cases,
        databases,
        versions: { ...suite.versions, ...deps.versions, sdk: SDK_VERSION },
      },
      saved,
      tries: cases.flatMap((c) => Array.from({ length: c.tries }, (_, i) => ({ caseName: c.name, tryNumber: i + 1 }))),
      created: false,
      next: 0,
      saveFailures: 0,
    };
    await save(run);
    // Late enough to leave the rest of this call alone; it carries on if this call is cut off.
    await host.wakeAt(clock.now() + 60_000);
    try {
      await create(run);
    } catch (error) {
      await state.delete(ACTIVE);
      throw error;
    }
    await host.wakeAt(clock.now());
    return run.run.id;
  }

  async function create(run: ActiveRun): Promise<void> {
    await store.createEvalRun(run.run, run.snapshot, run.tries);
    await store.audit(run.run.startedAt, "eval_run", run.run.startedBy, null, { run: run.run.id, ...run.snapshot.model });
    run.created = true;
    await save(run);
  }

  /** Moves a finished try to the agent's store. */
  async function settle(run: ActiveRun): Promise<void> {
    if (!run.finished) return;
    await store.saveEvalResult(run.run.id, { ...run.finished, position: run.next });
    await refresh(run.run.id);
    delete run.finished;
    run.next++;
    run.saveFailures = 0;
    await save(run);
  }

  async function runNext(run: ActiveRun): Promise<EvalTryResult> {
    const { caseName } = run.tries[run.next]!;
    const { snapshot } = run;
    const startedAt = run.current!.startedAt;
    const evalCase = suite.cases.find((c) => c.name === caseName);
    try {
      if (!evalCase) throw new Error("a deploy during the run removed this case");
      const model = await deps.model.client({ provider: run.snapshot.model.provider ?? "", model: run.snapshot.model.model, effort: run.snapshot.model.effort });
      return await runEvalTry({
        agent,
        suite,
        evalCase,
        model,
        sql: deps.sql,
        store: host.tryStore(),
        saved: run.saved,
        expected: { prompt: snapshot.prompt.text, triggerPrompt: snapshot.trigger?.prompt.text ?? null, tools: snapshot.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) },
        redact,
        now: () => clock.now(),
      });
    } catch (error) {
      return notRun(run, "error", redact(error instanceof Error ? error.message : String(error)), startedAt);
    }
  }

  function notRun(run: ActiveRun, status: "error" | "interrupted", error: string, startedAt: number): EvalTryResult {
    const info = run.snapshot.cases.find((c) => c.name === run.tries[run.next]!.caseName);
    return {
      status,
      checks: (info?.checks ?? []).map((check) => ({ ...check, passed: null, reason: null })),
      answer: null,
      toolCalls: [],
      startedAt,
      durationMs: Math.max(0, clock.now() - startedAt),
      modelCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      error,
    };
  }

  async function advance(): Promise<void> {
    const run = await active();
    if (!run) return;
    try {
      if (!run.created) await create(run);
      if (run.current) {
        run.finished = notRun(run, "interrupted", "it was cut off, by a deploy or a restart, and was not asked again", run.current.startedAt);
        delete run.current;
        await save(run);
      }
      await settle(run);
      if (run.next < run.tries.length) {
        const startedAt = clock.now();
        await store.startEvalTry(run.run.id, run.next, startedAt);
        // In case this call never comes back to set the next one.
        await host.wakeAt(startedAt + (suite.tryTimeoutMs ?? DEFAULT_EVAL_TRY_TIMEOUT_MS) + 60_000);
        run.current = { startedAt };
        await save(run);
        const finished = await runNext(run);
        delete run.current;
        run.finished = finished;
        await save(run);
        await settle(run);
      }
    } catch (error) {
      log(`eval run ${run.run.id}: could not save: ${redact(String(error))}`);
      run.saveFailures++;
      if (run.saveFailures >= MAX_SAVE_FAILURES) {
        log(`eval run ${run.run.id} is given up`);
        await state.delete(ACTIVE);
        return;
      }
      await save(run);
      await host.wakeAt(clock.now() + Math.min(RETRY_MS * 2 ** (run.saveFailures - 1), MAX_RETRY_MS));
      return;
    }
    if (run.next < run.tries.length) return host.wakeAt(clock.now());
    await state.delete(ACTIVE);
  }

  return {
    async start(input, actor) {
      if (starting) throw new ScheduleError("conflict", "an eval run is already starting");
      starting = true;
      try {
        return await begin(input, actor);
      } finally {
        starting = false;
      }
    },
    async active() {
      const run = await active();
      if (!starting) {
        await store.migrate();
        await reconcile(run?.run.id);
        // Otherwise it would wait for the wake-up set in case its try never came back.
        if (run?.current && !busy) await host.wakeAt(clock.now());
      }
      return run?.run.id ?? null;
    },
    async resume() {
      if (!busy && (await active())) await host.wakeAt(clock.now());
    },
    async wake() {
      if (busy) return;
      busy = true;
      try {
        await advance();
      } catch (error) {
        log(`eval runner failed: ${redact(String(error))}`);
        await host.wakeAt(clock.now() + MAX_RETRY_MS).catch(() => {});
      } finally {
        busy = false;
      }
    },
  };
}
