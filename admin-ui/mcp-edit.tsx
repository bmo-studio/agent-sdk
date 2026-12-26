import { useEffect, useState } from "preact/hooks";
import { ApiError, type Api, type McpPreview, type McpServerJson, type McpServersJson, type McpServerView, type McpView } from "./api.js";
import { formatTime } from "./format.js";
import { calledText } from "./tools-page.js";
import { Dialog, fontFor, Inputs, messageOf, Problem } from "./ui.js";

type Config = McpServersJson;
type Values = Record<string, Record<string, string>>;

/** What a person is about to save, before they have seen its preview. */
export interface McpEdit {
  config: Config;
  secrets?: Values;
  reviewed?: Values;
  version: number;
}

export const entryOf = (config: Config, name: string): McpServerJson | undefined => (Object.hasOwn(config.mcpServers, name) ? config.mcpServers[name] : undefined);

/** The configuration with one server replaced, added or, without `entry`, removed. */
export function withServer(config: Config, name: string, entry: McpServerJson | undefined): Config {
  const servers = new Map(Object.entries(config.mcpServers));
  if (entry) servers.set(name, entry);
  else servers.delete(name);
  return { mcpServers: Object.fromEntries(servers) };
}

/** What the server said when the tool was reviewed, next to what it says now. */
export const Before = ({ tool }: { tool: McpServerView["tools"][number] }) =>
  tool.reviewedDescription === null ? null : tool.reviewedDescription === tool.description ? (
    <span class="hint">Its inputs changed.</span>
  ) : (
    <span class={`hint ${fontFor(tool.reviewedDescription) ?? ""}`}>Was: {tool.reviewedDescription}</span>
  );

export const ToolInputs = ({ schema }: { schema: Record<string, unknown> }) => (
  <details>
    <summary class="muted">Inputs</summary>
    <Inputs schema={schema} />
  </details>
);

interface ReviewProps {
  api: Api;
  edit: McpEdit;
  back: string;
  action?: string;
  danger?: boolean;
  onBack: () => void;
  onSaved: (view: McpView) => void;
  /** The edit was refused: by its fields, or because someone else saved first. */
  onRefused: (error: unknown) => void;
}

