import type { EvalResultRow, EvalRunRow, EvalTryCounts } from "../store-sql/index.js";

/** `running` until every try of the case is over. */
export type EvalCaseStatus = "running" | "pass" | "fail" | "error";

type Graded = Pick<EvalResultRow, "caseName" | "status" | "checks" | "inputTokens" | "outputTokens" | "error">;

/**
 * Whether an answer broke a must-pass check. A try that ended in an error does not count: what it answered
 * says nothing about the agent.
 */
export function brokeMustPass(result: Pick<EvalResultRow, "status" | "checks">): boolean {
  return result.status === "fail" && result.checks.some((check) => check.mustPass && check.passed === false);
}

/** A case passes only if all its tries pass, and one with an error is neither a pass nor a fail, unless it broke a must-pass check. */
export function caseStatus(results: Pick<EvalResultRow, "status" | "checks">[]): EvalCaseStatus {
  const has = (...statuses: EvalResultRow["status"][]) => results.some((result) => statuses.includes(result.status));
  if (has("queued", "running") || !results.length) return "running";
  if (results.some(brokeMustPass)) return "fail";
  if (has("error", "interrupted")) return "error";
  return has("fail") ? "fail" : "pass";
}

export function countTries(results: Pick<EvalResultRow, "status">[]): EvalTryCounts {
  const counts: EvalTryCounts = { queued: 0, running: 0, pass: 0, fail: 0, error: 0, interrupted: 0 };
  for (const { status } of results) counts[status]++;
  return counts;
}

export type EvalSummary = Pick<EvalRunRow, "status" | "passed" | "total" | "mustPassFailed" | "inputTokens" | "outputTokens" | "error">;

/**
 * A run's status, by the first rule that applies: `running` while tries are left; `failed` when a must-pass check
 * failed; `error` when any try ended in an error or was cut off; `failed` when any try failed; `passed`.
 */
export function summarize(results: Graded[]): EvalSummary {
  const byCase = new Map<string, Graded[]>();
  for (const result of results) byCase.set(result.caseName, [...(byCase.get(result.caseName) ?? []), result]);
  const cases = [...byCase.values()].map(caseStatus);
  const mustPassFailed = results.some(brokeMustPass);
  const broken = results.filter(({ status }) => status === "error" || status === "interrupted");
  const status = cases.includes("running") ? "running" : mustPassFailed ? "failed" : broken.length ? "error" : cases.includes("fail") ? "failed" : "passed";
  return {
    status,
    passed: cases.filter((c) => c === "pass").length,
    total: cases.length,
    mustPassFailed,
    inputTokens: results.reduce((sum, r) => sum + r.inputTokens, 0),
    outputTokens: results.reduce((sum, r) => sum + r.outputTokens, 0),
    error: broken.length ? `${broken.length} of ${results.length} tries ended in an error; the first: ${broken[0]!.error ?? "unknown"}` : null,
  };
}
