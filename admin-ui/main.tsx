import { render, type ComponentChildren } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import { createApi, loadToken, saveToken, type AgentInfo, type Api, type ScheduleRunView, type ScheduleView } from "./api.js";
import { ChatPage } from "./chat-page.js";
import { ChatSession } from "./chat-session.js";
import { EvalRunPage, EvalsPage } from "./evals-pages.js";
import { formatDuration, formatTime, SOURCES, timingText } from "./format.js";
import { McpPage, McpServerPage } from "./mcp-page.js";
import { ModelPage } from "./model-page.js";
import { MemoryPanel } from "./memory-panel.js";
import { PromptPanel, type PromptDraft } from "./prompt-panel.js";
import { RuntimePage } from "./runtime-page.js";
import { CodePromptForm, ScheduleForm } from "./schedule-form.js";
import { missingFor, ToolPage, ToolsPage } from "./tools-page.js";
import { TriggerPage, Triggers } from "./trigger-pages.js";
import { Confirm, Enabled, Fact, fontFor, Icon, messageOf, Page, Panel, Problem, Status, useLoad } from "./ui.js";

const POLL_MS = 3000;
const POLL_AFTER_RUN_MS = 2 * 60_000;
const linkTo = (id: string) => `#/schedules/${encodeURIComponent(id)}`;

type Section = "agent" | "chat" | "triggers" | "schedules" | "tools" | "mcp" | "evals" | "model" | "runtime";

function useRoute(): { section: Section; id?: string | undefined } {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const update = () => setHash(location.hash);
    addEventListener("hashchange", update);
    return () => removeEventListener("hashchange", update);
  }, []);
  if (hash === "#/chat") return { section: "chat" };
  if (hash === "#/runtime") return { section: "runtime" };
  if (hash === "#/model") return { section: "model" };
  const [, section, id] = /^#\/(triggers|schedules|tools|mcp|evals)(?:\/(.+))?$/.exec(hash) ?? [];
  if (!section) return { section: "agent" };
  try {
    return { section: section as Section, id: id && decodeURIComponent(id) };
  } catch {
    return { section: section as Section };
  }
}

