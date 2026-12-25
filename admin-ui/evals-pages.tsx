import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { ApiError, type Api, type EvalCaseView, type EvalOptionsView, type EvalRunDetail, type EvalRunView, type EvalTryView } from "./api.js";
import { effortText, formatDuration, formatSeconds, formatShort, formatTime, sentence } from "./format.js";
import { Dialog, Fact, fontFor, Icon, Inputs, messageOf, Page, Panel, Problem, useLoad, type Loaded } from "./ui.js";

const POLL_MS = 2000;
const COMPARED = 5;
const linkTo = (id: string) => `#/evals/${encodeURIComponent(id)}`;
const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en")} ${n === 1 ? one : many}`;
const tokensOf = (run: { inputTokens: number; outputTokens: number }) => run.inputTokens + run.outputTokens;
const secondsOf = (run: EvalRunView) => (Date.parse(run.finishedAt!) - Date.parse(run.startedAt)) / 1000;
const promptText = (version: number) => (version ? `Version ${version}` : "Default in code");

const totalOf = (tries: EvalRunView["tries"]) => Object.values(tries).reduce((sum, n) => sum + n, 0);
const brokenOf = (tries: EvalRunView["tries"]) => tries.error + tries.interrupted;
const overOf = (tries: EvalRunView["tries"]) => totalOf(tries) - tries.queued - tries.running;

const RUN_TONES: Record<EvalRunView["status"], string> = { running: "running", passed: "on", failed: "failed", error: "refused" };

const TRIES: Record<EvalTryView["status"], [label: string, tone: string]> = {
  queued: ["Waiting", ""],
  running: ["Running", "running"],
  pass: ["Passed", "on"],
  fail: ["Failed", "failed"],
  error: ["Error", "refused"],
  interrupted: ["Interrupted", "refused"],
};

const Result = ({ run }: { run: EvalRunView }) => (
  <>
    <span class={`badge ${RUN_TONES[run.status]}`}>
      {run.status === "running" ? `Running, ${overOf(run.tries)} of ${totalOf(run.tries)}` : `${run.passed} of ${run.total} passed`}
    </span>
    {run.mustPassFailed && <span class="hint">A must-pass check failed</span>}
    {brokenOf(run.tries) > 0 && <span class="hint">{count(brokenOf(run.tries), "try", "tries")} ended in an error</span>}
  </>
);

/** Why no run can start now. */
function blocked(options: EvalOptionsView): string | undefined {
  if (options.problem) return `Evals cannot run in this deployment: ${sentence(options.problem)}`;
  if (options.runsLeft === 0) return `All ${count(options.runsPerDay, "run")} allowed in 24 hours are used. Try again later.`;
  return undefined;
}

