import { useEffect, useState } from "preact/hooks";
import { ApiError, type Api, type ToolsView, type ToolVersionView, type ToolView } from "./api.js";
import { formatTime } from "./format.js";
import { Confirm, fontFor, Icon, Inputs, messageOf, Page, Panel, Problem, useLoad, type Loaded } from "./ui.js";

export const toolLink = (name: string) => `#/tools/${encodeURIComponent(name)}`;
/** A server in code may have the name of one added in the UI, so its page has an id of its own. */
export const codeServerLink = (name: string) => `#/mcp/${encodeURIComponent(`code:${name}`)}`;
export const calledText = (approval: ToolView["approval"]) => (approval === "confirm" ? "Asks first" : "Runs at once");
const isChanged = (tool: ToolView) => tool.saved.enabled !== null || tool.saved.approval !== null || tool.saved.description !== null;

export const OnOff = ({ on }: { on: boolean }) => <span class={`badge ${on ? "on" : ""}`}>{on ? "On" : "Off"}</span>;

export const ToolkitErrors = ({ errors }: { errors: ToolsView["errors"] }) => (
  <>
    {errors.map(({ toolkit, error }) => (
      <Problem key={toolkit}>
        The tools of {toolkit} did not load, so the agent does not have them: {error}
      </Problem>
    ))}
  </>
);

const quoted = (names: string[]) => names.map((name) => `“${name}”`).join(", ");

/** Schedules whose runs drop the tool when it is off or, with no one there to click, asks first. */
function losing(tool: ToolView, next: { enabled: boolean; approval: ToolView["approval"] }): string[] {
  const has = (source: string, state: { enabled: boolean; approval: ToolView["approval"] }) => state.enabled && (source === "chat" || state.approval === "auto");
  return tool.usedBy.schedules.filter((s) => has(s.source, tool) && !has(s.source, next)).map((s) => s.name);
}

const Losing = ({ names, when }: { names: string[]; when: string }) =>
  names.length === 0 ? null : (
    <span class="caution">
      {quoted(names)} {names.length === 1 ? "uses" : "use"} this tool and will run without it{when}. A schedule left with no tool does not run.
    </span>
  );

/** Why a schedule's runs do not get a tool; undefined when they do. */
export function missingFor(source: string, name: string, tools: ToolsView | undefined): string | undefined {
  if (!tools) return undefined;
  const tool = tools.tools.find((t) => t.name === name);
  if (!tool) return tools.errors.length ? "Did not load, runs without it" : "Not available, runs without it";
  if (!tool.enabled) return "Off, runs without it";
  if (tool.approval === "confirm" && source !== "chat") return "Asks first, runs without it";
  return undefined;
}

interface Props {
  api: Api;
  notify: (text: string) => void;
}