/** Shows what saving would change, as the server describes its tools right now, and saves exactly that. */
export function Review({ api, edit, back, action = "Save", danger, onBack, onSaved, onRefused }: ReviewProps) {
  const [preview, setPreview] = useState<McpPreview>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let current = true;
    api.previewMcp(edit).then(
      (value) => current && setPreview(value),
      (error: unknown) => current && onRefused(error),
    );
    return () => void (current = false);
  }, [edit]);
  const save = async () => {
    setBusy(true);
    try {
      onSaved(await api.saveMcp({ ...edit, reviewed: preview!.reviewed }));
    } catch (error) {
      onRefused(error);
    }
  };
  const nothing = preview && !preview.changes.length && !preview.review.length;
  return (
    <div class="review">
      {!preview && <p class="muted">Checking the changes with the server…</p>}
      {nothing && <p>Nothing changes.</p>}
      {preview?.changes.map(({ server, changes }) => (
        <div key={server}>
          <strong>{server}</strong>
          <ul>
            {changes.map((change) => (
              <li key={change}>{change}</li>
            ))}
          </ul>
        </div>
      ))}
      {preview?.warnings.map((warning) => (
        <span key={warning} class="caution">
          {warning}
        </span>
      ))}
      {preview && preview.review.length > 0 && (
        <div>
          <strong>Tools that turn on</strong>
          <p class="hint">The agent reads these descriptions as the server wrote them. Check that they say what you expect.</p>
          <ul class="rows">
            {preview.review.map(({ server, tool }) => (
              <li key={`${server} ${tool.name}`}>
                <div>
                  <span class="named">
                    <span class="code">{tool.toolName}</span>
                    <span class="badge">{calledText(tool.approval)}</span>
                  </span>
                  <span class={`hint ${fontFor(tool.description) ?? ""}`}>{tool.description}</span>
                  <ToolInputs schema={tool.inputSchema} />
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div class="buttons end">
        <button type="button" onClick={onBack}>
          {back}
        </button>
        <button type="button" class={danger ? "danger" : "primary"} disabled={busy || !preview || nothing} onClick={() => void save()}>
          {action}
        </button>
      </div>
    </div>
  );
}

type Auth = "none" | "bearer" | "header" | "json";

interface Form {
  name: string;
  url: string;
  auth: Auth;
  header: string;
  token: string;
}

const EMPTY: Form = { name: "", url: "", auth: "none", header: "", token: "" };
const PLACEHOLDER = /\$\{([A-Z][A-Z0-9_]{0,63})\}/g;

const secretsOf = (entry: unknown): string[] => {
  const headers = (entry as McpServerJson | null)?.headers;
  if (typeof headers !== "object" || headers === null) return [];
  return [...new Set(Object.values(headers).flatMap((value) => [...String(value).matchAll(PLACEHOLDER)].map((match) => match[1]!)))];
};

function secretFor(name: string): string {
  const base = name.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  return `${/^[A-Z]/.test(base) ? "" : "MCP_"}${base}_TOKEN`;
}

/** The form can show one header that holds one token; anything else stays as it is in the JSON. */
function authOf(entry: McpServerJson | undefined): { auth: Auth; header: string; secret?: string } {
  const headers = Object.entries(entry?.headers ?? {});
  if (!headers.length) return { auth: "none", header: "" };
  const [header, value] = headers[0]!;
  const match = /^(Bearer )?\$\{([A-Z][A-Z0-9_]{0,63})\}$/.exec(value);
  if (headers.length > 1 || !match || (match[1] && header.toLowerCase() !== "authorization")) return { auth: "json", header: "" };
  return { auth: match[1] ? "bearer" : "header", header: match[1] ? "" : header, secret: match[2]! };
}

function entryFrom(form: Form, old: McpServerJson | undefined): McpServerJson {
  const secret = `\${${authOf(old).secret ?? secretFor(form.name.trim())}}`;
  const headers = {
    none: undefined,
    bearer: { Authorization: `Bearer ${secret}` },
    header: { [form.header.trim()]: secret },
    json: old?.headers,
  }[form.auth];
  const { headers: _, ...rest } = old ?? {};
  return { ...rest, type: "http", url: form.url.trim(), ...(headers ? { headers } : {}) };
}

/** Who gets a server's token: a private service is never the same as a public host of its name. */
function hostOf(url: string | null | undefined): string | undefined {
  if (!url || !URL.canParse(url)) return undefined;
  const { protocol, host } = new URL(url);
  return protocol === "service:" ? `service://${host}` : host;
}
const serviceUrl = (service: string) => `service://${service}/mcp`;
const format = (config: Config) => JSON.stringify(config, null, 2);

function parse(text: string): Config | string {
  try {
    const value = JSON.parse(text) as Config;
    if (typeof value?.mcpServers !== "object" || value.mcpServers === null || Array.isArray(value.mcpServers)) return 'It must hold servers by name, as in { "mcpServers": { "docs": { … } } }.';
    return value;
  } catch (error) {
    return `This is not valid JSON: ${messageOf(error)}`;
  }
}

interface ServerDialogProps {
  api: Api;
  view: McpView;
  start: "form" | "json";
  /** The server to edit; without it, the form adds one. */
  server?: string;
  onClose: () => void;
  onSaved: (view: McpView, name: string | undefined) => void;
}

/** Adds or edits servers with a form or as JSON, two ways to write the same configuration. */
export function ServerDialog({ api, view: opened, start, server, onClose, onSaved }: ServerDialogProps) {
  const [view, setView] = useState(opened);
  /** What the form's server is merged into: what is saved, until the person writes JSON. */
  const [base, setBase] = useState<Config>();
  const [tab, setTab] = useState(start);
  const [form, setForm] = useState<Form>(() => {
    const entry = server === undefined ? undefined : entryOf(opened.config, server);
    return { ...EMPTY, name: server ?? "", url: entry?.url ?? "", ...authOf(entry) };
  });
  const [text, setText] = useState(() => format(opened.config));
  /** Token values by server and name, typed next to the JSON. */
  const [values, setValues] = useState<Values>({});
  const [edit, setEdit] = useState<McpEdit>();
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState<string>();

  const name = form.name.trim();
  const into = base ?? view.config;
  const entry = entryFrom(form, entryOf(into, name));
  const secret = form.auth === "bearer" || form.auth === "header" ? secretsOf(entry)[0] : undefined;
  const written = tab === "json" ? parse(text) : undefined;
  const change = (next: Partial<Form>) => {
    setForm({ ...form, ...next });
    setFields({});
    setError(undefined);
  };
  /** When a token is already saved for the server's present host. */
  const savedAt = (of: string, token: string, url: string | undefined) => {
    const saved = view.servers.find((s) => s.name === of);
    const row = saved?.secrets.find((s) => s.name === token);
    if (!row?.savedAt) return { hint: "" };
    if (hostOf(saved!.url) !== hostOf(url)) return { hint: "The server is on another host now, so enter the token again." };
    return { hint: `Saved ${formatTime(row.savedAt)}. It cannot be shown again. Leave this empty to keep it.` };
  };

  const show = (next: "form" | "json") => {
    if (next === tab) return;
    setFields({});
    if (next === "json") {
      const untouched = !name && !form.url.trim();
      setText(format(untouched ? into : withServer(into, name, entry)));
      if (secret && form.token) setValues({ ...values, [name]: { ...values[name], [secret]: form.token } });
      setError(undefined);
      return setTab("json");
    }
    if (typeof written === "string") return setError(`${written} Correct it before you go back to the form.`);
    const added = Object.keys(written!.mcpServers).filter((key) => !entryOf(view.config, key));
    if (server === undefined && added.length > 1) return setError("The form shows one server at a time, and this adds more. Save them as JSON.");
    const shown = server ?? added[0];
    const from = shown === undefined ? undefined : entryOf(written!, shown);
    if (server !== undefined && !from) return setError(`${server} is no longer in the JSON, so the form cannot show it.`);
    const auth = authOf(from);
    setBase(written);
    setForm({ ...EMPTY, name: shown ?? "", url: String(from?.url ?? ""), auth: auth.auth, header: auth.header, token: (shown && auth.secret && values[shown]?.[auth.secret]) || "" });
    setError(undefined);
    setTab("form");
  };

  const submit = (event: Event) => {
    event.preventDefault();
    setFields({});
    setError(undefined);
    if (tab === "json") {
      if (typeof written === "string") return setError(written);
      const secrets = Object.entries(written!.mcpServers).map(([key, value]) => [
        key,
        Object.fromEntries(secretsOf(value).flatMap((token) => (values[key]?.[token] ? [[token, values[key][token]]] : []))),
      ]);
      return setEdit({ config: written!, secrets: Object.fromEntries(secrets) as Values, version: view.version });
    }
    if (server === undefined && entryOf(view.config, name)) return setFields({ [`mcpServers.${name}`]: "There is already a server with this name." });
    if (form.auth === "header" && !form.header.trim()) return setFields({ header: "Enter the header's name." });
    setEdit({ config: withServer(into, name, entry), secrets: secret && form.token ? { [name]: { [secret]: form.token } } : {}, version: view.version });
  };

  const refused = async (e: unknown) => {
    setEdit(undefined);
    if (e instanceof ApiError && e.status === 409) {
      const latest = await api.mcp().catch(() => undefined);
      if (latest) setView(latest);
      return setError(
        tab === "json" || base
          ? "Someone else changed the servers while you were editing. What you wrote is still here, and saving it replaces their change. Review it again to see how it differs from what is saved now."
          : "Someone else changed the servers while you were editing. Your changes are still here. Review them again before saving.",
      );
    }
    if (e instanceof ApiError && Object.keys(e.fields).length) return setFields(e.fields);
    setError(messageOf(e));
  };

  // Problems the form has a place for are shown there; the others are listed.
  const own = { name: `mcpServers.${name}`, url: `mcpServers.${name}.url`, token: `secrets.${name}.${secret}`, header: `mcpServers.${name}.headers.${form.header.trim()}` };
  const placed = new Set<string>(tab === "form" ? [own.name, own.url, own.header, "header", ...(secret ? [own.token] : [])] : []);
  const rest = Object.entries(fields).filter(([key]) => !placed.has(key));
  const FieldProblem = ({ of }: { of: string }) => (fields[of] ? <Problem>{fields[of]}</Problem> : null);
  const title = tab === "json" ? "Edit servers as JSON" : server === undefined ? "Add an MCP server" : `Edit ${server}`;

  if (edit) {
    return (
      <Dialog title="Review the changes" onClose={onClose}>
        <Review
          api={api}
          edit={edit}
          back="Back"
          onBack={() => setEdit(undefined)}
          onSaved={(saved) => onSaved(saved, tab === "form" ? name : undefined)}
          onRefused={(e) => void refused(e)}
        />
      </Dialog>
    );
  }
  return (
    <Dialog title={title} onClose={onClose}>
      <form noValidate onSubmit={submit}>
        <div class="buttons" role="group" aria-label="Edit with">
          {(["form", "json"] as const).map((key) => (
            <button key={key} type="button" class="chip" aria-pressed={tab === key} onClick={() => show(key)}>
              {key === "form" ? "Form" : "JSON"}
            </button>
          ))}
        </div>
        {tab === "form" ? (
          <>
            <label>
              Name
              <input value={form.name} readOnly={server !== undefined} autocomplete="off" aria-invalid={Boolean(fields[own.name])} onInput={(e) => change({ name: e.currentTarget.value })} />
              <span class="hint">{server === undefined ? "Goes in front of each tool's name, such as docs_search. Letters, digits and dashes." : "To rename a server, remove it and add it again."}</span>
              <FieldProblem of={own.name} />
            </label>
            <label>
              URL
              <input type="url" class="code" list="services" value={form.url} autocomplete="off" aria-invalid={Boolean(fields[own.url])} onInput={(e) => change({ url: e.currentTarget.value })} />
              <span class="hint">A public HTTPS address that speaks Streamable HTTP{view.services.length > 0 && <>, or a private service of this agent: {view.services.map(serviceUrl).join(", ")}</>}. The server sees what the agent sends its tools, so add only ones you trust.</span>
              <datalist id="services">
                {view.services.map((service) => (
                  <option key={service} value={serviceUrl(service)} />
                ))}
              </datalist>
              <FieldProblem of={own.url} />
            </label>
            <label>
              Authentication
              <select value={form.auth} onChange={(e) => change({ auth: e.currentTarget.value as Auth })}>
                <option value="none">None</option>
                <option value="bearer">Bearer token</option>
                <option value="header">Custom header</option>
                {form.auth === "json" && <option value="json">As written in the JSON</option>}
              </select>
            </label>
            {form.auth === "header" && (
              <label>
                Header name
                <input class="code" value={form.header} autocomplete="off" onInput={(e) => change({ header: e.currentTarget.value })} />
                <span class="hint">Such as X-Api-Key.</span>
                <FieldProblem of="header" />
                <FieldProblem of={own.header} />
              </label>
            )}
            {secret && (
              <label>
                {form.auth === "bearer" ? "Token" : "Value"}
                <input type="password" autocomplete="off" value={form.token} aria-invalid={Boolean(fields[own.token])} onInput={(e) => change({ token: e.currentTarget.value })} />
                <span class="hint">
                  {savedAt(name, secret, form.url).hint || `Stored encrypted. Nobody can read it back, and it is sent only to ${hostOf(form.url) ?? "this server"}.`}
                </span>
                <FieldProblem of={own.token} />
              </label>
            )}
          </>
        ) : (
          <>
            <label>
              Configuration
              <textarea
                class="code"
                rows={14}
                spellcheck={false}
                value={text}
                aria-invalid={Boolean(error)}
                onInput={(e) => {
                  setText(e.currentTarget.value);
                  setError(undefined);
                  setFields({});
                }}
              />
              <span class="hint">
                An mcpServers block with every server added here. Each tool in tools is "auto" or "confirm", and tools you leave out stay off. Servers that start a local command are not supported.
              </span>
            </label>
            {typeof written === "object" &&
              Object.entries(written.mcpServers).flatMap(([key, value]) =>
                secretsOf(value).map((token) => (
                  <label key={`${key} ${token}`}>
                    <span>
                      Value for <span class="code">{token}</span> of {key}
                    </span>
                    <input
                      type="password"
                      autocomplete="off"
                      value={values[key]?.[token] ?? ""}
                      onInput={(e) => setValues({ ...values, [key]: { ...values[key], [token]: e.currentTarget.value } })}
                    />
                    <span class="hint">{savedAt(key, token, value.url).hint || "Stored encrypted and sent only to this server. Nobody can read it back."}</span>
                  </label>
                )),
              )}
          </>
        )}
        {rest.map(([key, message]) => (
          <Problem key={key}>
            <span class="code">{key}</span>: {message}
          </Problem>
        ))}
        {error && <Problem>{error}</Problem>}
        <div class="buttons end">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button class="primary">{tab === "form" && server === undefined ? "Connect and review" : "Review changes"}</button>
        </div>
      </form>
    </Dialog>
  );
}