function SignIn(props: { expired: boolean; onSignIn: (token: string) => void }) {
  const [token, setToken] = useState("");
  const [error, setError] = useState(props.expired ? "The agent no longer accepts that token. Sign in again." : undefined);
  const [busy, setBusy] = useState(false);
  const submit = async (event: Event) => {
    event.preventDefault();
    const given = token.trim();
    if (!/^[\x21-\x7e]+$/.test(given)) return setError("Enter the agent's admin token.");
    setBusy(true);
    try {
      await createApi(given, () => undefined).info();
      props.onSignIn(given);
    } catch (e) {
      setError(messageOf(e) === "a valid bearer token is required" ? "That token is not right." : messageOf(e));
      setBusy(false);
    }
  };
  return (
    <main class="sign-in">
      <span class="tile brand">
        <Icon name="brand" size={19} />
      </span>
      <h1>Agent Console</h1>
      <form noValidate onSubmit={(event) => void submit(event)}>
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

const needsAttention = (s: ScheduleView) => s.enabled && (s.lastStatus === "failed" || s.lastStatus === "refused");

const FILTERS: Record<string, { label: string; keep: (schedule: ScheduleView) => boolean }> = {
  all: { label: "All statuses", keep: () => true },
  on: { label: "On", keep: (s) => s.enabled },
  paused: { label: "Paused", keep: (s) => !s.enabled },
  attention: { label: "Needs attention", keep: needsAttention },
};

const Stat = (props: { label: string; value: number | undefined; children: ComponentChildren }) => (
  <div class="stat">
    <dt>{props.label}</dt>
    <dd>{props.value === undefined ? "—" : String(props.value).padStart(2, "0")}</dd>
    {props.children}
  </div>
);

function List({ api, info, notify }: PageProps) {
  const schedules = useLoad(api.list, "list");
  const [creating, setCreating] = useState(false);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");
  const all = schedules.data;
  const shown = all?.filter((s) => FILTERS[filter]!.keep(s) && s.name.toLowerCase().includes(search.trim().toLowerCase())) ?? [];
  return (
    <Page
      title="Schedules"
      parent={{ title: "Triggers", href: "#/triggers" }}
      hint={info.schedules.enabled ? "Review recurring agent runs and when they post." : "Schedules are off for this agent. Turn them on in its code."}
      actions={
        info.schedules.enabled && (
          <button class="primary" onClick={() => setCreating(true)}>
            <Icon name="plus" />
            New schedule
          </button>
        )
      }
    >
      {schedules.error && <Problem>{schedules.error}</Problem>}
      <dl class="stats">
        <Stat label="Total schedules" value={all?.length}>
          <Icon name="layers" size={16} />
        </Stat>
        <Stat label="On" value={all?.filter((s) => s.enabled).length}>
          <span class="good">
            <Icon name="check" size={16} />
          </span>
        </Stat>
        <Stat label="Needs attention" value={all?.filter(needsAttention).length}>
          <span class="warn">
            <Icon name="alert" size={16} />
          </span>
        </Stat>
      </dl>
      <Panel
        title="All schedules"
        count={all && shown.length}
        actions={
          <>
            <label class="search">
              <Icon name="search" size={16} />
              <input type="search" aria-label="Search schedules" placeholder="Search…" value={search} onInput={(e) => setSearch(e.currentTarget.value)} />
            </label>
            <select aria-label="Status" value={filter} onChange={(e) => setFilter(e.currentTarget.value)}>
              {Object.entries(FILTERS).map(([key, { label }]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </>
        }
      >
        {!all && !schedules.error && <p class="empty">Loading schedules…</p>}
        {all && shown.length === 0 && <p class="empty">{all.length ? "No schedule matches." : "No schedules yet."}</p>}
        {shown.length > 0 && (
          <table>
            <thead>
              <tr>
                <th>Schedule</th>
                <th>Status</th>
                <th>Source</th>
                <th>Next run</th>
                <th>Last run</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((s) => (
                <tr key={s.id}>
                  <td>
                    <div class="item">
                      <span class="tile">
                        <Icon name="schedule" />
                      </span>
                      <div>
                        <a class={fontFor(s.name)} href={linkTo(s.id)}>
                          {s.name}
                        </a>
                        <span class="hint">
                          {timingText(s)}
                          {s.timezone && ` · ${s.timezone}`}
                        </span>
                      </div>
                    </div>
                  </td>
                  <td data-label="Status">
                    <Enabled enabled={s.enabled} />
                  </td>
                  <td data-label="Source" class="muted">
                    {SOURCES[s.source]}
                  </td>
                  <td data-label="Next run" class="muted">
                    {s.enabled ? formatTime(s.nextRunAt, s.timezone) : "—"}
                  </td>
                  <td data-label="Last run">
                    <Status status={s.lastStatus} />
                    {s.lastRunAt && <span class="hint">{formatTime(s.lastRunAt, s.timezone)}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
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
    </Page>
  );
}

const Runs = ({ runs, timezone }: { runs: ScheduleRunView[]; timezone: string | null }) =>
  runs.length === 0 ? (
    <p class="empty">This schedule has not run yet.</p>
  ) : (
    <table>
      <thead>
        <tr>
          <th>Started</th>
          <th>Result</th>
          <th class="fit">Started by</th>
          <th>Took</th>
          <th>Detail</th>
        </tr>
      </thead>
      <tbody>
        {runs.map((run) => (
          <tr key={run.id}>
            <td class="fit">{formatTime(run.startedAt, timezone)}</td>
            <td data-label="Result">
              <Status status={run.status} />
            </td>
            <td data-label="Started by" class="fit">{run.trigger === "manual" ? "Run now" : "Schedule"}</td>
            <td data-label="Took" class="fit">{formatDuration(run)}</td>
            <td data-label="Detail">
              {run.detail && run.detail.length > 140 ? (
                <details class={fontFor(run.detail)}>
                  <summary>{run.detail.slice(0, 140)}…</summary>
                  {run.detail}
                </details>
              ) : (
                <span class={`detail ${fontFor(run.detail ?? "") ?? ""}`}>{run.detail ?? "—"}</span>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );

function Detail({ api, info, notify, id }: PageProps & { id: string }) {
  const schedule = useLoad(() => api.get(id), id);
  const runs = useLoad(() => api.runs(id), id);
  const tools = useLoad(api.tools, "tools");
  const usable = info.schedules.tools.map((tool) => tool.name);
  const [open, setOpen] = useState<"edit" | "prompt" | "code prompt" | "run" | "delete">();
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

  const parent = { title: "Schedules", href: "#/schedules" };
  const s = schedule.data;
  if (!s) {
    return (
      <Page title="Schedule" parent={parent}>
        {schedule.error ? <Problem>{schedule.error}</Problem> : <p class="muted">Loading the schedule…</p>}
      </Page>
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
    <Page
      title={s.name}
      parent={parent}
      hint={
        <span class="badges">
          <Enabled enabled={s.enabled} />
          <span class="badge">{SOURCES[s.source]}</span>
        </span>
      }
      actions={
        <>
          <button disabled={busy} onClick={() => void toggle()}>
            {s.enabled ? "Pause" : "Resume"}
          </button>
          {s.editable && s.cron && <button onClick={() => setOpen("edit")}>Edit</button>}
          {s.source !== "code" && (
            <button class="danger" onClick={() => setOpen("delete")}>
              Delete
            </button>
          )}
          <button class="primary" onClick={() => setOpen("run")}>
            Run now
          </button>
        </>
      }
    >
      {schedule.error && <Problem>{schedule.error}</Problem>}
      <Panel
        title="Details"
        hint={s.source === "code" && "This schedule is defined in the agent's code. You can change its prompt, pause it and run it here, and change the rest there."}
      >
        <dl class="facts">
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
            {s.tools.map((name) => {
              const missing = missingFor(s.source, name, tools.data, usable);
              return (
                <span key={name} class="named">
                  <span class="code">{name}</span>
                  {missing && <span class="badge refused">{missing}</span>}
                </span>
              );
            })}
            {tools.data && s.tools.every((name) => missingFor(s.source, name, tools.data, usable)) && (
              <span class="hint">It has no tool it can use, so its runs are refused.</span>
            )}
          </Fact>
          <Fact label="Created">
            {formatTime(s.createdAt, s.timezone)}
            {s.createdBy && <span class="hint">by {s.createdBy}</span>}
          </Fact>
        </dl>
      </Panel>
      <Panel
        title="What the agent does"
        hint={s.codePrompt !== null && "Changed here. The prompt in the agent's code is not in use."}
        actions={
          s.source === "code" && (
            <>
              {s.codePrompt !== null && <button onClick={() => setOpen("code prompt")}>Use the prompt in code</button>}
              <button onClick={() => setOpen("prompt")}>Edit prompt</button>
            </>
          )
        }
      >
        <div class="panel-body">
          <p class="prompt">{s.prompt}</p>
          {s.codePrompt !== null && (
            <details class="variable">
              <summary>The prompt in code</summary>
              <p class="prompt">{s.codePrompt}</p>
            </details>
          )}
        </div>
      </Panel>
      <Panel title="Runs" count={runs.data?.length}>
        {runs.error && <Problem>{runs.error}</Problem>}
        {runs.data ? <Runs runs={runs.data} timezone={s.timezone} /> : !runs.error && <p class="empty">Loading runs…</p>}
      </Panel>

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
      {open === "prompt" && (
        <CodePromptForm
          api={api}
          schedule={s}
          onClose={close}
          onSaved={() => {
            close();
            notify("Saved. The next run uses it.");
            void schedule.reload();
          }}
        />
      )}
      {open === "code prompt" && (
        <Confirm
          title="Use the prompt in code"
          action="Use the prompt in code"
          onClose={close}
          onConfirm={async () => {
            await api.update(s.id, { prompt: null });
            notify("The next run uses the prompt in code.");
            void schedule.reload();
          }}
        >
          The prompt saved here is deleted and cannot be brought back. The schedule follows the agent's code again, and later changes to it.
        </Confirm>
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
            location.hash = "#/schedules";
          }}
        >
          “{s.name}” will stop running and be deleted. This cannot be undone.
        </Confirm>
      )}
    </Page>
  );
}

type Drafts = Pick<Parameters<typeof PromptPanel>[0], "draft" | "setDraft">;

/** "product-manager-bot" as people would write it. */
const titleOf = (name: string) => name.split("-").map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");

const AgentPage = ({ api, info, notify, ...drafts }: PageProps & Drafts) => (
  <Page title={titleOf(info.name)} crumb="Agent" hint="Who the agent is and what it knows. Every trigger uses this.">
    <PromptPanel
      prompt={api.prompt()}
      title="System prompt"
      hint="What the agent is told before every message and scheduled run."
      applies="from the next message"
      notify={notify}
      {...drafts}
    />
    {info.memory.enabled && <MemoryPanel api={api} notify={notify} />}
  </Page>
);

const currentIf = (is: boolean) => (is ? ("page" as const) : undefined);

/** A menu group opens when one of its pages is shown and closes when the person leaves it. */
function useGroup(inside: boolean) {
  const [open, setOpen] = useState(inside);
  useEffect(() => setOpen(inside), [inside]);
  return [open, setOpen] as const;
}

/** Triggers and, under it, each message trigger and the schedules. The word is a link; the arrow only shows or hides the rest. */
function TriggersMenu({ section, id, triggers }: { section: Section; id: string | undefined; triggers: { key: string; name: string }[] }) {
  const [open, setOpen] = useGroup(section === "triggers" || section === "schedules");
  return (
    <>
      <div class="group">
        <a href="#/triggers" aria-current={currentIf(section === "triggers" && !id)}>
          <Icon name="trigger" />
          Triggers
        </a>
        <button class="ghost" aria-label="Show or hide triggers" aria-expanded={open} aria-controls="menu-triggers" onClick={() => setOpen(!open)}>
          <Icon name="chevron" size={14} />
        </button>
      </div>
      <div id="menu-triggers" class="children" hidden={!open}>
        {triggers.map((t) => (
          <a key={t.key} class={fontFor(t.name)} href={`#/triggers/${encodeURIComponent(t.key)}`} aria-current={currentIf(section === "triggers" && id === t.key)}>
            {t.name}
          </a>
        ))}
        <a href="#/schedules" aria-current={currentIf(section === "schedules")}>
          Schedules
        </a>
      </div>
    </>
  );
}

const CAPABILITIES: { section: Section; title: string }[] = [
  { section: "tools", title: "Tools" },
  { section: "mcp", title: "MCP servers" },
];

/** Has no page of its own, so the whole row shows or hides what is under it. */
function CapabilitiesMenu({ section }: { section: Section }) {
  const [open, setOpen] = useGroup(CAPABILITIES.some((c) => c.section === section));
  return (
    <>
      <button class="ghost fold" aria-expanded={open} aria-controls="menu-capabilities" onClick={() => setOpen(!open)}>
        <Icon name="layers" />
        Capabilities
        <Icon name="chevron" size={14} />
      </button>
      <div id="menu-capabilities" class="children" hidden={!open}>
        {CAPABILITIES.map((c) => (
          <a key={c.section} href={`#/${c.section}`} aria-current={currentIf(section === c.section)}>
            {c.title}
          </a>
        ))}
      </div>
    </>
  );
}

function Admin({ token, onSignOut, onExpired }: { token: string; onSignOut: () => void; onExpired: () => void }) {
  const api = useMemo(() => createApi(token, onExpired), [token]);
  const session = useMemo(() => new ChatSession(api), [api]);
  useEffect(() => () => session.stop(), [session]);
  const info = useLoad(api.info, "info");
  const { section, id } = useRoute();
  // Turning a tool on or off changes what a schedule can use.
  useEffect(() => {
    if (section === "schedules") void info.reload();
  }, [section]);
  const triggers = useLoad(api.triggers, "triggers");
  const runtime = useLoad(api.runtime, "runtime");
  const evals = useLoad(api.evals, "evals");
  const [menu, setMenu] = useState(false);
  // Unsaved edits by trigger key, with the system prompt's under "".
  const [drafts, setDrafts] = useState<Record<string, PromptDraft | undefined>>({});
  const draftOf = (key: string): Drafts => ({ draft: drafts[key], setDraft: (draft) => setDrafts((all) => ({ ...all, [key]: draft })) });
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
    <div class="shell">
      <header>
        <div class="workspace">
          <span class="tile brand">
            <Icon name="brand" size={19} />
          </span>
          <div>
            <strong>Agent Console</strong>
            <span class="hint">{info.data?.name ?? "…"}</span>
            {runtime.data?.host && <span class="hint host">{runtime.data.host.label}</span>}
          </div>
          <button class="ghost menu" aria-label="Menu" aria-expanded={menu} aria-controls="menu" onClick={() => setMenu(!menu)}>
            <Icon name="menu" />
          </button>
        </div>
        <div id="menu" class={menu ? "open" : undefined}>
          <nav aria-label="Sections" onClick={(event) => (event.target as Element).closest("a") && setMenu(false)}>
            <a href="#/" aria-current={currentIf(section === "agent")}>
              <Icon name="prompt" />
              Agent
            </a>
            <a href="#/chat" aria-current={currentIf(section === "chat")}>
              <Icon name="chat" />
              Chat
            </a>
            <TriggersMenu section={section} id={id} triggers={triggers.data ?? []} />
            <CapabilitiesMenu section={section} />
            {evals.data && (
              <a href="#/evals" aria-current={currentIf(section === "evals")}>
                <Icon name="evals" />
                Evals
              </a>
            )}
            <a href="#/model" aria-current={currentIf(section === "model")}>
              <Icon name="model" />
              Model
            </a>
            <a href="#/runtime" aria-current={currentIf(section === "runtime")}>
              <Icon name="runtime" />
              Runtime
            </a>
          </nav>
          <button class="ghost" onClick={onSignOut}>
            <Icon name="signOut" />
            Sign out
          </button>
        </div>
      </header>
      {page ? (
        section === "agent" ? (
          <AgentPage key="agent" {...page} {...draftOf("")} />
        ) : section === "chat" ? (
          <ChatPage key="chat" session={session} agent={page.info.name} />
        ) : section === "triggers" ? (
          id ? (
            <TriggerPage key={id} id={id} {...page} {...draftOf(id)} />
          ) : (
            <Triggers key="triggers" {...page} />
          )
        ) : section === "mcp" ? (
          id ? (
            <McpServerPage key={id} id={id} {...page} />
          ) : (
            <McpPage key="mcp" {...page} />
          )
        ) : section === "tools" ? (
          id ? (
            <ToolPage key={id} name={id} {...page} />
          ) : (
            <ToolsPage key="tools" {...page} />
          )
        ) : section === "evals" ? (
          id ? (
            <EvalRunPage key={id} id={id} api={api} evals={evals} />
          ) : (
            <EvalsPage key="evals" api={api} evals={evals} />
          )
        ) : section === "model" ? (
          <ModelPage api={api} />
        ) : section === "runtime" ? (
          <RuntimePage key="runtime" runtime={runtime} />
        ) : id ? (
          <Detail key={id} id={id} {...page} />
        ) : (
          <List key="schedules" {...page} />
        )
      ) : (
        <main>{info.error ? <Problem>{info.error}</Problem> : <p class="muted">Loading…</p>}</main>
      )}
      <div class="notice" role="status">
        {notice && <span>{notice.text}</span>}
      </div>
    </div>
  );
}

function App() {
  const [token, setToken] = useState(loadToken);
  const [expired, setExpired] = useState(false);
  const change = (next: string | undefined, isExpired = false) => {
    saveToken(next);
    setToken(next);
    setExpired(isExpired);
  };
  return token ? (
    <Admin token={token} onSignOut={() => change(undefined)} onExpired={() => change(undefined, true)} />
  ) : (
    <SignIn key={String(expired)} expired={expired} onSignIn={(next) => change(next)} />
  );
}

render(<App />, document.getElementById("app")!);