export function ToolsPage({ api, notify }: Props) {
  const tools = useLoad(api.tools, "tools");
  const [search, setSearch] = useState("");
  const [removing, setRemoving] = useState<string>();
  const data = tools.data;
  const term = search.trim().toLowerCase();
  // The tools of MCP servers are listed with their server.
  const internal = data?.tools.filter((t) => t.mcpServer === null) ?? [];
  const shown = internal.filter((t) => t.name.toLowerCase().includes(term) || t.description.toLowerCase().includes(term));
  const unused = data?.unused.find((u) => u.name === removing);
  return (
    <Page
      title="Tools"
      section="Capabilities"
      hint="Built into this agent. Its code decides what each one can do. Here you can turn one off, make it ask first or change what the model reads about it."
      actions={
        <label class="search">
          <Icon name="search" size={16} />
          <input type="search" aria-label="Search tools" placeholder="Search…" value={search} onInput={(e) => setSearch(e.currentTarget.value)} />
        </label>
      }
    >
      {tools.error && <Problem>{tools.error}</Problem>}
      {data && <ToolkitErrors errors={data.errors} />}
      <Panel title="Internal tools" count={data && shown.length}>
        {!data && !tools.error && <p class="empty">Loading tools…</p>}
        {data && shown.length === 0 && <p class="empty">{internal.length ? "No tool matches." : "This agent has no tools."}</p>}
        {shown.length > 0 && (
          <table>
            <thead>
              <tr>
                <th>Tool</th>
                <th>Status</th>
                <th>When called</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((t) => (
                <tr key={t.name}>
                  <td>
                    <span class="named">
                      <a class="code" href={toolLink(t.name)}>
                        {t.name}
                      </a>
                      {isChanged(t) && <span class="badge">Changed</span>}
                      {t.builtIn && <span class="badge">Part of the SDK</span>}
                    </span>
                    <span class={`hint clamp ${fontFor(t.description) ?? ""}`}>{t.description}</span>
                  </td>
                  <td data-label="Status" class="fit">
                    <OnOff on={t.enabled} />
                  </td>
                  <td data-label="When called" class="fit">
                    {calledText(t.approval)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
      {data && data.unused.length > 0 && (
        <Panel title="Settings with no tool" count={data.unused.length}>
          <ul class="rows">
            {data.unused.map((u) => (
              <li key={u.name}>
                <div>
                  <strong class="code">{u.name}</strong>
                  <span class="hint">
                    {u.enabled === false ? "Saved as off" : "Settings are saved for it"},{" "}
                    {data.errors.length
                      ? "but no tool with this name loaded. It may belong to the tools that did not load, so its settings are kept."
                      : "but the agent's code has no tool with this name. If it was renamed, the new name uses the settings in code."}
                  </span>
                </div>
                {data.errors.length === 0 && <button onClick={() => setRemoving(u.name)}>Remove</button>}
              </li>
            ))}
          </ul>
        </Panel>
      )}
      {unused && (
        <Confirm
          title="Remove these settings"
          action="Remove"
          danger
          onClose={() => setRemoving(undefined)}
          onConfirm={async () => {
            await api.saveTool(unused.name, { enabled: null, approval: null, description: null, version: unused.version });
            notify("Removed.");
            await tools.reload();
          }}
        >
          If the agent's code gets a tool named {unused.name} again, it starts with the settings in code.
        </Confirm>
      )}
    </Page>
  );
}

/** An unsaved edit. It is dropped on leaving the page. */
interface Draft {
  enabled: boolean;
  confirm: boolean;
  description: string;
  version: number;
}

function changesOf(versions: ToolVersionView[], index: number): string {
  const now = versions[index]!;
  const before = versions[index + 1] ?? { enabled: null, approval: null, description: null };
  const parts: string[] = [];
  if ((now.enabled === false) !== (before.enabled === false)) parts.push(now.enabled === false ? "turned off" : "turned on");
  if (now.approval !== before.approval) parts.push(now.approval ? "asks first" : "Confirm as in code");
  if (now.description !== before.description) parts.push(now.description === null ? "description from code" : "description edited");
  const text = parts.join(", ") || "no change";
  return text[0]!.toUpperCase() + text.slice(1);
}

const Versions = (props: { history: Loaded<ToolVersionView[]>; current: number; onLoad: (version: ToolVersionView) => void }) => (
  <Panel title="Versions" count={props.history.data?.length}>
    {props.history.error && <Problem>{props.history.error}</Problem>}
    {props.history.data?.length === 0 && <p class="empty">Nothing has been changed here yet.</p>}
    {Boolean(props.history.data?.length) && (
      <table>
        <thead>
          <tr>
            <th>Version</th>
            <th>Saved</th>
            <th>Change</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {props.history.data!.map((v, index) => (
            <tr key={v.version}>
              <td>
                <span class="named">
                  {v.version}
                  {v.version === props.current && <span class="badge on">In use</span>}
                </span>
              </td>
              <td data-label="Saved">
                {formatTime(v.createdAt)}
                <span class="hint">by {v.createdBy}</span>
              </td>
              <td data-label="Change">
                {changesOf(props.history.data!, index)}
                {v.description !== null && (
                  <details class={fontFor(v.description)}>
                    <summary class="muted">Description</summary>
                    {v.description}
                  </details>
                )}
              </td>
              <td>{v.version !== props.current && <button onClick={() => props.onLoad(v)}>Load into editor</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    )}
  </Panel>
);

export function ToolPage({ api, notify, name }: Props & { name: string }) {
  const tools = useLoad(api.tools, "tools");
  const history = useLoad(() => api.toolHistory(name), name);
  const [draft, setDraft] = useState<Draft>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<"off" | "code">();

  useEffect(() => {
    if (!draft) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    addEventListener("beforeunload", warn);
    return () => removeEventListener("beforeunload", warn);
  }, [Boolean(draft)]);

  const t = tools.data?.tools.find((tool) => tool.name === name);
  const parent = t?.mcpServer ? { title: t.mcpServer, href: codeServerLink(t.mcpServer) } : { title: "Tools", href: "#/tools" };
  if (!t) {
    return (
      <Page title={name} code parent={parent}>
        {tools.error ? <Problem>{tools.error}</Problem> : !tools.data ? <p class="muted">Loading the tool…</p> : <Problem>The agent has no tool named {name}.</Problem>}
        {tools.data && <ToolkitErrors errors={tools.data.errors} />}
      </Page>
    );
  }

  const fixed = t.codeApproval === "confirm";
  const saved: Draft = { enabled: t.enabled, confirm: t.approval === "confirm", description: t.description, version: t.version };
  const form = draft ?? saved;
  const approval = form.confirm || fixed ? "confirm" : "auto";
  const max = tools.data!.maxDescription;
  const edit = (change: Partial<Draft>) => {
    setError(undefined);
    const next = { ...form, ...change };
    setDraft(next.enabled === saved.enabled && next.confirm === saved.confirm && next.description === saved.description ? undefined : next);
  };
  const reload = () => Promise.all([tools.reload(), history.reload()]);
  const settings = (from: Draft) => ({
    enabled: from.enabled ? null : false,
    // A Confirm that was added here stays saved even while the code requires one too.
    approval: fixed ? t.saved.approval : from.confirm ? ("confirm" as const) : null,
    description: from.description.trim() === t.codeDescription.trim() ? null : from.description.trim(),
    version: from.version,
  });
  const save = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await api.saveTool(name, settings(form));
      await reload();
      setDraft(undefined);
      notify("Saved. The agent uses it from the next question.");
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        const latest = await api.tools().catch(() => undefined);
        await reload();
        const version = latest?.tools.find((tool) => tool.name === name)?.version;
        if (version !== undefined) setDraft({ ...form, version });
        setError("Someone saved another version while you were editing. Your changes are still here. Compare them with the version in use below, then save again to replace that one.");
      } else {
        setError((e instanceof ApiError && Object.values(e.fields)[0]) || messageOf(e));
      }
    }
    setBusy(false);
  };
  /** Turning a tool off or on leaves an unsaved edit of the rest alone. */
  const switchTo = async (enabled: boolean) => {
    await api.saveTool(name, { ...settings(saved), enabled: enabled ? null : false });
    await reload();
    if (draft) setDraft({ ...draft, enabled, version: t.version + 1 });
    notify(enabled ? "Turned on. The agent can use it from the next question." : "Turned off. The agent stops using it from the next question.");
  };

  return (
    <Page
      title={name}
      code
      parent={parent}
      hint={
        <span class="badges">
          <OnOff on={t.enabled} />
          <span class="badge">{t.builtIn ? "Part of the SDK" : (t.toolkit ?? "Agent code")}</span>
          {isChanged(t) && <span class="badge">Changed</span>}
        </span>
      }
      actions={
        <>
          {isChanged(t) && <button onClick={() => setOpen("code")}>Use the settings in code</button>}
          {t.enabled ? (
            <button class="danger" onClick={() => setOpen("off")}>
              Turn off
            </button>
          ) : (
            <button class="primary" onClick={() => void switchTo(true).catch((e: unknown) => setError(messageOf(e)))}>
              Turn on
            </button>
          )}
        </>
      }
    >
      {tools.error && <Problem>{tools.error}</Problem>}
      <Panel title="Behavior">
        <form
          class="panel-body"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <label>
            When the agent calls it
            <select disabled={fixed} value={approval} onChange={(e) => edit({ confirm: e.currentTarget.value === "confirm" })}>
              <option value="auto">Run at once</option>
              <option value="confirm">Ask the person to confirm first</option>
            </select>
            <span class="hint">
              {fixed ? "The agent's code requires Confirm, so it cannot be removed here." : "Schedules cannot use a tool that asks first, because nobody is there to confirm."}
            </span>
          </label>
          <Losing names={losing(t, { enabled: form.enabled, approval })} when=" once you save" />
          <label>
            Description for the model
            <textarea
              id="description"
              class={fontFor(form.description)}
              rows={4}
              value={form.description}
              aria-invalid={form.description.length > max}
              onInput={(e) => edit({ description: e.currentTarget.value })}
            />
            <span class="hint">
              The model reads this to decide when to use the tool. {form.description.trim().length.toLocaleString()} of {max.toLocaleString()} characters.
            </span>
          </label>
          {t.saved.description !== null && (
            <details>
              <summary>The description in code</summary>
              <p class={`hint ${fontFor(t.codeDescription) ?? ""}`}>{t.codeDescription}</p>
            </details>
          )}
          {form.enabled !== t.enabled && <span class="caution">Saving also turns the tool {form.enabled ? "on" : "off"}, as in the version you loaded.</span>}
          {error && <Problem>{error}</Problem>}
          <div class="buttons">
            <button class="primary" disabled={busy || !draft || !form.description.trim() || form.description.trim().length > max}>
              Save
            </button>
            {draft && (
              <button
                type="button"
                onClick={() => {
                  setDraft(undefined);
                  setError(undefined);
                }}
              >
                Discard changes
              </button>
            )}
          </div>
        </form>
      </Panel>
      <div class="columns">
        <Panel title="Used by">
          <dl class="facts">
            <div>
              <dt>Schedules</dt>
              {t.usedBy.schedules.length === 0 && <dd>None</dd>}
              {t.usedBy.schedules.map((s) => (
                <dd key={s.id}>
                  <a class={fontFor(s.name)} href={`#/schedules/${encodeURIComponent(s.id)}`}>
                    {s.name}
                  </a>
                </dd>
              ))}
            </div>
            <div>
              <dt>System prompt</dt>
              <dd>
                {t.usedBy.prompt ? (
                  <>
                    Mentions this tool by name. If you turn the tool off, edit the <a href="#/prompt">prompt</a> too.
                  </>
                ) : (
                  "Does not mention this tool."
                )}
              </dd>
            </div>
          </dl>
        </Panel>
        <Panel title="Inputs" hint="Set in code.">
          <Inputs schema={t.inputSchema} />
        </Panel>
      </div>
      <Versions
        history={history}
        current={t.version}
        onLoad={(v) => {
          edit({ enabled: v.enabled !== false, confirm: fixed || v.approval === "confirm", description: v.description ?? t.codeDescription });
          document.getElementById("description")?.focus();
        }}
      />
      {open === "off" && (
        <Confirm title="Turn off this tool" action="Turn off" danger onClose={() => setOpen(undefined)} onConfirm={() => switchTo(false)}>
          The agent stops using <span class="code">{name}</span> from the next question. Confirm buttons already posted for it will no longer work.
          <Losing names={losing(t, { enabled: false, approval: t.approval })} when="" />
        </Confirm>
      )}
      {open === "code" && (
        <Confirm
          title="Use the settings in code"
          action="Use the settings in code"
          onClose={() => setOpen(undefined)}
          onConfirm={async () => {
            await api.saveTool(name, { enabled: null, approval: null, description: null, version: t.version });
            setDraft(undefined);
            await reload();
            notify("The settings in code are in use from the next question.");
          }}
        >
          {t.enabled ? "The tool" : "The tool turns on and"} goes back to the description and Confirm setting in the agent's code, and follows later changes to them. Your versions stay in the list
          below{draft ? ", but your unsaved changes are lost" : ""}.
        </Confirm>
      )}
    </Page>
  );
}
