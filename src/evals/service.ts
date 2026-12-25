import type { ModelService } from "../runtime/model-service.js";
import { ScheduleError } from "../runtime/schedule-service.js";
import type { AgentStore, EvalCaseTries, EvalCheckResult, EvalResultRow, EvalRunRow, EvalRunStatus, EvalToolCall, EvalTryCounts, EvalTryStatus } from "../store-sql/index.js";
import { caseInfo, modelOptions, recentRuns, runsPerDay, type EvalCaseInfo, type EvalModelOption, type EvalRunner, type EvalSnapshot } from "./runner.js";
import { caseStatus, countTries, type EvalCaseStatus } from "./status.js";
import type { EvalSuite } from "./suite.js";

const DEFAULT_LIST = 50;
const MAX_LIST = 200;

export interface EvalOptionsView {
  /** Why no run can start until the deployment is fixed; null when one can. */
  problem: string | null;
  cases: EvalCaseInfo[];
  /** Tries in a run, over all cases. */
  tries: number;
  /** The live model first. A run may use only these. */
  models: EvalModelOption[];
  /** The test database of each source. */
  databases: Record<string, string>;
  /** The run in progress. */
  runningId: string | null;
  /** Runs allowed in any 24 hours, and how many of them are left now. */
  runsPerDay: number;
  runsLeft: number;
}

export interface EvalRunView {
  id: string;
  /** `error`: some tries say nothing about the agent, so it neither passed nor failed. */
  status: EvalRunStatus;
  startedBy: string;
  model: { provider: string | null; model: string; effort: string | null };
  /** It was the model staff got when the run started. */
  live: boolean;
  /** The prompt's version in its history, 0 for the default from code. */
  promptVersion: number;
  /** Cases whose every try passed, of `total` cases. */
  passed: number;
  total: number;
  /** A must-pass check failed, which fails the run. */
  mustPassFailed: boolean;
  tries: EvalTryCounts;
  /** The same by case, in the order they run. */
  caseTries: EvalCaseTries[];
  startedAt: string;
  finishedAt: string | null;
  inputTokens: number;
  outputTokens: number;
  /** How many tries ended in an error, and the first one. */
  error: string | null;
}

export interface EvalTryView {
  try: number;
  status: EvalTryStatus;
  checks: EvalCheckResult[];
  answer: string | null;
  toolCalls: EvalToolCall[];
  startedAt: string | null;
  durationMs: number | null;
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  error: string | null;
}

export interface EvalCaseView {
  name: string;
  question: string;
  status: EvalCaseStatus;
  tries: EvalTryView[];
}

export interface EvalRunDetail extends EvalRunView {
  cases: EvalCaseView[];
  snapshot: EvalSnapshot;
}

/** What the admin API serves. */
export interface EvalService {
  options(): Promise<EvalOptionsView>;
  /** Newest first. */
  runs(limit?: number): Promise<EvalRunView[]>;
  run(id: string): Promise<EvalRunDetail>;
  start(input: unknown, actor: string): Promise<EvalRunDetail>;
}

export interface EvalServiceDeps {
  suite: EvalSuite;
  store: AgentStore;
  model: ModelService;
  runner: Pick<EvalRunner, "start" | "active">;
  clock: { now(): number };
  /** What the deployment lacks for a run, such as the test database's binding. */
  problem?: string | null;
}

const iso = (ms: number) => new Date(ms).toISOString();
const isoOrNull = (ms: number | null) => (ms === null ? null : iso(ms));

function runView(run: EvalRunRow, caseTries: EvalCaseTries[]): EvalRunView {
  const { provider, model, effort, startedAt, finishedAt, ...rest } = run;
  const tries: EvalTryCounts = { queued: 0, running: 0, pass: 0, fail: 0, error: 0, interrupted: 0 };
  for (const own of caseTries) for (const status of Object.keys(tries) as EvalTryStatus[]) tries[status] += own.tries[status];
  return { ...rest, model: { provider, model, effort }, tries, caseTries, startedAt: iso(startedAt), finishedAt: isoOrNull(finishedAt) };
}

function tryView(result: EvalResultRow): EvalTryView {
  const { tryNumber, position: _position, caseName: _caseName, startedAt, ...rest } = result;
  return { try: tryNumber, ...rest, startedAt: isoOrNull(startedAt) };
}

export function createEvalService({ suite, store, model, runner, clock, problem = null }: EvalServiceDeps): EvalService {
  async function run(id: string): Promise<EvalRunDetail> {
    await store.migrate();
    let found = await store.evalRun(id);
    if (found?.run.status === "running" && !problem) {
      // Wakes a runner that a restart cut off; the saved results are worth showing even if it cannot be reached.
      await runner.active().catch(() => {});
      found = await store.evalRun(id);
    }
    if (!found) throw new ScheduleError("not_found", `no eval run ${id}`);
    const results = await store.evalResults(id);
    const snapshot = found.snapshot as EvalSnapshot;
    const cases = snapshot.cases.map(({ name, question }) => ({ name, question, own: results.filter((result) => result.caseName === name) }));
    return {
      ...runView(found.run, cases.map(({ name, own }) => ({ name, tries: countTries(own) }))),
      cases: cases.map(({ name, question, own }) => ({ name, question, status: caseStatus(own), tries: own.map(tryView) })),
      snapshot,
    };
  }

  return {
    run,
    async options() {
      await store.migrate();
      const [live, runningId, recent] = await Promise.all([model.get(), problem ? null : runner.active(), recentRuns(store, clock.now())]);
      const cases = caseInfo(suite);
      return {
        problem,
        cases,
        tries: cases.reduce((sum, c) => sum + c.tries, 0),
        models: modelOptions(suite, live),
        databases: suite.databases ?? {},
        runningId,
        runsPerDay: runsPerDay(suite),
        runsLeft: Math.max(0, runsPerDay(suite) - recent),
      };
    },
    async runs(limit = DEFAULT_LIST) {
      await store.migrate();
      const count = Math.min(MAX_LIST, Math.max(1, Math.floor(limit)));
      const [runs, tries] = await Promise.all([store.evalRuns(count), store.evalCaseTries(count)]);
      return runs.map((row) => runView(row, tries.get(row.id) ?? []));
    },
    async start(input, actor) {
      if (problem) throw new ScheduleError("check_failed", problem);
      return run(await runner.start(input, actor));
    },
  };
}
