import { render, type ComponentChildren } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import { createApi, loadSession, savedName, saveSession, type AgentInfo, type Api, type ScheduleRunView, type Session } from "./api.js";
import { formatDuration, formatTime, timingText } from "./format.js";
import { ScheduleForm } from "./schedule-form.js";
import { Badges, Confirm, messageOf, Problem, Status, useLoad } from "./ui.js";

const POLL_MS = 3000;
const POLL_AFTER_RUN_MS = 2 * 60_000;
const linkTo = (id: string) => `#/schedules/${encodeURIComponent(id)}`;

function useRoute(): string | undefined {
  const read = () => /^#\/schedules\/(.+)$/.exec(location.hash)?.[1];
  const [id, setId] = useState(read);
  useEffect(() => {
    const update = () => setId(read());
    addEventListener("hashchange", update);
    return () => removeEventListener("hashchange", update);
  }, []);
  try {
    return id && decodeURIComponent(id);
  } catch {
    return undefined;
  }
}

function SignIn(props: { expired: boolean; onSignIn: (session: Session) => void }) {
  const [name, setName] = useState(savedName);
  const [token, setToken] = useState("");
  const [error, setError] = useState(props.expired ? "The agent no longer accepts that token. Sign in again." : undefined);
  const [busy, setBusy] = useState(false);
  const submit = async (event: Event) => {
    event.preventDefault();
    const session = { name: name.trim(), token: token.trim() };
    if (!/^[\p{L}\p{N} ._@-]{1,64}$/u.test(session.name)) return setError("Use letters, numbers, spaces and . _ @ - in your name.");
    if (!/^[\x21-\x7e]+$/.test(session.token)) return setError("Enter the agent's admin token.");
    setBusy(true);
    try {
      await createApi(session, () => undefined).info();
      props.onSignIn(session);
    } catch (e) {
      setError(messageOf(e) === "a valid bearer token is required" ? "That token is not right." : messageOf(e));
      setBusy(false);
    }
  };
  return (
    <main class="sign-in">
      <h1>Agent admin</h1>
      <form noValidate onSubmit={(event) => void submit(event)}>
        <label>
          Your name
          <input id="actor" autocomplete="name" maxLength={64} value={name} onInput={(e) => setName(e.currentTarget.value)} />
          <span class="hint">Recorded with every change you make.</span>
        </label>
        <label>
          Admin token
          <input id="token" type="password" autocomplete="current-password" value={token} onInput={(e) => setToken(e.currentTarget.value)} />
          <span class="hint">Kept in this browser tab until you sign out or close it.</span>
        </label>
        {error && <Problem>{error}</Problem>}
        <button class="primary" disabled={busy}>
          Sign in
        </button>
      </form>
    </main>
  );
}

interface PageProps {
  api: Api;
  info: AgentInfo;
  notify: (text: string) => void;
}

