import { useState } from "preact/hooks";
import { ApiError, type Api, type McpServerView, type McpView } from "./api.js";
import { formatTime } from "./format.js";
import { Before, entryOf, Review, ServerDialog, ToolInputs, withServer, type McpEdit } from "./mcp-edit.js";
import { calledText, codeServerLink, OnOff, toolLink } from "./tools-page.js";
import { Dialog, fontFor, Icon, messageOf, Page, Panel, Problem, useLoad } from "./ui.js";

type Server = McpServerView;
type ServerTool = Server["tools"][number];

const linkOf = (server: Server) => (server.source === "code" ? codeServerLink(server.name) : `#/mcp/${encodeURIComponent(server.name)}`);

const STATUS = { connected: { text: "Connected", tone: "on" }, failed: { text: "Not connected", tone: "failed" }, off: { text: "Off", tone: "" } };
const Connection = ({ server }: { server: Server }) => <span class={`badge ${STATUS[server.status].tone}`}>{STATUS[server.status].text}</span>;

interface Props {
  api: Api;
  notify: (text: string) => void;
}

const NO_KEY = "This agent has no encryption key, so tokens cannot be saved. Set the AGENT_ENCRYPTION_KEY secret to at least 32 random characters. Servers that need no token work without it.";

export function McpPage({ api, notify }: Props) {
  const mcp = useLoad(api.mcp, "mcp");
  const [open, setOpen] = useState<"form" | "json">();
  const view = mcp.data;
  return (
    <Page
      title="MCP servers"
      section="Capabilities"
      hint="Tools from other services. A new server's tools stay off until you turn them on."
      actions={
        view?.editable && (
          <>
            <button onClick={() => setOpen("json")}>Edit as JSON</button>
            <button class="primary" onClick={() => setOpen("form")}>
              <Icon name="plus" />
              Add server
            </button>
          </>
        )
      }
    >
      {mcp.error && <Problem>{mcp.error}</Problem>}
      {view?.editable && !view.canStoreTokens && <span class="caution">{NO_KEY}</span>}
      <Panel
        title="Servers"
        count={view?.servers.length}
        hint={view && !view.editable && "Servers cannot be added here, because this agent's code does not list the hosts they may be on (mcp.hosts)."}
      >
        {!view && !mcp.error && <p class="empty">Connecting to the servers…</p>}
        {view?.servers.length === 0 && <p class="empty">No servers yet.</p>}
        {Boolean(view?.servers.length) && (
          <table>
            <thead>
              <tr>
                <th>Server</th>
                <th>Connection</th>
                <th>Tools on</th>
                <th>Set up in</th>
              </tr>
            </thead>
            <tbody>
              {view!.servers.map((s) => (
                <tr key={linkOf(s)}>
                  <td>
                    <span class="named">
                      <a href={linkOf(s)}>{s.name}</a>
                    </span>
                    <span class="hint code">{s.url ?? "A service of this agent"}</span>
                    {s.error && <Problem>{s.error}</Problem>}
                  </td>
                  <td data-label="Connection" class="fit">
                    <Connection server={s} />
                  </td>
                  <td data-label="Tools on" class="fit">
                    {s.status === "connected" ? `${s.tools.filter((t) => t.state === "on").length} of ${s.tools.filter((t) => t.state !== "gone").length}` : "—"}
                    {s.tools.some((t) => t.state === "changed") && <span class="hint">Some need review</span>}
                  </td>
                  <td data-label="Set up in">
                    {s.source === "admin" ? "This page" : "Agent code"}
                    {s.source === "code" && <span class="hint">Turn its tools on or off here</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
      {open && (
        <ServerDialog
          api={api}
          view={view!}
          start={open}
          onClose={() => setOpen(undefined)}
          onSaved={(_, name) => {
            setOpen(undefined);
            notify(name ? "Added. Turn on the tools the agent should have." : "Saved. The agent uses it from the next question.");
            if (name) location.hash = `#/mcp/${encodeURIComponent(name)}`;
            else void mcp.reload();
          }}
        />
      )}
    </Page>
  );
}

const CodeTools = ({ server }: { server: Server }) => (
  <Panel title="Tools" count={server.tools.length} hint="The agent's code decides which tools it has. Open one to turn it off, make it ask first or change its description.">
    {server.tools.length === 0 ? (
      <p class="empty">No tools loaded.</p>
    ) : (
      <table>
        <thead>
          <tr>
            <th>Tool</th>
            <th>Status</th>
            <th>When called</th>
          </tr>
        </thead>
        <tbody>
          {server.tools.map((t) => (
            <tr key={t.name}>
              <td>
                <span class="named">
                  <a class="code" href={toolLink(t.name)}>
                    {t.name}
                  </a>
                </span>
                <span class={`hint clamp ${fontFor(t.description) ?? ""}`}>{t.description}</span>
              </td>
              <td data-label="Status" class="fit">
                <OnOff on={t.state === "on"} />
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
);

interface Choice {
  on: boolean;
  approval: ServerTool["approval"];
}

function noteOf(tool: ServerTool): string | undefined {
  if (tool.state === "changed") return tool.reviewedDescription === null ? "Not reviewed yet" : "Changed by the server, review it";
  if (tool.state === "gone") return "The server no longer has it";
  return undefined;
}

function AddedTools(props: { view: McpView; server: Server; onReview: (edit: McpEdit) => void; draft: Map<string, Choice>; setDraft: (draft: Map<string, Choice>) => void }) {
  const { view, server, draft, setDraft } = props;
  const entry = entryOf(view.config, server.name)!;
  const granted = (t: ServerTool) => Object.hasOwn(entry.tools ?? {}, t.name);
  // A changed tool is off for the agent, whatever is saved.
  const savedChoice = (t: ServerTool): Choice => ({ on: granted(t) && t.state !== "changed", approval: t.approval });
  const choiceOf = (t: ServerTool) => draft.get(t.name) ?? savedChoice(t);
  const choose = (t: ServerTool, next: Partial<Choice>) => {
    const choice = { ...choiceOf(t), ...next };
    const saved = savedChoice(t);
    const changed = new Map(draft).set(t.name, choice);
    if (choice.on === saved.on && (!choice.on || choice.approval === saved.approval)) changed.delete(t.name);
    setDraft(changed);
  };
  const review = () => {
    const tools: [string, Choice["approval"]][] = [];
    const reviewed: [string, string][] = [];
    for (const t of server.tools) {
      const choice = choiceOf(t);
      // A changed tool that was left alone keeps waiting for its review.
      if (choice.on || (t.state === "changed" && !draft.has(t.name))) tools.push([t.name, choice.approval]);
      if (choice.on && t.fingerprint && (t.state === "off" || t.state === "changed")) reviewed.push([t.name, t.fingerprint]);
    }
    props.onReview({
      config: withServer(view.config, server.name, { ...entry, tools: Object.fromEntries(tools) }),
      reviewed: { [server.name]: Object.fromEntries(reviewed) },
      version: view.version,
    });
  };
  return (
    <Panel title="Tools" count={server.tools.length} hint="The server lists these. If it changes a tool, that tool turns off until you review it. Schedules cannot use them, and a trigger only if its code lists them.">
      {server.tools.length === 0 ? (
        <p class="empty">{server.status === "connected" ? "The server has no tools." : "The tools show when the server is connected."}</p>
      ) : (
        <>
          <table>
            <thead>
              <tr>
                <th>On</th>
                <th>Tool</th>
                <th>When called</th>
              </tr>
            </thead>
            <tbody>
              {server.tools.map((t) => {
                const choice = choiceOf(t);
                const note = noteOf(t);
                return (
                  <tr key={t.name}>
                    <td data-label="On">
                      <input type="checkbox" aria-label={`Turn on ${t.name}`} checked={choice.on} disabled={t.state === "unusable" && !granted(t)} onChange={(e) => choose(t, { on: e.currentTarget.checked })} />
                    </td>
                    <td>
                      <span class="named">
                        <span class="code">{t.name}</span>
                        {note && <span class="badge refused">{note}</span>}
                      </span>
                      <span class={`hint ${fontFor(t.description) ?? ""}`}>{t.description}</span>
                      <Before tool={t} />
                      {t.problem && <Problem>{t.problem}</Problem>}
                      {t.fingerprint && <ToolInputs schema={t.inputSchema} />}
                    </td>
                    <td data-label="When called" class="fit">
                      <select aria-label={`When ${t.name} is called`} disabled={!choice.on} value={choice.approval} onChange={(e) => choose(t, { approval: e.currentTarget.value as Choice["approval"] })}>
                        <option value="confirm">Asks first</option>
                        <option value="auto">Runs at once</option>
                      </select>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div class="panel-foot buttons">
            <button class="primary" disabled={!draft.size} onClick={review}>
              Review changes
            </button>
            {draft.size > 0 && <button onClick={() => setDraft(new Map())}>Discard changes</button>}
          </div>
        </>
      )}
    </Panel>
  );
}

function authText(view: McpView, server: Server): string {
  const headers = Object.keys(entryOf(view.config, server.name)?.headers ?? {});
  if (!headers.length) return "None";
  const bearer = headers.length === 1 && headers[0]!.toLowerCase() === "authorization";
  return bearer ? "Authorization header" : `${headers.length === 1 ? "Header" : "Headers"} ${headers.join(", ")}`;
}

export function McpServerPage({ api, notify, id }: Props & { id: string }) {
  const mcp = useLoad(api.mcp, "mcp");
  /** The answer of the last save or check, until the next load. */
  const [latest, setLatest] = useState<McpView>();
  const [draft, setDraft] = useState(new Map<string, Choice>());
  const [review, setReview] = useState<{ title: string; action?: string; edit: McpEdit; note?: string; danger?: boolean; done: string; gone?: boolean }>();
  const [editing, setEditing] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string>();

  const parent = { title: "MCP servers", href: "#/mcp" };
  const view = latest ?? mcp.data;
  const s = view?.servers.find((server) => (server.source === "code" ? `code:${server.name}` : server.name) === id);
  const name = id.replace(/^code:/, "");
  if (!view || !s) {
    return (
      <Page title={name} parent={parent}>
        {mcp.error ? <Problem>{mcp.error}</Problem> : !view ? <p class="muted">Connecting to the server…</p> : <Problem>The agent has no MCP server named {name}.</Problem>}
      </Page>
    );
  }

  const entry = entryOf(view.config, s.name);
  const check = async () => {
    setChecking(true);
    setError(undefined);
    try {
      const checked = await api.checkMcp();
      setLatest(checked);
      const now = checked.servers.find((server) => server.source === s.source && server.name === s.name);
      if (now?.status === "connected") notify("Connected.");
    } catch (e) {
      setError(messageOf(e));
    }
    setChecking(false);
  };
  const refused = async (e: unknown) => {
    setReview(undefined);
    if (e instanceof ApiError && e.status === 409) {
      const now = await api.mcp().catch(() => undefined);
      if (now) setLatest(now);
      return setError("Someone else changed the servers in the meantime. This page shows what is saved now, with your changes still marked. Review them again.");
    }
    setError((e instanceof ApiError && Object.values(e.fields)[0]) || messageOf(e));
  };
  const switchTo = (disabled: boolean) => {
    const { disabled: _, ...rest } = entry!;
    setReview({
      title: disabled ? "Turn off this server" : "Turn on this server",
      action: disabled ? "Turn off" : "Turn on",
      edit: { config: withServer(view.config, s.name, { ...rest, ...(disabled ? { disabled } : {}) }), version: view.version },
      danger: disabled,
      note: disabled ? "The agent stops using its tools from the next question. Your choices and the saved token are kept." : "The agent can use the tools that are on from the next question.",
      done: disabled ? "Turned off." : "Turned on.",
    });
  };

  return (
    <Page
      title={s.name}
      parent={parent}
      hint={
        <span class="badges">
          <Connection server={s} />
          <span class="badge">{s.source === "code" ? "Agent code" : "Added here"}</span>
        </span>
      }
      actions={
        s.source === "admin" && (
          <>
            {s.status !== "off" && (
              <button disabled={checking} onClick={() => void check()}>
                {checking ? "Checking…" : "Check connection"}
              </button>
            )}
            <button onClick={() => switchTo(s.status !== "off")}>{s.status === "off" ? "Turn on" : "Turn off"}</button>
            <button
              class="danger"
              onClick={() =>
                setReview({
                  title: "Remove this server",
                  action: "Remove",
                  edit: { config: withServer(view.config, s.name, undefined), version: view.version },
                  danger: true,
                  note: "The agent loses its tools from the next question, and the saved token is deleted. This cannot be undone.",
                  done: `Removed ${s.name}.`,
                  gone: true,
                })
              }
            >
              Remove
            </button>
          </>
        )
      }
    >
      {s.error && <Problem>{s.error}</Problem>}
      {error && <Problem>{error}</Problem>}
      {s.source === "code" ? (
        <CodeTools server={s} />
      ) : (
        <>
          <Panel title="Connection" actions={<button onClick={() => setEditing(true)}>Edit</button>}>
            <dl class="facts">
              <div>
                <dt>URL</dt>
                <dd class="code">{s.url}</dd>
              </div>
              <div>
                <dt>Authentication</dt>
                <dd>
                  {authText(view, s)}
                  {s.secrets.map((secret) => (
                    <span key={secret.name} class="hint">
                      <span class="code">{secret.name}</span>:{" "}
                      {secret.savedAt ? `saved ${formatTime(secret.savedAt)} by ${secret.savedBy}. It cannot be shown again.` : "no saved value."}
                    </span>
                  ))}
                </dd>
              </div>
              <div>
                <dt>Names the agent sees</dt>
                <dd>
                  <span class="code">{s.tools[0]?.toolName ?? `${s.name}_search`}</span> and so on
                </dd>
              </div>
            </dl>
          </Panel>
          <AddedTools
            view={view}
            server={s}
            draft={draft}
            setDraft={setDraft}
            onReview={(edit) => {
              setError(undefined);
              setReview({ title: "Review the changes", edit, done: "Saved. The agent uses it from the next question." });
            }}
          />
        </>
      )}
      {review && (
        <Dialog title={review.title} onClose={() => setReview(undefined)}>
          {review.note && <p>{review.note}</p>}
          <Review
            api={api}
            edit={review.edit}
            back="Cancel"
            action={review.action ?? "Save"}
            danger={review.danger ?? false}
            onBack={() => setReview(undefined)}
            onRefused={(e) => void refused(e)}
            onSaved={(saved) => {
              notify(review.done);
              setReview(undefined);
              setError(undefined);
              if (review.gone) return void (location.hash = "#/mcp");
              setLatest(saved);
              // Turning the server off or on leaves unsaved choices alone.
              if (!review.note) setDraft(new Map());
            }}
          />
        </Dialog>
      )}
      {editing && (
        <ServerDialog
          api={api}
          view={view}
          start="form"
          server={s.name}
          onClose={() => setEditing(false)}
          onSaved={(saved) => {
            setEditing(false);
            setError(undefined);
            setLatest(saved);
            notify("Saved. The agent uses it from the next question.");
          }}
        />
      )}
    </Page>
  );
}
