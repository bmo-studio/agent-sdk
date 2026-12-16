import type { Harness } from "./harness.js";

export interface Scenario {
  name: string;
  run(harness: Harness): Promise<void>;
}

export interface ScenarioResult {
  name: string;
  passed: boolean;
  error?: string;
  ms: number;
}

export function defineScenario(name: string, run: (harness: Harness) => Promise<void>): Scenario {
  return { name, run };
}

/** Runs each scenario on a fresh harness and reports which passed. */
export async function runScenarios(scenarios: Scenario[], makeHarness: () => Promise<Harness>): Promise<ScenarioResult[]> {
  const results: ScenarioResult[] = [];
  for (const scenario of scenarios) {
    const started = Date.now();
    try {
      const harness = await makeHarness();
      await harness.start();
      await scenario.run(harness);
      results.push({ name: scenario.name, passed: true, ms: Date.now() - started });
    } catch (error) {
      results.push({ name: scenario.name, passed: false, error: error instanceof Error ? error.message : String(error), ms: Date.now() - started });
    }
  }
  return results;
}

export interface EvalCase {
  name: string;
  question: string;
  /** Returns true, or a reason the answer failed. */
  grade(answer: string, harness: Harness): boolean | string | Promise<boolean | string>;
}

export interface EvalResult {
  name: string;
  answer: string;
  passed: boolean;
  reason?: string;
}

export interface EvalReport {
  passed: number;
  total: number;
  results: EvalResult[];
}

/**
 * A skeleton eval runner: asks each question as a staff member through the harness and grades the
 * answer. Use it with a real model client to measure the agent; graders can be code or a model.
 */
export async function runEvals(cases: EvalCase[], makeHarness: () => Promise<Harness>): Promise<EvalReport> {
  const results: EvalResult[] = [];
  for (const evalCase of cases) {
    const harness = await makeHarness();
    await harness.start();
    const question = await harness.say(evalCase.question, { as: harness.staff });
    const answer = harness
      .repliesAfter(question)
      .map((m) => m.content ?? "")
      .join("\n");
    const verdict = await evalCase.grade(answer, harness);
    results.push({
      name: evalCase.name,
      answer,
      passed: verdict === true,
      ...(verdict === true ? {} : { reason: verdict === false ? "failed" : verdict }),
    });
  }
  return { passed: results.filter((r) => r.passed).length, total: results.length, results };
}