function List({ api, info, notify }: PageProps) {
  const schedules = useLoad(api.list, "list");
  const [creating, setCreating] = useState(false);
  return (
    <main>
      <div class="title">
        <h1>Schedules</h1>
        {info.schedules.enabled && (
          <button class="primary" onClick={() => setCreating(true)}>
            New schedule
          </button>
        )}
      </div>
      {!info.schedules.enabled && <p class="muted">Schedules are off for this agent. Turn them on in its code.</p>}
      {schedules.error && <Problem>{schedules.error}</Problem>}
      {!schedules.data && !schedules.error && <p class="muted">Loading schedules…</p>}
      {schedules.data?.length === 0 && <p class="muted">No schedules yet.</p>}
      {Boolean(schedules.data?.length) && (
        <table>
          <thead>
            <tr>
              <th>Schedule</th>
              <th>Runs</th>
              <th>Next run</th>
              <th>Last run</th>
            </tr>
          </thead>
          <tbody>
            {schedules.data!.map((s) => (
              <tr key={s.id}>
                <td>
                  <a href={linkTo(s.id)}>{s.name}</a>
                  <Badges schedule={s} />
                </td>
                <td data-label="Runs">
                  {timingText(s)}
                  <span class="hint">{s.timezone}</span>
                </td>
                <td data-label="Next run">{s.enabled ? formatTime(s.nextRunAt, s.timezone) : "—"}</td>
                <td data-label="Last run">
                  <Status status={s.lastStatus} />
                  {s.lastRunAt && <span class="hint">{formatTime(s.lastRunAt, s.timezone)}</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {creating && (
        <ScheduleForm
          api={api}
          info={info}
          onClose={() => setCreating(false)}
          onSaved={(saved) => {
            setCreating(false);
            notify(`Created “${saved.name}”.`);
            void schedules.reload();
          }}
        />
      )}
    </main>
  );
}

const Runs = ({ runs, timezone }: { runs: ScheduleRunView[]; timezone: string | null }) =>
  runs.length === 0 ? (
    <p class="muted">This schedule has not run yet.</p>
  ) : (
    <table>
      <thead>
        <tr>
          <th>Started</th>
          <th>Result</th>
          <th>Started by</th>
          <th>Took</th>
          <th>Detail</th>
        </tr>
      </thead>
      <tbody>
        {runs.map((run) => (
          <tr key={run.id}>
            <td>{formatTime(run.startedAt, timezone)}</td>
            <td data-label="Result">
              <Status status={run.status} />
            </td>
            <td data-label="Started by">{run.trigger === "manual" ? "Run now" : "Schedule"}</td>
            <td data-label="Took">{formatDuration(run)}</td>
            <td data-label="Detail">
              {run.detail && run.detail.length > 140 ? (
                <details>
                  <summary>{run.detail.slice(0, 140)}…</summary>
                  {run.detail}
                </details>
              ) : (
                (run.detail ?? "—")
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );

const Fact = (props: { label: string; children: ComponentChildren }) => (
  <div>
    <dt>{props.label}</dt>
    <dd>{props.children}</dd>
  </div>
);

function Detail({ api, info, notify, id }: PageProps & { id: string }) {
  const schedule = useLoad(() => api.get(id), id);
  const runs = useLoad(() => api.runs(id), id);
  const [open, setOpen] = useState<"edit" | "run" | "delete">();
  const [busy, setBusy] = useState(false);
  const [pollUntil, setPollUntil] = useState(0);
  const running = runs.data?.some((run) => run.status === "running") ?? false;

  useEffect(() => {
    if (!running && Date.now() > pollUntil) return;
    const timer = setInterval(() => {
      void runs.reload();
      void schedule.reload();
      if (!running && Date.now() > pollUntil) clearInterval(timer);
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [running, pollUntil]);

  const back = <a href="#/">All schedules</a>;
  const s = schedule.data;
  if (!s) {
    return (
      <main>
        {back}
        {schedule.error ? <Problem>{schedule.error}</Problem> : <p class="muted">Loading the schedule…</p>}
      </main>
    );
  }

  const toggle = async () => {
    setBusy(true);
    try {
      await api.setEnabled(s.id, !s.enabled);
      notify(s.enabled ? "Paused." : "Resumed.");
      await schedule.reload();
    } catch (error) {
      notify(messageOf(error));
    }
    setBusy(false);
  };
  const close = () => setOpen(undefined);

  return (
    <main>
      {back}
      <div class="title">
        <div>
          <h1>{s.name}</h1>
          <Badges schedule={s} />
        </div>
        <div class="buttons">
          <button disabled={busy} onClick={() => void toggle()}>
            {s.enabled ? "Pause" : "Resume"}
          </button>
          <button onClick={() => setOpen("run")}>Run now</button>
          {s.editable && s.cron && <button onClick={() => setOpen("edit")}>Edit</button>}
          {s.source !== "code" && (
            <button class="danger" onClick={() => setOpen("delete")}>
              Delete
            </button>
          )}
        </div>
      </div>
      {schedule.error && <Problem>{schedule.error}</Problem>}
      {s.source === "code" && <p class="muted">This schedule is defined in the agent's code. You can pause and run it here, and change it there.</p>}
      <dl>
        <Fact label="Runs">
          {timingText(s)}
          {s.cron && <span class="hint code">{s.cron}</span>}
        </Fact>
        <Fact label="Next run">
          {s.enabled ? formatTime(s.nextRunAt, s.timezone) : "Paused"}
          <span class="hint">{s.timezone}</span>
        </Fact>
        <Fact label="Posts">{s.quiet ? "Only when something needs attention" : "After every run"}</Fact>
        <Fact label="Channel">
          <span class="code">{s.channelId}</span>
        </Fact>
        <Fact label="Tools">
          <span class="code">{s.tools.join(", ")}</span>
        </Fact>
        <Fact label="Created">
          {formatTime(s.createdAt, s.timezone)}
          {s.createdBy && <span class="hint">by {s.createdBy}</span>}
        </Fact>
      </dl>
      <h2>What the agent does</h2>
      <p class="prompt">{s.prompt}</p>
      <h2>Runs</h2>
      {runs.error && <Problem>{runs.error}</Problem>}
      {runs.data ? <Runs runs={runs.data} timezone={s.timezone} /> : !runs.error && <p class="muted">Loading runs…</p>}

      {open === "edit" && (
        <ScheduleForm
          api={api}
          info={info}
          schedule={s}
          onClose={close}
          onSaved={() => {
            close();
            notify("Saved.");
            void schedule.reload();
          }}
        />
      )}
      {open === "run" && (
        <Confirm
          title="Run now"
          action="Run now"
          onClose={close}
          onConfirm={async () => {
            await api.run(s.id);
            notify("Run requested.");
            setPollUntil(Date.now() + POLL_AFTER_RUN_MS);
            void runs.reload();
          }}
        >
          “{s.name}” will run right away{s.enabled ? "" : " although it is paused"}, and post {s.quiet ? "only if something needs attention" : "its answer to the channel"}.
        </Confirm>
      )}
      {open === "delete" && (
        <Confirm
          title="Delete schedule"
          action="Delete"
          danger
          onClose={close}
          onConfirm={async () => {
            await api.remove(s.id);
            notify(`Deleted “${s.name}”.`);
            location.hash = "#/";
          }}
        >
          “{s.name}” will stop running and be deleted. This cannot be undone.
        </Confirm>
      )}
    </main>
  );
}

function Admin({ session, onSignOut, onExpired }: { session: Session; onSignOut: () => void; onExpired: () => void }) {
  const api = useMemo(() => createApi(session, onExpired), [session]);
  const info = useLoad(api.info, "info");
  const id = useRoute();
  const [notice, setNotice] = useState<{ text: string }>();
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 5000);
    return () => clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    if (info.data) document.title = `${info.data.name} admin`;
  }, [info.data]);
  const page = info.data && { api, info: info.data, notify: (text: string) => setNotice({ text }) };
  return (
    <>
      <header>
        <strong>{info.data?.name ?? "Agent admin"}</strong>
        <span>{session.name}</span>
        <button onClick={onSignOut}>Sign out</button>
      </header>
      {page ? (
        id ? (
          <Detail key={id} id={id} {...page} />
        ) : (
          <List {...page} />
        )
      ) : (
        <main>{info.error ? <Problem>{info.error}</Problem> : <p class="muted">Loading…</p>}</main>
      )}
      <div class="notice" role="status">
        {notice && <span>{notice.text}</span>}
      </div>
    </>
  );
}

function App() {
  const [session, setSession] = useState(loadSession);
  const [expired, setExpired] = useState(false);
  const change = (next: Session | undefined, isExpired = false) => {
    saveSession(next);
    setSession(next);
    setExpired(isExpired);
  };
  return session ? (
    <Admin session={session} onSignOut={() => change(undefined)} onExpired={() => change(undefined, true)} />
  ) : (
    <SignIn key={String(expired)} expired={expired} onSignIn={(next) => change(next)} />
  );
}

render(<App />, document.getElementById("app")!);