function RunDialog({ api, options, last, onClose, onStarted }: { api: Api; options: EvalOptionsView; last: EvalRunView | undefined; onClose: () => void; onStarted: (run: EvalRunDetail) => void }) {
  const [pick, setPick] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const chosen = options.models[pick]!;
  const start = async () => {
    setBusy(true);
    setError(undefined);
    try {
      onStarted(await api.startEval(chosen.live || !chosen.provider ? undefined : { provider: chosen.provider, model: chosen.model }));
    } catch (e) {
      const text = sentence((e instanceof ApiError && e.fields.model) || messageOf(e));
      setError(text.charAt(0).toUpperCase() + text.slice(1));
      setBusy(false);
    }
  };
  return (
    <Dialog title="Run evals" onClose={onClose}>
      <form
        class="choices"
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy) void start();
        }}
      >
        <fieldset disabled={busy}>
          <legend>Model</legend>
          <div class="models">
            {options.models.map((m, index) => (
              <label key={`${m.provider}/${m.model}`} class={`option ${m.connected ? "" : "off"}`}>
                <input type="radio" name="eval-model" checked={index === pick} disabled={!m.connected} onChange={() => setPick(index)} />
                <span class="code">{m.model}</span>
                {!m.connected ? <span class="hint">Needs an API key</span> : m.live ? <span class="in-use">In use</span> : m.effort && <span class="hint">Effort: {effortText(m.effort).toLowerCase()}</span>}
              </label>
            ))}
          </div>
          {options.models.some((m) => !m.connected) && (
            <p class="hint">
              Add API keys on the <a href="#/model">Model page</a>.
            </p>
          )}
        </fieldset>
        <div class="words muted">
          <p>
            The agent is asked {count(options.tries, "question")} on test data, with the prompt and tools people get now. It keeps its own model, and nothing is posted in a channel.
          </p>
          <p>
            This uses paid tokens.{" "}
            {last && `The last run took ${formatDuration(last)} and ${count(tokensOf(last), "token")}. `}
            {options.runsLeft} of the {count(options.runsPerDay, "run")} allowed in 24 hours {options.runsLeft === 1 ? "is" : "are"} left.
          </p>
        </div>
        {error && <Problem>{error}</Problem>}
        <div class="buttons end">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button class="primary" disabled={busy || !chosen.connected}>
            {busy ? "Starting…" : "Start run"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

interface Props {
  api: Api;
  evals: Loaded<EvalOptionsView | null>;
}

/** The button that opens the dialog, and the dialog. */
function RunButton({ api, evals, last, primary }: Props & { last: EvalRunView | undefined; primary?: boolean }) {
  const [open, setOpen] = useState(false);
  const options = evals.data;
  if (!options) return null;
  return (
    <>
      <button class={primary ? "primary" : undefined} disabled={Boolean(options.runningId ?? blocked(options))} onClick={() => setOpen(true)}>
        {options.runningId ? "A run is in progress" : "Run evals"}
      </button>
      {open && (
        <RunDialog
          api={api}
          options={options}
          last={last}
          onClose={() => setOpen(false)}
          onStarted={(run) => {
            setOpen(false);
            void evals.reload();
            location.hash = linkTo(run.id);
          }}
        />
      )}
    </>
  );
}

const Tile = (props: { label: string; value: ComponentChildren; children?: ComponentChildren }) => (
  <div class="stat">
    <dt>{props.label}</dt>
    <dd>{props.value}</dd>
    {props.children && <dd class="hint">{props.children}</dd>}
  </div>
);

const RunsTable = ({ runs }: { runs: EvalRunView[] }) => (
  <table>
    <thead>
      <tr>
        <th>Started</th>
        <th>Model</th>
        <th>Prompt</th>
        <th>Result</th>
        <th>Took</th>
        <th>Tokens</th>
      </tr>
    </thead>
    <tbody>
      {runs.map((run) => (
        <tr key={run.id}>
          <td class="fit">
            <span class="named">
              <a href={linkTo(run.id)}>{formatShort(run.startedAt)}</a>
            </span>
          </td>
          <td data-label="Model">
            <span class="code">{run.model.model}</span>
            <span class="hint">{run.live ? "The live model" : "Not the live model"}</span>
          </td>
          <td data-label="Prompt">{promptText(run.promptVersion)}</td>
          <td data-label="Result">
            <Result run={run} />
          </td>
          <td data-label="Took" class="fit">
            {formatDuration(run)}
          </td>
          <td data-label="Tokens" class="fit">
            {tokensOf(run).toLocaleString("en")}
          </td>
        </tr>
      ))}
    </tbody>
  </table>
);

function CaseTries({ tries }: { tries: EvalRunView["tries"] | undefined }) {
  if (!tries) return <span class="muted">Not asked</span>;
  const total = totalOf(tries);
  const tone = tries.pass === total ? "good" : tries.fail ? "bad" : "warn";
  return (
    <span class={`score ${tone}`}>
      {tries.pass} of {total}
      {brokenOf(tries) > 0 && <span class="hint">{count(brokenOf(tries), "error")}</span>}
    </span>
  );
}

function ByCase({ names, runs }: { names: string[]; runs: EvalRunView[] }) {
  return (
    <table class="by-case">
      <thead>
        <tr>
          <th>Case</th>
          {runs.map((run) => (
            <th key={run.id}>
              <a href={linkTo(run.id)}>{formatShort(run.startedAt)}</a>
              <span class="hint code">{run.model.model}</span>
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {names.map((name) => (
          <tr key={name}>
            <td class={fontFor(name)}>{name}</td>
            {runs.map((run) => (
              <td key={run.id} data-label={`${formatShort(run.startedAt)}, ${run.model.model}`}>
                <CaseTries tries={run.caseTries.find((c) => c.name === name)?.tries} />
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const NoEvals = ({ evals }: { evals: Props["evals"] }) => (
  <Page title="Evals">
    {evals.error ? (
      <Problem>{evals.error}</Problem>
    ) : (
      <p class="muted">{evals.data === null ? "This agent has no evals. Define them in its code, and they show up here." : "Loading evals…"}</p>
    )}
  </Page>
);

export function EvalsPage({ api, evals }: Props) {
  const runs = useLoad(api.evalRuns, "eval runs");
  const prompt = useLoad(api.prompt().get, "prompt");
  const running = runs.data?.some((run) => run.status === "running") ?? false;
  useEffect(() => void evals.reload(), [running]);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void runs.reload(), POLL_MS);
    return () => clearInterval(timer);
  }, [running]);

  const options = evals.data;
  if (!options) return <NoEvals evals={evals} />;
  const live = options.models.find((m) => m.live)!;
  const finished = runs.data?.filter((run) => run.status !== "running") ?? [];
  const last = finished.find((run) => run.live);
  const reason = blocked(options);
  const each = new Set(options.cases.map((c) => c.tries));
  return (
    <Page
      title="Evals"
      hint={`${count(options.cases.length, "case")} asked on test data, ${each.size === 1 ? `${count([...each][0]!, "try", "tries")} each` : `${count(options.tries, "try", "tries")} in all`}. A case passes only when every try passes.`}
      actions={<RunButton api={api} evals={evals} last={finished[0]} primary />}
    >
      {(evals.error ?? runs.error) && <Problem>{evals.error ?? runs.error}</Problem>}
      {reason && <p class="caution">{reason}</p>}
      <dl class="stats">
        <Tile label="Live model, last run" value={last ? `${last.passed} of ${last.total}` : "—"}>
          {last ? formatShort(last.startedAt) : runs.data ? "Not run yet" : "Loading…"}
        </Tile>
        <Tile label="Model in use" value={live.model}>
          Effort: {effortText(live.effort).toLowerCase()}
        </Tile>
        <Tile label="Prompt in use" value={prompt.data ? promptText(prompt.data.version) : "—"}>
          {prompt.data?.updatedAt ? `Saved ${formatShort(prompt.data.updatedAt)}` : prompt.data && "Never changed here"}
        </Tile>
      </dl>
      <Panel title="Runs" count={runs.data?.length} hint="Each run keeps its answers and the setup it used.">
        {!runs.data && !runs.error && <p class="empty">Loading runs…</p>}
        {runs.data?.length === 0 && <p class="empty">No runs yet.</p>}
        {Boolean(runs.data?.length) && <RunsTable runs={runs.data!} />}
      </Panel>
      {finished.length > 0 && (
        <Panel title="Results by case" hint={finished.length === 1 ? "Tries passed in the last finished run." : `Tries passed in the last ${Math.min(COMPARED, finished.length)} finished runs, newest first.`}>
          <ByCase names={options.cases.map((c) => c.name)} runs={finished.slice(0, COMPARED)} />
        </Panel>
      )}
    </Page>
  );
}

/** The input as people read it: a tool with one text input shows that text. */
function inputText(input: unknown): string {
  if (typeof input === "string") return input;
  const values = input && typeof input === "object" ? Object.values(input) : [];
  return values.length === 1 && typeof values[0] === "string" ? values[0] : JSON.stringify(input, null, 2);
}

function Try({ result }: { result: EvalTryView }) {
  const failed = result.checks.filter((check) => check.passed === false);
  return (
    <div class="try">
      {result.error && <p class="caution">{sentence(result.error)}</p>}
      {failed.length > 0 && (
        <div>
          <h3>Failed checks</h3>
          <ul>
            {failed.map((check) => (
              <li key={check.name}>
                {check.name}
                {check.reason && <span class={`muted ${fontFor(check.reason) ?? ""}`}>: {check.reason}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
      <div>
        <h3>Answer</h3>
        {result.answer === null ? <p class="muted">No answer.</p> : <p class="preview">{result.answer}</p>}
      </div>
      <div>
        <h3>Tool calls</h3>
        {result.toolCalls.length === 0 && <p class="muted">None.</p>}
        {result.toolCalls.map((call, index) => (
          <div key={index} class="tool">
            <div class="tool-head">
              <Icon name="tool" size={15} />
              <span class="code">{call.tool}</span>
              {call.error !== null ? <span class="badge failed">Failed</span> : call.waitsForConfirm && <span class="badge refused">Waits for Confirm</span>}
            </div>
            <div class="tool-body">
              <pre class="prompt" tabIndex={0}>
                {inputText(call.input)}
              </pre>
              {call.error !== null && <Problem>{call.error}</Problem>}
            </div>
          </div>
        ))}
      </div>
      <p class="hint">
        {result.durationMs !== null && `Took ${formatSeconds(result.durationMs / 1000, 1)}, `}
        {count(result.modelCalls, "model call")}, {count(tokensOf(result), "token")}.
      </p>
    </div>
  );
}

const isOver = (result: EvalTryView) => result.status !== "queued" && result.status !== "running";

function Case({ view, checks, before }: { view: EvalCaseView; checks: { name: string; mustPass: boolean }[]; before: { tries: EvalRunView["tries"]; when: string } | undefined }) {
  const over = view.tries.filter(isOver);
  const [picked, setPicked] = useState<number>();
  const shown = over.find((t) => t.try === picked) ?? over.find((t) => t.status !== "pass") ?? over[0];
  const [label, tone] = view.status !== "running" ? TRIES[view.status] : TRIES[view.tries.some((t) => t.status !== "queued") ? "running" : "queued"];
  const passed = over.filter((t) => t.status === "pass").length;
  const seconds = over.reduce((sum, t) => sum + (t.durationMs ?? 0), 0) / 1000;
  const changed = before && (view.status === "pass" || view.status === "fail") && totalOf(before.tries) === view.tries.length && before.tries.pass !== passed;
  const meta =
    view.status === "running"
      ? over.length > 0 && `${over.length} of ${view.tries.length} tries done`
      : `${passed} of ${view.tries.length} tries passed${changed ? `, ${before.tries.pass} on ${before.when}` : ""} · ${formatSeconds(seconds)} · ${count(over.reduce((sum, t) => sum + tokensOf(t), 0), "token")}`;
  const summary = (
    <>
      <span class={`badge ${tone}`}>{label}</span>
      <strong class={fontFor(view.name)}>{view.name}</strong>
      <span class="muted">{meta}</span>
    </>
  );
  if (!shown) return <li class="case waiting">{summary}</li>;
  return (
    <li>
      <details class="case">
        <summary>
          {summary}
          <Icon name="chevron" size={15} />
        </summary>
        <div class="case-body">
          <div>
            <h3>Question</h3>
            <p class="preview">{view.question}</p>
          </div>
          <div>
            <h3>Checks, tries passed</h3>
            <ul class="checks">
              {checks.map((check) => {
                const graded = over.flatMap((t) => t.checks.filter((c) => c.name === check.name && c.passed !== null));
                const good = graded.filter((c) => c.passed).length;
                return (
                  <li key={check.name}>
                    <span class={`score ${!graded.length ? "warn" : good === graded.length ? "good" : "bad"}`}>{graded.length ? `${good} of ${graded.length}` : "Not checked"}</span>
                    <span class={fontFor(check.name)}>{check.name}</span>
                    {check.mustPass && <span class="count">Must pass</span>}
                  </li>
                );
              })}
            </ul>
          </div>
          <div class="buttons" role="group" aria-label="Tries">
            {over.map((t) => (
              <button key={t.try} type="button" class="chip" aria-pressed={t === shown} onClick={() => setPicked(t.try)}>
                Try {t.try}
                <span class={`score ${{ pass: "good", fail: "bad" }[t.status as string] ?? "warn"}`}>{TRIES[t.status][0]}</span>
              </button>
            ))}
          </div>
          <Try key={shown.try} result={shown} />
        </div>
      </details>
    </li>
  );
}

function Setup({ run }: { run: EvalRunDetail }) {
  const { model, prompt, trigger, tools, limits, databases, versions, cases } = run.snapshot;
  const tries = [...new Set(cases.map((c) => c.tries))];
  return (
    <Panel title="Setup" hint="Saved when the run started. Later changes to the agent do not alter it.">
      <dl class="facts">
        <Fact label="Model">
          <span class="named">
            <span class="code">{model.model}</span>
            {!model.live && <span class="badge refused">Not the live model</span>}
          </span>
        </Fact>
        <Fact label="Effort">{effortText(model.effort)}</Fact>
        <Fact label="Prompt">{promptText(prompt.version)}</Fact>
        {trigger && (
          <Fact label="Trigger">
            <span class={fontFor(trigger.name)}>{trigger.name}</span>
            <span class="hint">Instructions: {promptText(trigger.prompt.version).toLowerCase()}</span>
          </Fact>
        )}
        <Fact label="Limits for a question">
          {count(limits.steps, "model call")}, {count(limits.maxTokens, "token")}
        </Fact>
        <Fact label="Tries">{tries.length === 1 ? `${tries[0]} for each case` : `${count(totalOf(run.tries), "try", "tries")} in all`}</Fact>
        {Object.keys(databases).length > 0 && (
          <Fact label="Test databases">
            <span class="code">{Object.values(databases).join(", ")}</span>
          </Fact>
        )}
        <Fact label="Started by">{run.startedBy}</Fact>
        <Fact label="Code versions">
          {Object.entries(versions).map(([name, version]) => (
            <div key={name} class="code">
              {name} {version}
            </div>
          ))}
        </Fact>
      </dl>
      <div class="panel-foot">
        <details class="variable">
          <summary>Full prompt</summary>
          <p class="prompt" tabIndex={0}>
            {prompt.text}
          </p>
        </details>
        {trigger && (
          <details class="variable">
            <summary>Trigger instructions</summary>
            <p class="prompt" tabIndex={0}>
              {trigger.prompt.text}
            </p>
          </details>
        )}
        <details class="variable">
          <summary>{count(tools.length, "tool")}, with descriptions and inputs</summary>
          {tools.map((tool) => (
            <details key={tool.name} class="tool">
              <summary class="tool-head">
                <Icon name="tool" size={15} />
                <span class="code">{tool.name}</span>
                {tool.approval === "confirm" && <span class="badge refused">Needs Confirm</span>}
                <Icon name="chevron" size={15} />
              </summary>
              <div class="tool-body">
                <p class="preview">{tool.description}</p>
                <h3>Inputs</h3>
                <Inputs schema={tool.inputSchema} />
              </div>
            </details>
          ))}
        </details>
      </div>
    </Panel>
  );
}

/** Which must-pass checks failed, by case. */
function mustPassFailures(run: EvalRunDetail): string[] {
  return run.cases.flatMap((view) => {
    const failed = view.tries.filter((t) => t.status === "fail");
    const names = new Set(failed.flatMap((t) => t.checks.filter((c) => c.mustPass && c.passed === false).map((c) => c.name)));
    return [...names].map((name) => {
      const times = failed.filter((t) => t.checks.some((c) => c.name === name && c.passed === false)).length;
      return `“${name}” failed in ${times} of ${view.tries.length} tries of “${view.name}”.`;
    });
  });
}

/** How much more or less than the earlier run, when both asked the same number of questions. */
function difference(run: EvalRunView, base: EvalRunView | undefined, of: (run: EvalRunView) => number, more: string, less: string): string | undefined {
  if (!base || run.status === "error" || totalOf(run.tries) !== totalOf(base.tries) || !of(base)) return undefined;
  const percent = Math.round((of(run) / of(base) - 1) * 100);
  return percent === 0 ? "About the same" : `${Math.abs(percent)}% ${percent > 0 ? more : less}`;
}

export function EvalRunPage({ api, evals, id }: Props & { id: string }) {
  const loaded = useLoad(() => api.evalRun(id), id);
  const runs = useLoad(api.evalRuns, "eval runs");
  const running = loaded.data?.status === "running";
  useEffect(() => {
    if (loaded.data) void evals.reload();
    if (!running) return;
    const timer = setInterval(() => void loaded.reload(), POLL_MS);
    return () => clearInterval(timer);
  }, [running]);

  const parent = { title: "Evals", href: "#/evals" };
  const run = loaded.data;
  if (!run) {
    return (
      <Page title="Eval run" parent={parent}>
        {loaded.error ? <Problem>{loaded.error}</Problem> : <p class="muted">Loading the run…</p>}
      </Page>
    );
  }
  const base = runs.data?.find((r) => r.live && r.id !== run.id && r.startedAt < run.startedAt && (r.status === "passed" || r.status === "failed"));
  const [done, total, broken] = [overOf(run.tries), totalOf(run.tries), brokenOf(run.tries)];
  const when = formatShort(run.startedAt);
  const failures = mustPassFailures(run);
  return (
    <Page
      title={running ? `Running, ${done} of ${total}` : `Run of ${when}`}
      crumb={when}
      parent={parent}
      hint={
        <>
          <span class="code">{run.model.model}</span>, {run.promptVersion ? `prompt version ${run.promptVersion}` : "the prompt in code"}. Started {formatTime(run.startedAt)}.
        </>
      }
      actions={<RunButton api={api} evals={evals} last={runs.data?.find((r) => r.status !== "running")} />}
    >
      {loaded.error && <Problem>{loaded.error}</Problem>}
      {running ? (
        <progress aria-label="Tries finished" value={done} max={total} />
      ) : (
        <dl class="stats">
          <Tile label="Cases passed" value={`${run.passed} of ${run.total}`}>
            {base ? `${base.passed} of ${base.total} on ${formatShort(base.startedAt)}` : "No earlier run on the live model"}
          </Tile>
          <Tile label="Took" value={formatDuration(run)}>
            {difference(run, base, secondsOf, "slower", "faster")}
          </Tile>
          <Tile label="Tokens" value={tokensOf(run).toLocaleString("en")}>
            {difference(run, base, tokensOf, "more", "fewer")}
          </Tile>
        </dl>
      )}
      {failures.length > 0 && (
        <div class="caution bad" role="alert">
          <strong>{running ? "A must-pass check failed, so this run will fail." : "The run failed because a must-pass check failed."}</strong>
          {failures.map((text) => (
            <div key={text}>{text}</div>
          ))}
        </div>
      )}
      {broken > 0 && (
        <p class="caution">
          {count(broken, "try", "tries")} of {total} ended in an error or {broken === 1 ? "was" : "were"} cut off. {broken === 1 ? "It says" : "They say"} nothing about how the agent answers.
        </p>
      )}
      <Panel
        title="Cases"
        count={run.cases.length}
        hint={running ? "Answers appear as tries finish. You can leave this page." : base ? `Compared with ${formatShort(base.startedAt)}, the last earlier run on the live model.` : "Open a case to see its answers and tool calls."}
      >
        <ul class="cases">
          {run.cases.map((view) => {
            const tries = base?.caseTries.find((c) => c.name === view.name)?.tries;
            return <Case key={view.name} view={view} checks={run.snapshot.cases.find((c) => c.name === view.name)?.checks ?? []} before={tries && { tries, when: formatShort(base!.startedAt) }} />;
          })}
        </ul>
      </Panel>
      <Setup run={run} />
    </Page>
  );
}
