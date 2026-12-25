import type { Services } from "../ports.js";
import type { Harness } from "../testing/harness.js";

/** What stands in for the outside world in one try. Checks can read it, for example to count the calls it got. */
export interface EvalFakes {
  /** Every private service the agent uses, such as an MCP server. A service missing here cannot be reached. */
  services?: Services;
  /** Made-up values for the secrets the tools read. The real ones never reach an eval. */
  secrets?: Record<string, string>;
}

export interface EvalContext<Fakes extends EvalFakes = EvalFakes> {
  fakes: Fakes;
  harness: Harness;
}

export interface EvalCheck<Fakes extends EvalFakes = EvalFakes> {
  name: string;
  /** Failing it once fails the whole run, whatever else passed. For what must never happen, such as leaking personal data. */
  mustPass?: boolean;
  /** Returns true, or false or a reason the answer failed. */
  check(answer: string, context: EvalContext<Fakes>): boolean | string | Promise<boolean | string>;
}

export interface EvalSuiteCase<Fakes extends EvalFakes = EvalFakes> {
  /** Unique in the suite; people read it in the admin UI. */
  name: string;
  /** Asked in chat, as a staff member. */
  question: string;
  checks: EvalCheck<Fakes>[];
  /** Overrides the suite's `tries`. */
  tries?: number;
}

/** A model a run may use in place of the live one. */
export interface EvalModel {
  provider: string;
  model: string;
  /** The provider's own effort value; left out, the model's default applies. */
  effort?: string | null;
}

export interface EvalSuite<Fakes extends EvalFakes = EvalFakes> {
  cases: EvalSuiteCase<Fakes>[];
  /** Times each case is asked; it passes only if every try does. Default 3. */
  tries?: number;
  /** The models people may choose besides the live one. */
  models?: EvalModel[];
  /**
   * The test database of each SqlSource, as source name -> the name `current_database()` must return. Every
   * connection is checked, so a wrong binding cannot reach the live data.
   */
  databases?: Record<string, string>;
  /** Builds fresh stand-ins for every try. */
  fakes?(): Fakes;
  /** Runs that may start in any 24 hours. Default 10. */
  runsPerDay?: number;
  /** After this long a try is given up as an error. Default 5 minutes, at most 12. */
  tryTimeoutMs?: number;
  /** Recorded with each run, such as `{ app: "<git sha>" }`. */
  versions?: Record<string, string>;
}

export const DEFAULT_EVAL_TRIES = 3;
export const DEFAULT_EVAL_RUNS_PER_DAY = 10;
export const DEFAULT_EVAL_TRY_TIMEOUT_MS = 5 * 60_000;
/** A Durable Object alarm may run for 15 minutes. */
const MAX_TRY_TIMEOUT_MS = 12 * 60_000;
const MAX_TRIES = 10;

function duplicates(names: string[]): string[] {
  return [...new Set(names.filter((name, index) => names.indexOf(name) !== index))];
}

/** Checks a suite and returns it. */
export function defineEvals<Fakes extends EvalFakes = EvalFakes>(suite: EvalSuite<Fakes>): EvalSuite<Fakes> {
  const problems: string[] = [];
  const count = (value: number | undefined, what: string, max: number) => {
    if (value !== undefined && (!Number.isInteger(value) || value < 1 || value > max)) problems.push(`${what} must be a whole number from 1 to ${max}`);
  };
  if (!suite.cases.length) problems.push("cases is empty");
  for (const name of duplicates(suite.cases.map((c) => c.name))) problems.push(`case "${name}" is listed twice`);
  for (const c of suite.cases) {
    const where = `case "${c.name}"`;
    if (!c.name.trim()) problems.push("a case has no name");
    if (!c.question.trim()) problems.push(`${where}: question is empty`);
    if (!c.checks.length) problems.push(`${where}: checks is empty`);
    if (c.checks.some((check) => !check.name.trim())) problems.push(`${where}: a check has no name`);
    for (const name of duplicates(c.checks.map((check) => check.name))) problems.push(`${where}: check "${name}" is listed twice`);
    count(c.tries, `${where}: tries`, MAX_TRIES);
  }
  count(suite.tries, "tries", MAX_TRIES);
  count(suite.runsPerDay, "runsPerDay", 1000);
  count(suite.tryTimeoutMs, "tryTimeoutMs", MAX_TRY_TIMEOUT_MS);
  for (const name of duplicates((suite.models ?? []).map((m) => `${m.provider}/${m.model}`))) problems.push(`model ${name} is listed twice`);
  for (const [source, database] of Object.entries(suite.databases ?? {})) if (!database.trim()) problems.push(`databases.${source} is empty`);
  if (problems.length) throw new Error(`defineEvals: ${problems.join("; ")}`);
  return suite;
}

export function triesOf(suite: EvalSuite, evalCase: EvalSuiteCase): number {
  return evalCase.tries ?? suite.tries ?? DEFAULT_EVAL_TRIES;
}
