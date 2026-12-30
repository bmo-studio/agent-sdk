import type { ModelChoice } from "../models/types.js";
import type { SqlStore } from "../ports.js";
import { MIGRATIONS } from "./migrations.js";

export { MIGRATIONS, migrationFiles } from "./migrations.js";

export type AuditKind =
  | "message"
  | "refusal"
  | "tool_call"
  | "confirmation"
  | "reply"
  | "schedule"
  | "schedule_change"
  | "prompt_change"
  | "trigger_change"
  | "tool_change"
  | "mcp_change"
  | "model_change"
  | "provider_key_change"
  | "eval_run"
  | "memory_change"
  | "error";

export interface AuditRow {
  id: number;
  at: number;
  kind: AuditKind;
  actorId: string | null;
  channelId: string | null;
  data: Record<string, unknown>;
}

export type ConfirmationStatus = "pending" | "confirmed" | "cancelled" | "expired" | "done" | "failed";

export interface Confirmation {
  id: string;
  askerId: string;
  askerName: string;
  channelId: string;
  /** The listed channel `channelId` is or sits under; null for confirmations from before it was kept. */
  homeChannelId: string | null;
  messageId: string | null;
  tool: string;
  input: unknown;
  preview: string;
  scheduled: boolean;
  status: ConfirmationStatus;
  createdAt: number;
  expiresAt: number;
}

export type ScheduleSource = "chat" | "api" | "code";

export interface Schedule {
  id: string;
  /** A label for people; chat schedules created before names existed have "". */
  name: string;
  source: ScheduleSource;
  creatorId: string;
  creatorName: string;
  /** Where runs post: a channel, or the thread a chat schedule was made in. */
  channelId: string;
  /** The listed channel that `channelId` is or sits under; every run re-checks it against `access`. */
  homeChannelId: string;
  /** What a run does: a code schedule's saved prompt if there is one. */
  prompt: string;
  /** The prompt in code that a saved one replaces; null when none is saved. */
  codePrompt: string | null;
  tools: string[];
  /** Minutes between runs of an interval schedule; 0 when `cron` sets the times. */
  everyMinutes: number;
  cron: string | null;
  timezone: string | null;
  /** Post nothing when the run finds nothing to report. */
  quiet: boolean;
  enabled: boolean;
  nextRunAt: number;
  /** When the schedule ends; 0 for never. */
  expiresAt: number;
  createdAt: number;
  createdBy: string | null;
  updatedAt: number;
  lastRunAt: number | null;
  lastStatus: ScheduleRunStatus | null;
}

/** What `createSchedule` needs: the options default to an enabled, unnamed chat interval schedule. */
export type NewSchedule = Pick<Schedule, "id" | "creatorId" | "creatorName" | "channelId" | "prompt" | "tools" | "everyMinutes" | "nextRunAt" | "expiresAt" | "createdAt"> &
  Partial<Pick<Schedule, "name" | "source" | "homeChannelId" | "cron" | "timezone" | "quiet" | "enabled" | "createdBy">>;

/** The fields an update may change. */
export type ScheduleChanges = Partial<Pick<Schedule, "name" | "channelId" | "homeChannelId" | "prompt" | "tools" | "everyMinutes" | "cron" | "timezone" | "quiet" | "enabled" | "nextRunAt">>;

export type ScheduleRunStatus = "running" | "posted" | "quiet" | "refused" | "failed";
/** What started a schedule's run: its timetable or "Run now". Not to be confused with the agent's `triggers`. */
export type ScheduleTrigger = "cron" | "manual";

export interface ScheduleRun {
  id: string;
  scheduleId: string;
  runAt: number;
  trigger: ScheduleTrigger;
  status: ScheduleRunStatus;
  startedAt: number;
  finishedAt: number | null;
  /** The refusal reason, the error, or the start of the posted reply. */
  detail: string | null;
}

export type TriggerRunStatus = "running" | "answered" | "refused" | "failed";

/** One message a trigger ran on. */
export interface TriggerRun {
  id: string;
  triggerKey: string;
  status: TriggerRunStatus;
  startedAt: number;
  finishedAt: number | null;
  /** The tools it used, the refusal reason or the error. */
  detail: string | null;
}

export interface ExcerptLine {
  author: string;
  fromBot: boolean;
  text: string;
}

/** One note of the agent's memory. */
export interface Note {
  id: string;
  text: string;
  /** Who first wrote it: the agent in a message run, or a person in the admin. */
  source: "agent" | "admin";
  version: number;
  savedAt: number;
  /** When a person last edited it. */
  editedAt: number | null;
  link: string | null;
  /** The end of the conversation it came from: for people only, never for the model. */
  excerpt: ExcerptLine[];
}

export interface PromptVersion {
  /** Counts up from 1 for each agent. */
  version: number;
  /** `null` goes back to the default from code. */
  text: string | null;
  createdAt: number;
  createdBy: string;
}

/** What people saved for a tool in place of its code; `null` follows the code. */
export interface ToolSettings {
  enabled: boolean | null;
  approval: "confirm" | null;
  description: string | null;
}

export interface ToolSettingsVersion extends ToolSettings {
  tool: string;
  /** Counts up from 1 for each tool. */
  version: number;
  createdAt: number;
  createdBy: string;
}

/** The MCP servers added through the admin API, as JSON. It holds the names of tokens, never their values. */
export interface McpConfigVersion {
  version: number;
  config: string;
  createdAt: number;
  createdBy: string;
}

/** An encrypted token, and the only host it may be sent to. */
export interface McpSecret {
  server: string;
  name: string;
  host: string;
  sealed: string;
  createdAt: number;
  createdBy: string;
}

/** An API key that people entered in the admin UI, encrypted. */
export interface ProviderKey {
  provider: string;
  sealed: string;
  createdAt: number;
  createdBy: string;
}

export interface ModelVersion {
  /** Counts up from 1 for each agent. */
  version: number;
  /** `null` goes back to the deployment's model. */
  choice: ModelChoice | null;
  createdAt: number;
  createdBy: string;
}

export type EvalTryStatus = "queued" | "running" | "pass" | "fail" | "error" | "interrupted";
export type EvalRunStatus = "running" | "passed" | "failed" | "error";

export interface EvalCheckResult {
  name: string;
  mustPass: boolean;
  /** `null` when there was no answer to check. */
  passed: boolean | null;
  reason: string | null;
}

export interface EvalToolCall {
  tool: string;
  input: unknown;
  /** What the tool failed with. */
  error: string | null;
  /** It was only previewed: nobody clicks Confirm in an eval, so it did not run. */
  waitsForConfirm: boolean;
}

/** One try of one case. */
export interface EvalResultRow {
  /** Its place in the run, from 0. */
  position: number;
  caseName: string;
  /** Counts up from 1 for each case. */
  tryNumber: number;
  status: EvalTryStatus;
  checks: EvalCheckResult[];
  answer: string | null;
  toolCalls: EvalToolCall[];
  startedAt: number | null;
  durationMs: number | null;
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  error: string | null;
}

export interface EvalRunRow {
  id: string;
  status: EvalRunStatus;
  startedBy: string;
  provider: string | null;
  model: string;
  effort: string | null;
  /** It was the model staff got when the run started. */
  live: boolean;
  /** The prompt's version in its history, 0 for the default from code. */
  promptVersion: number;
  /** Cases whose every try passed, of `total` cases. */
  passed: number;
  total: number;
  mustPassFailed: boolean;
  startedAt: number;
  finishedAt: number | null;
  inputTokens: number;
  outputTokens: number;
  error: string | null;
}

/** How many of a run's tries have each status. */
export type EvalTryCounts = Record<EvalTryStatus, number>;

/** One case's tries in a run, by status. */
export interface EvalCaseTries {
  name: string;
  tries: EvalTryCounts;
}

/** A job that is held by a consumer, or waits for one. */
export interface JobHold {
  key: string;
  /** The job as it was queued. */
  body: unknown;
  sessionKey: string | null;
  status: "claimed" | "waiting";
}

/** What a run needs to go on after a restart. */
export interface RunRow {
  id: string;
  jobKey: string;
  /** Null until the run is ready for its first model call. */
  input: unknown;
  /** Set once the model has answered. */
  result: unknown;
  /** How many parts of the answer were posted. */
  posted: number;
}

export interface RunEvent {
  seq: number;
  kind: string;
  data: unknown;
}

const applied = new WeakSet<SqlStore>();

/** Adding a column cannot be made conditional in SQLite, so a repeat of one is told apart by its error. */
const ADD_COLUMN = /^\s*ALTER\s+TABLE\s+\S+\s+ADD\s/i;

async function apply(sql: SqlStore, statement: string): Promise<void> {
  try {
    await sql.run(statement);
  } catch (error) {
    if (ADD_COLUMN.test(statement) && /duplicate column name/i.test(String(error instanceof Error ? error.message : error))) return;
    throw error;
  }
}

/**
 * Applies the schema once per store object. Nothing locks it, so concurrent isolates may run the same statement, and one
 * that stops halfway starts again from the top: every statement is repeatable, either by `IF NOT EXISTS` or as an
 * `ADD COLUMN`, whose repeat is ignored.
 */
export async function migrate(sql: SqlStore, migrations: typeof MIGRATIONS = MIGRATIONS): Promise<void> {
  if (applied.has(sql)) return;
  await sql.run("CREATE TABLE IF NOT EXISTS agent_migrations (id INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)");
  const done = new Set((await sql.all<{ id: number }>("SELECT id FROM agent_migrations")).map((row) => Number(row.id)));
  for (const migration of migrations) {
    if (done.has(migration.id)) continue;
    for (const statement of migration.statements) await apply(sql, statement);
    await sql.run("INSERT OR IGNORE INTO agent_migrations (id, applied_at) VALUES (?, ?)", [migration.id, Date.now()]);
  }
  applied.add(sql);
}

type Row = Record<string, unknown>;
const str = (value: unknown): string => String(value);
const num = (value: unknown): number => Number(value);

function toHold(row: Row): JobHold {
  return {
    key: str(row.key),
    body: JSON.parse(str(row.body)),
    sessionKey: row.session_key == null ? null : str(row.session_key),
    status: str(row.status) as JobHold["status"],
  };
}

function toAgentRun(row: Row): RunRow {
  return {
    id: str(row.id),
    jobKey: str(row.job_key),
    input: row.input == null ? null : JSON.parse(str(row.input)),
    result: row.result == null ? null : JSON.parse(str(row.result)),
    posted: num(row.posted),
  };
}

/** Another job of the same conversation that came first and has not ended. */
/** Takes one parameter: holds made before that time no longer count, so a job nobody ended cannot block its conversation for good. */
const EARLIER_IN_SESSION = `EXISTS (SELECT 1 FROM agent_job_holds o WHERE o.agent = h.agent AND o.session_key = h.session_key AND o.key <> h.key
  AND o.created_at >= ? AND (o.created_at < h.created_at OR (o.created_at = h.created_at AND o.key < h.key)))`;

function toConfirmation(row: Row): Confirmation {
  return {
    id: str(row.id),
    askerId: str(row.asker_id),
    askerName: str(row.asker_name),
    channelId: str(row.channel_id),
    homeChannelId: row.home_channel_id == null ? null : str(row.home_channel_id),
    messageId: row.message_id == null ? null : str(row.message_id),
    tool: str(row.tool),
    input: JSON.parse(str(row.input)),
    preview: str(row.preview),
    scheduled: num(row.scheduled) === 1,
    status: str(row.status) as ConfirmationStatus,
    createdAt: num(row.created_at),
    expiresAt: num(row.expires_at),
  };
}

function toSchedule(row: Row): Schedule {
  const channelId = str(row.channel_id);
  return {
    id: str(row.id),
    name: row.name == null ? "" : str(row.name),
    source: (row.source == null ? "chat" : str(row.source)) as ScheduleSource,
    creatorId: str(row.creator_id),
    creatorName: str(row.creator_name),
    channelId,
    homeChannelId: row.home_channel_id == null ? channelId : str(row.home_channel_id),
    prompt: str(row.saved_prompt ?? row.prompt),
    codePrompt: row.saved_prompt == null ? null : str(row.prompt),
    tools: JSON.parse(str(row.tools)) as string[],
    everyMinutes: num(row.every_minutes),
    cron: row.cron == null ? null : str(row.cron),
    timezone: row.timezone == null ? null : str(row.timezone),
    quiet: num(row.quiet ?? 0) === 1,
    enabled: row.enabled == null ? true : num(row.enabled) === 1,
    nextRunAt: num(row.next_run_at),
    expiresAt: num(row.expires_at),
    createdAt: num(row.created_at),
    createdBy: row.created_by == null ? null : str(row.created_by),
    updatedAt: row.updated_at == null ? num(row.created_at) : num(row.updated_at),
    lastRunAt: row.last_run_at == null ? null : num(row.last_run_at),
    lastStatus: row.last_status == null ? null : (str(row.last_status) as ScheduleRunStatus),
  };
}

function toRun(row: Row): ScheduleRun {
  return {
    id: str(row.id),
    scheduleId: str(row.schedule_id),
    runAt: num(row.run_at),
    trigger: str(row.trigger) as ScheduleTrigger,
    status: str(row.status) as ScheduleRunStatus,
    startedAt: num(row.started_at),
    finishedAt: row.finished_at == null ? null : num(row.finished_at),
    detail: row.detail == null ? null : str(row.detail),
  };
}

function toToolSettings(row: Row): ToolSettingsVersion {
  return {
    tool: str(row.tool),
    version: num(row.version),
    enabled: row.enabled == null ? null : num(row.enabled) === 1,
    approval: row.approval === "confirm" ? "confirm" : null,
    description: row.description == null ? null : str(row.description),
    createdAt: num(row.created_at),
    createdBy: str(row.created_by),
  };
}

function toEvalRun(row: Row): EvalRunRow {
  return {
    id: str(row.id),
    status: str(row.status) as EvalRunStatus,
    startedBy: str(row.started_by),
    provider: row.provider == null ? null : str(row.provider),
    model: str(row.model),
    effort: row.effort == null ? null : str(row.effort),
    live: num(row.live) === 1,
    promptVersion: num(row.prompt_version),
    passed: num(row.passed),
    total: num(row.total),
    mustPassFailed: num(row.must_pass_failed) === 1,
    startedAt: num(row.started_at),
    finishedAt: row.finished_at == null ? null : num(row.finished_at),
    inputTokens: num(row.input_tokens),
    outputTokens: num(row.output_tokens),
    error: row.error == null ? null : str(row.error),
  };
}

function toEvalResult(row: Row): EvalResultRow {
  return {
    position: num(row.position),
    caseName: str(row.case_name),
    tryNumber: num(row.try_number),
    status: str(row.status) as EvalTryStatus,
    checks: JSON.parse(str(row.checks)) as EvalCheckResult[],
    answer: row.answer == null ? null : str(row.answer),
    toolCalls: JSON.parse(str(row.tool_calls)) as EvalToolCall[],
    startedAt: row.started_at == null ? null : num(row.started_at),
    durationMs: row.duration_ms == null ? null : num(row.duration_ms),
    modelCalls: num(row.model_calls),
    inputTokens: num(row.input_tokens),
    outputTokens: num(row.output_tokens),
    error: row.error == null ? null : str(row.error),
  };
}

const EVAL_RUN_COLUMNS =
  "id, status, started_by, provider, model, effort, passed, total, must_pass_failed, started_at, finished_at, input_tokens, output_tokens, error, \
json_extract(snapshot, '$.model.live') AS live, json_extract(snapshot, '$.prompt.version') AS prompt_version";

function toNote(row: Row): Note {
  return {
    id: str(row.id),
    text: str(row.text),
    source: str(row.source) as Note["source"],
    version: num(row.version),
    savedAt: num(row.saved_at),
    editedAt: row.edited_at == null ? null : num(row.edited_at),
    link: row.link == null ? null : str(row.link),
    excerpt: JSON.parse(str(row.excerpt)) as ExcerptLine[],
  };
}

/** Characters in all of an agent's notes. Checked within each write, so that runs at the same time cannot pass the limit together. */
const NOTES_SIZE = "(SELECT COALESCE(SUM(LENGTH(text)), 0) FROM agent_notes WHERE agent = ?)";

const CONFIRMATION_SELECT = `SELECT c.*, h.home_channel_id
  FROM agent_confirmations c LEFT JOIN agent_confirmation_homes h ON h.agent = c.agent AND h.id = c.id`;

const SCHEDULE_SELECT = `SELECT s.*, o.name, o.source, o.home_channel_id, o.cron, o.timezone, o.quiet, o.enabled, o.created_by, o.updated_at, o.last_run_at, o.last_status, p.text AS saved_prompt
  FROM agent_schedules s LEFT JOIN agent_schedule_options o ON o.agent = s.agent AND o.id = s.id
  LEFT JOIN agent_schedule_prompts p ON p.agent = s.agent AND p.id = s.id`;

/** The agent's state: rate limits, pending confirmations, schedules, jobs and audit. */
export class AgentStore {
  constructor(
    readonly sql: SqlStore,
    readonly agent: string,
  ) {}

  migrate(): Promise<void> {
    return migrate(this.sql);
  }

  async audit(at: number, kind: AuditKind, actorId: string | null, channelId: string | null, data: Record<string, unknown>): Promise<void> {
    await this.sql.run("INSERT INTO agent_audit (agent, at, kind, actor_id, channel_id, data) VALUES (?, ?, ?, ?, ?, ?)", [
      this.agent,
      at,
      kind,
      actorId,
      channelId,
      JSON.stringify(data),
    ]);
  }

  /** The questions and answers in a channel since then, newest first. */
  async exchange(channelId: string, since: number, limit: number): Promise<{ kind: "message" | "reply"; data: Record<string, unknown> }[]> {
    const rows = await this.sql.all(
      "SELECT kind, data FROM agent_audit WHERE agent = ? AND channel_id = ? AND kind IN ('message', 'reply') AND at >= ? ORDER BY id DESC LIMIT ?",
      [this.agent, channelId, since, limit],
    );
    return rows.map((row) => ({ kind: str(row.kind) as "message" | "reply", data: JSON.parse(str(row.data)) as Record<string, unknown> }));
  }

  /** Saved versions of the system prompt, or of a trigger's prompt, newest first. */
  async prompts(limit: number, triggerKey?: string): Promise<PromptVersion[]> {
    const rows = await (triggerKey === undefined
      ? this.sql.all("SELECT version, text, created_at, created_by FROM agent_prompts WHERE agent = ? ORDER BY version DESC LIMIT ?", [this.agent, limit])
      : this.sql.all("SELECT version, text, created_at, created_by FROM agent_trigger_prompts WHERE agent = ? AND trigger_key = ? ORDER BY version DESC LIMIT ?", [this.agent, triggerKey, limit]));
    return rows.map((row) => ({
      version: num(row.version),
      text: row.text == null ? null : str(row.text),
      createdAt: num(row.created_at),
      createdBy: str(row.created_by),
    }));
  }

  async latestPrompt(triggerKey?: string): Promise<PromptVersion | undefined> {
    return (await this.prompts(1, triggerKey))[0];
  }

  /** Saves the version after `base`, or returns false when `base` is no longer the latest. */
  async savePrompt(prompt: Omit<PromptVersion, "version">, base: number, triggerKey?: string): Promise<boolean> {
    const values = [base + 1, prompt.text, prompt.createdAt, prompt.createdBy];
    const { changes } = await (triggerKey === undefined
      ? this.sql.run(
          `INSERT OR IGNORE INTO agent_prompts (agent, version, text, created_at, created_by)
       SELECT ?, ?, ?, ?, ? WHERE (SELECT COALESCE(MAX(version), 0) FROM agent_prompts WHERE agent = ?) = ?`,
          [this.agent, ...values, this.agent, base],
        )
      : this.sql.run(
          `INSERT OR IGNORE INTO agent_trigger_prompts (agent, trigger_key, version, text, created_at, created_by)
       SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT COALESCE(MAX(version), 0) FROM agent_trigger_prompts WHERE agent = ? AND trigger_key = ?) = ?`,
          [this.agent, triggerKey, ...values, this.agent, triggerKey, base],
        ));
    return changes > 0;
  }

  /** On unless someone paused it. */
  async triggerEnabled(key: string): Promise<boolean> {
    const [row] = await this.sql.all("SELECT enabled FROM agent_trigger_states WHERE agent = ? AND trigger_key = ?", [this.agent, key]);
    return row ? num(row.enabled) === 1 : true;
  }

  async setTriggerEnabled(key: string, enabled: boolean, by: string, at: number): Promise<void> {
    await this.sql.run("INSERT OR REPLACE INTO agent_trigger_states (agent, trigger_key, enabled, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)", [
      this.agent,
      key,
      enabled ? 1 : 0,
      at,
      by,
    ]);
  }

  async startTriggerRun(run: Pick<TriggerRun, "id" | "triggerKey" | "startedAt">): Promise<void> {
    await this.sql.run("INSERT OR IGNORE INTO agent_trigger_runs (agent, id, trigger_key, status, started_at) VALUES (?, ?, ?, 'running', ?)", [
      this.agent,
      run.id,
      run.triggerKey,
      run.startedAt,
    ]);
  }

  async finishTriggerRun(id: string, status: TriggerRunStatus, detail: string, at: number): Promise<void> {
    await this.sql.run("UPDATE agent_trigger_runs SET status = ?, finished_at = ?, detail = ? WHERE agent = ? AND id = ?", [status, at, detail.slice(0, 300), this.agent, id]);
  }

  async triggerRuns(key: string, limit: number): Promise<TriggerRun[]> {
    const rows = await this.sql.all("SELECT * FROM agent_trigger_runs WHERE agent = ? AND trigger_key = ? ORDER BY started_at DESC, rowid DESC LIMIT ?", [
      this.agent,
      key,
      limit,
    ]);
    return rows.map((row) => ({
      id: str(row.id),
      triggerKey: str(row.trigger_key),
      status: str(row.status) as TriggerRunStatus,
      startedAt: num(row.started_at),
      finishedAt: row.finished_at == null ? null : num(row.finished_at),
      detail: row.detail == null ? null : str(row.detail),
    }));
  }

  async toolSettings(tool: string, limit: number): Promise<ToolSettingsVersion[]> {
    const rows = await this.sql.all("SELECT * FROM agent_tool_settings WHERE agent = ? AND tool = ? ORDER BY version DESC LIMIT ?", [this.agent, tool, limit]);
    return rows.map(toToolSettings);
  }

  /** The latest version of every tool that has one. */
  async latestToolSettings(): Promise<ToolSettingsVersion[]> {
    const rows = await this.sql.all(
      `SELECT t.* FROM agent_tool_settings t
       WHERE t.agent = ? AND t.version = (SELECT MAX(version) FROM agent_tool_settings WHERE agent = t.agent AND tool = t.tool) ORDER BY t.tool`,
      [this.agent],
    );
    return rows.map(toToolSettings);
  }

  /** Saves the version after `base`, or returns false when `base` is no longer the latest. */
  async saveToolSettings(tool: string, settings: Omit<ToolSettingsVersion, "tool" | "version">, base: number): Promise<boolean> {
    const { changes } = await this.sql.run(
      `INSERT OR IGNORE INTO agent_tool_settings (agent, tool, version, enabled, approval, description, created_at, created_by)
       SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COALESCE(MAX(version), 0) FROM agent_tool_settings WHERE agent = ? AND tool = ?) = ?`,
      [
        this.agent,
        tool,
        base + 1,
        settings.enabled === null ? null : settings.enabled ? 1 : 0,
        settings.approval,
        settings.description,
        settings.createdAt,
        settings.createdBy,
        this.agent,
        tool,
        base,
      ],
    );
    return changes > 0;
  }

  async latestMcpConfig(): Promise<McpConfigVersion | undefined> {
    const [row] = await this.sql.all("SELECT version, config, created_at, created_by FROM agent_mcp_configs WHERE agent = ? ORDER BY version DESC LIMIT 1", [this.agent]);
    return row && { version: num(row.version), config: str(row.config), createdAt: num(row.created_at), createdBy: str(row.created_by) };
  }

  /** Saves the version after `base`, or returns false when `base` is no longer the latest. */
  async saveMcpConfig(saved: Omit<McpConfigVersion, "version">, base: number): Promise<boolean> {
    const { changes } = await this.sql.run(
      `INSERT OR IGNORE INTO agent_mcp_configs (agent, version, config, created_at, created_by)
       SELECT ?, ?, ?, ?, ? WHERE (SELECT COALESCE(MAX(version), 0) FROM agent_mcp_configs WHERE agent = ?) = ?`,
      [this.agent, base + 1, saved.config, saved.createdAt, saved.createdBy, this.agent, base],
    );
    return changes > 0;
  }

  async mcpSecrets(): Promise<McpSecret[]> {
    const rows = await this.sql.all("SELECT * FROM agent_mcp_secrets WHERE agent = ?", [this.agent]);
    return rows.map((row) => ({
      server: str(row.server),
      name: str(row.name),
      host: str(row.host),
      sealed: str(row.sealed),
      createdAt: num(row.created_at),
      createdBy: str(row.created_by),
    }));
  }

  async saveMcpSecret(secret: McpSecret): Promise<void> {
    await this.sql.run("INSERT OR REPLACE INTO agent_mcp_secrets (agent, server, name, host, sealed, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)", [
      this.agent,
      secret.server,
      secret.name,
      secret.host,
      secret.sealed,
      secret.createdAt,
      secret.createdBy,
    ]);
  }

  async deleteMcpSecret(server: string, name: string): Promise<void> {
    await this.sql.run("DELETE FROM agent_mcp_secrets WHERE agent = ? AND server = ? AND name = ?", [this.agent, server, name]);
  }

  async providerKeys(): Promise<ProviderKey[]> {
    const rows = await this.sql.all("SELECT provider, sealed, created_at, created_by FROM agent_provider_keys WHERE agent = ?", [this.agent]);
    return rows.map((row) => ({ provider: str(row.provider), sealed: str(row.sealed), createdAt: num(row.created_at), createdBy: str(row.created_by) }));
  }

  async saveProviderKey({ provider, sealed, createdAt, createdBy }: ProviderKey): Promise<void> {
    await this.sql.run("INSERT OR REPLACE INTO agent_provider_keys (agent, provider, sealed, created_at, created_by) VALUES (?, ?, ?, ?, ?)", [
      this.agent,
      provider,
      sealed,
      createdAt,
      createdBy,
    ]);
  }

  async deleteProviderKey(provider: string): Promise<void> {
    await this.sql.run("DELETE FROM agent_provider_keys WHERE agent = ? AND provider = ?", [this.agent, provider]);
  }

  async models(limit: number): Promise<ModelVersion[]> {
    const rows = await this.sql.all("SELECT version, provider, model, effort, created_at, created_by FROM agent_models WHERE agent = ? ORDER BY version DESC LIMIT ?", [
      this.agent,
      limit,
    ]);
    return rows.map((row) => ({
      version: num(row.version),
      choice: row.provider == null ? null : { provider: str(row.provider), model: str(row.model), effort: row.effort == null ? null : str(row.effort) },
      createdAt: num(row.created_at),
      createdBy: str(row.created_by),
    }));
  }

  async latestModel(): Promise<ModelVersion | undefined> {
    return (await this.models(1))[0];
  }

  /** Saves the version after `base`, or returns false when `base` is no longer the latest. */
  async saveModel({ choice, createdAt, createdBy }: Omit<ModelVersion, "version">, base: number): Promise<boolean> {
    const { changes } = await this.sql.run(
      `INSERT OR IGNORE INTO agent_models (agent, version, provider, model, effort, created_at, created_by)
       SELECT ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COALESCE(MAX(version), 0) FROM agent_models WHERE agent = ?) = ?`,
      [this.agent, base + 1, choice?.provider ?? null, choice?.model ?? null, choice?.effort ?? null, createdAt, createdBy, this.agent, base],
    );
    return changes > 0;
  }

  /** The agent's memory, oldest note first. */
  async notes(): Promise<Note[]> {
    return (await this.sql.all("SELECT * FROM agent_notes WHERE agent = ? ORDER BY saved_at, rowid", [this.agent])).map(toNote);
  }

  async note(id: string): Promise<Note | undefined> {
    const [row] = await this.sql.all("SELECT * FROM agent_notes WHERE agent = ? AND id = ?", [this.agent, id]);
    return row ? toNote(row) : undefined;
  }

  /** Adds a note, or returns false when the memory would grow past `max` characters. */
  async addNote(note: Omit<Note, "version" | "editedAt">, max: number): Promise<boolean> {
    const { changes } = await this.sql.run(
      `INSERT INTO agent_notes (agent, id, text, source, version, saved_at, link, excerpt)
       SELECT ?, ?, ?, ?, 1, ?, ?, ? WHERE ${NOTES_SIZE} + LENGTH(?) <= ?`,
      [this.agent, note.id, note.text, note.source, note.savedAt, note.link, JSON.stringify(note.excerpt), this.agent, note.text, max],
    );
    return changes > 0;
  }

  /** The agent replaces its own note, with where the new one came from; false if it changed since, is a person's, or `max` would be passed. */
  async replaceNote(id: string, version: number, note: Pick<Note, "text" | "savedAt" | "link" | "excerpt">, max: number): Promise<boolean> {
    const { changes } = await this.sql.run(
      `UPDATE agent_notes SET text = ?, version = version + 1, saved_at = ?, link = ?, excerpt = ?
       WHERE agent = ? AND id = ? AND version = ? AND source = 'agent' AND edited_at IS NULL AND ${NOTES_SIZE} - LENGTH(text) + LENGTH(?) <= ?`,
      [note.text, note.savedAt, note.link, JSON.stringify(note.excerpt), this.agent, id, version, this.agent, note.text, max],
    );
    return changes > 0;
  }

  /** A person edits a note; false if it changed since, or `max` would be passed. */
  async editNote(id: string, version: number, text: string, at: number, max: number): Promise<boolean> {
    const { changes } = await this.sql.run(
      `UPDATE agent_notes SET text = ?, version = version + 1, edited_at = ?
       WHERE agent = ? AND id = ? AND version = ? AND ${NOTES_SIZE} - LENGTH(text) + LENGTH(?) <= ?`,
      [text, at, this.agent, id, version, this.agent, text, max],
    );
    return changes > 0;
  }

  async deleteNote(id: string): Promise<boolean> {
    return (await this.sql.run("DELETE FROM agent_notes WHERE agent = ? AND id = ?", [this.agent, id])).changes > 0;
  }

  async auditRows(limit = 1000): Promise<AuditRow[]> {
    const rows = await this.sql.all("SELECT id, at, kind, actor_id, channel_id, data FROM agent_audit WHERE agent = ? ORDER BY id LIMIT ?", [
      this.agent,
      limit,
    ]);
    return rows.map((row) => ({
      id: num(row.id),
      at: num(row.at),
      kind: str(row.kind) as AuditKind,
      actorId: row.actor_id == null ? null : str(row.actor_id),
      channelId: row.channel_id == null ? null : str(row.channel_id),
      data: JSON.parse(str(row.data)) as Record<string, unknown>,
    }));
  }

  /** Eval runs and results are not purged: they are kept to compare models and prompts over time. */
  async purge(before: number): Promise<number> {
    const audit = await this.sql.run("DELETE FROM agent_audit WHERE agent = ? AND at < ?", [this.agent, before]);
    await this.sql.run("DELETE FROM agent_jobs WHERE agent = ? AND created_at < ?", [this.agent, before]);
    await this.sql.run("DELETE FROM agent_questions WHERE agent = ? AND at < ?", [this.agent, before]);
    await this.sql.run("DELETE FROM agent_confirmations WHERE agent = ? AND created_at < ? AND status <> 'pending'", [this.agent, before]);
    await this.sql.run("DELETE FROM agent_schedule_runs WHERE agent = ? AND started_at < ?", [this.agent, before]);
    await this.sql.run("DELETE FROM agent_trigger_runs WHERE agent = ? AND started_at < ?", [this.agent, before]);
    await this.sql.run("DELETE FROM agent_job_holds WHERE agent = ? AND created_at < ?", [this.agent, before]);
    await this.sql.run("DELETE FROM agent_run_events WHERE agent = ? AND run_id IN (SELECT id FROM agent_runs WHERE agent = ? AND started_at < ?)", [this.agent, this.agent, before]);
    await this.sql.run("DELETE FROM agent_runs WHERE agent = ? AND started_at < ?", [this.agent, before]);
    await this.sql.run("DELETE FROM agent_confirmation_homes WHERE agent = ? AND id NOT IN (SELECT id FROM agent_confirmations WHERE agent = ?)", [
      this.agent,
      this.agent,
    ]);
    return audit.changes;
  }

  async questionsSince(subject: string, since: number): Promise<number> {
    const [row] = await this.sql.all<{ n: number }>("SELECT COUNT(*) AS n FROM agent_questions WHERE agent = ? AND subject = ? AND at > ?", [
      this.agent,
      subject,
      since,
    ]);
    return num(row?.n ?? 0);
  }

  async recordQuestion(subject: string, at: number): Promise<void> {
    await this.sql.run("INSERT INTO agent_questions (agent, subject, at) VALUES (?, ?, ?)", [this.agent, subject, at]);
  }

  /** True the first time a key is claimed: deduplicates redelivered jobs. */
  async claimJob(key: string, at: number): Promise<boolean> {
    const result = await this.sql.run("INSERT OR IGNORE INTO agent_jobs (agent, key, status, created_at) VALUES (?, ?, 'claimed', ?)", [
      this.agent,
      key,
      at,
    ]);
    return result.changes > 0;
  }

  async finishJob(key: string, status: "done" | "failed"): Promise<void> {
    await this.sql.run("UPDATE agent_jobs SET status = ? WHERE agent = ? AND key = ?", [status, this.agent, key]);
  }

  /** Keeps a job so that it can be picked up again if its consumer dies. False when it is kept already. */
  async holdJob(key: string, body: unknown, sessionKey: string | null, at: number): Promise<boolean> {
    const result = await this.sql.run("INSERT OR IGNORE INTO agent_job_holds (agent, key, body, session_key, status, created_at) VALUES (?, ?, ?, ?, 'claimed', ?)", [
      this.agent,
      key,
      JSON.stringify(body),
      sessionKey,
      at,
    ]);
    return result.changes > 0;
  }

  /** Takes a kept job that waits, or, when the queue delivered it again (`redelivered`), one whose consumer died. False when it is not free. */
  async retakeJob(key: string, redelivered: boolean): Promise<boolean> {
    const result = await this.sql.run(`UPDATE agent_job_holds SET status = 'claimed' WHERE agent = ? AND key = ?${redelivered ? "" : " AND status = 'waiting'"}`, [
      this.agent,
      key,
    ]);
    return result.changes > 0;
  }

  /** Whether an earlier job of the same conversation, kept since then, has not ended. */
  async sessionBusy(key: string, since: number): Promise<boolean> {
    const rows = await this.sql.all(`SELECT 1 FROM agent_job_holds h WHERE h.agent = ? AND h.key = ? AND h.session_key IS NOT NULL AND ${EARLIER_IN_SESSION}`, [
      this.agent,
      key,
      since,
    ]);
    return rows.length > 0;
  }

  /** Puts a kept job aside until the one before it in its conversation ends. */
  async parkJob(key: string): Promise<void> {
    await this.sql.run("UPDATE agent_job_holds SET status = 'waiting' WHERE agent = ? AND key = ?", [this.agent, key]);
  }

  /** Lets go of a job that ended. */
  async releaseJob(key: string): Promise<void> {
    await this.sql.run("DELETE FROM agent_job_holds WHERE agent = ? AND key = ?", [this.agent, key]);
  }

  /** The waiting job of a conversation that may run now: its first, when nothing kept since then is before it. */
  async nextWaiting(sessionKey: string, since: number): Promise<JobHold[]> {
    const rows = await this.sql.all(
      `SELECT * FROM agent_job_holds h WHERE h.agent = ? AND h.status = 'waiting' AND h.session_key = ? AND h.created_at >= ? AND NOT ${EARLIER_IN_SESSION}
       ORDER BY h.created_at, h.key`,
      [this.agent, sessionKey, since, since],
    );
    return rows.map(toHold);
  }

  /** The run of a job, made the first time. `fresh` is false when an earlier consumer had opened it. */
  async openRun(jobKey: string, id: string, at: number): Promise<RunRow & { fresh: boolean }> {
    const result = await this.sql.run("INSERT OR IGNORE INTO agent_runs (agent, id, job_key, started_at) VALUES (?, ?, ?, ?)", [this.agent, id, jobKey, at]);
    const [row] = await this.sql.all("SELECT * FROM agent_runs WHERE agent = ? AND job_key = ?", [this.agent, jobKey]);
    return { ...toAgentRun(row!), fresh: result.changes > 0 };
  }

  async getRun(jobKey: string): Promise<RunRow | undefined> {
    const [row] = await this.sql.all("SELECT * FROM agent_runs WHERE agent = ? AND job_key = ?", [this.agent, jobKey]);
    return row && toAgentRun(row);
  }

  async saveRun(id: string, changes: { input?: unknown; result?: unknown; posted?: number }): Promise<void> {
    const sets = [
      ...(changes.input === undefined ? [] : [["input", JSON.stringify(changes.input)] as const]),
      ...(changes.result === undefined ? [] : [["result", JSON.stringify(changes.result)] as const]),
      ...(changes.posted === undefined ? [] : [["posted", changes.posted] as const]),
    ];
    if (!sets.length) return;
    await this.sql.run(`UPDATE agent_runs SET ${sets.map(([column]) => `${column} = ?`).join(", ")} WHERE agent = ? AND id = ?`, [...sets.map(([, value]) => value), this.agent, id]);
  }

  async appendRunEvent(runId: string, event: RunEvent, at: number): Promise<void> {
    await this.sql.run("INSERT INTO agent_run_events (agent, run_id, seq, kind, data, at) VALUES (?, ?, ?, ?, ?, ?)", [
      this.agent,
      runId,
      event.seq,
      event.kind,
      JSON.stringify(event.data ?? null),
      at,
    ]);
  }

  async runEvents(runId: string): Promise<RunEvent[]> {
    const rows = await this.sql.all("SELECT seq, kind, data FROM agent_run_events WHERE agent = ? AND run_id = ? ORDER BY seq", [this.agent, runId]);
    return rows.map((row) => ({ seq: num(row.seq), kind: str(row.kind), data: JSON.parse(str(row.data)) as unknown }));
  }

  /** Removes a job's run and its steps: they are kept only while the job can still be picked up again. */
  async deleteRun(jobKey: string): Promise<void> {
    await this.sql.run("DELETE FROM agent_run_events WHERE agent = ? AND run_id IN (SELECT id FROM agent_runs WHERE agent = ? AND job_key = ?)", [this.agent, this.agent, jobKey]);
    await this.sql.run("DELETE FROM agent_runs WHERE agent = ? AND job_key = ?", [this.agent, jobKey]);
  }

  async createConfirmation(c: Omit<Confirmation, "status" | "messageId" | "homeChannelId"> & { homeChannelId?: string | null }): Promise<void> {
    await this.sql.run(
      `INSERT INTO agent_confirmations (agent, id, asker_id, asker_name, channel_id, tool, input, preview, scheduled, status, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      [this.agent, c.id, c.askerId, c.askerName, c.channelId, c.tool, JSON.stringify(c.input ?? null), c.preview, c.scheduled ? 1 : 0, c.createdAt, c.expiresAt],
    );
    if (c.homeChannelId) {
      await this.sql.run("INSERT OR REPLACE INTO agent_confirmation_homes (agent, id, home_channel_id) VALUES (?, ?, ?)", [this.agent, c.id, c.homeChannelId]);
    }
  }

  async setConfirmationMessage(id: string, messageId: string): Promise<void> {
    await this.sql.run("UPDATE agent_confirmations SET message_id = ? WHERE agent = ? AND id = ?", [messageId, this.agent, id]);
  }

  async getConfirmation(id: string): Promise<Confirmation | undefined> {
    const [row] = await this.sql.all(`${CONFIRMATION_SELECT} WHERE c.agent = ? AND c.id = ?`, [this.agent, id]);
    return row ? toConfirmation(row) : undefined;
  }

  /** Moves a confirmation from one status to another; false if another click got there first. */
  async settleConfirmation(id: string, from: ConfirmationStatus, to: ConfirmationStatus, at: number): Promise<boolean> {
    const result = await this.sql.run("UPDATE agent_confirmations SET status = ?, settled_at = ? WHERE agent = ? AND id = ? AND status = ?", [
      to,
      at,
      this.agent,
      id,
      from,
    ]);
    return result.changes > 0;
  }

  async expiredConfirmations(now: number): Promise<Confirmation[]> {
    const rows = await this.sql.all(`${CONFIRMATION_SELECT} WHERE c.agent = ? AND c.status = 'pending' AND c.expires_at <= ?`, [this.agent, now]);
    return rows.map(toConfirmation);
  }

  async createSchedule(schedule: NewSchedule): Promise<void> {
    await this.sql.run(
      `INSERT INTO agent_schedules (agent, id, creator_id, creator_name, channel_id, prompt, tools, every_minutes, next_run_at, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        this.agent,
        schedule.id,
        schedule.creatorId,
        schedule.creatorName,
        schedule.channelId,
        schedule.prompt,
        JSON.stringify(schedule.tools),
        schedule.everyMinutes,
        schedule.nextRunAt,
        schedule.expiresAt,
        schedule.createdAt,
      ],
    );
    await this.sql.run(
      `INSERT INTO agent_schedule_options (agent, id, name, source, home_channel_id, cron, timezone, quiet, enabled, created_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        this.agent,
        schedule.id,
        schedule.name ?? "",
        schedule.source ?? "chat",
        schedule.homeChannelId ?? schedule.channelId,
        schedule.cron ?? null,
        schedule.timezone ?? null,
        schedule.quiet ? 1 : 0,
        schedule.enabled === false ? 0 : 1,
        schedule.createdBy ?? null,
        schedule.createdAt,
      ],
    );
  }

  async getSchedule(id: string): Promise<Schedule | undefined> {
    const [row] = await this.sql.all(`${SCHEDULE_SELECT} WHERE s.agent = ? AND s.id = ?`, [this.agent, id]);
    return row ? toSchedule(row) : undefined;
  }

  async schedulesBy(creatorId: string): Promise<Schedule[]> {
    const rows = await this.sql.all(`${SCHEDULE_SELECT} WHERE s.agent = ? AND s.creator_id = ? ORDER BY s.created_at`, [this.agent, creatorId]);
    return rows.map(toSchedule);
  }

  async allSchedules(): Promise<Schedule[]> {
    const rows = await this.sql.all(`${SCHEDULE_SELECT} WHERE s.agent = ? ORDER BY s.created_at, s.rowid`, [this.agent]);
    return rows.map(toSchedule);
  }

  /** Deletes a schedule; with `creatorId`, only if it is that creator's. */
  async deleteSchedule(id: string, creatorId?: string): Promise<boolean> {
    const result =
      creatorId === undefined
        ? await this.sql.run("DELETE FROM agent_schedules WHERE agent = ? AND id = ?", [this.agent, id])
        : await this.sql.run("DELETE FROM agent_schedules WHERE agent = ? AND id = ? AND creator_id = ?", [this.agent, id, creatorId]);
    if (result.changes > 0) await this.sql.run("DELETE FROM agent_schedule_options WHERE agent = ? AND id = ?", [this.agent, id]);
    return result.changes > 0;
  }

  /** Writes the changed fields; the options row is created for a schedule from before it existed. */
  async updateSchedule(id: string, changes: ScheduleChanges, at: number): Promise<boolean> {
    const current = await this.getSchedule(id);
    if (!current) return false;
    const next = { ...current, ...changes };
    await this.sql.run("UPDATE agent_schedules SET channel_id = ?, prompt = ?, tools = ?, every_minutes = ?, next_run_at = ? WHERE agent = ? AND id = ?", [
      next.channelId,
      changes.prompt ?? current.codePrompt ?? current.prompt,
      JSON.stringify(next.tools),
      next.everyMinutes,
      next.nextRunAt,
      this.agent,
      id,
    ]);
    await this.sql.run(
      `INSERT INTO agent_schedule_options (agent, id, name, source, home_channel_id, cron, timezone, quiet, enabled, created_by, updated_at, last_run_at, last_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (agent, id) DO UPDATE SET name = excluded.name, home_channel_id = excluded.home_channel_id, cron = excluded.cron,
         timezone = excluded.timezone, quiet = excluded.quiet, enabled = excluded.enabled, updated_at = excluded.updated_at`,
      [
        this.agent,
        id,
        next.name,
        next.source,
        next.homeChannelId,
        next.cron,
        next.timezone,
        next.quiet ? 1 : 0,
        next.enabled ? 1 : 0,
        next.createdBy,
        at,
        next.lastRunAt,
        next.lastStatus,
      ],
    );
    return true;
  }

  /**
   * Saves the prompt that replaces a code schedule's own, or removes it with `null`. It outlives the schedule's row,
   * so a definition that is left out for a while comes back with it.
   */
  async saveSchedulePrompt(id: string, text: string | null, by: string, at: number): Promise<void> {
    if (text === null) await this.sql.run("DELETE FROM agent_schedule_prompts WHERE agent = ? AND id = ?", [this.agent, id]);
    else {
      await this.sql.run("INSERT OR REPLACE INTO agent_schedule_prompts (agent, id, text, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)", [this.agent, id, text, at, by]);
    }
    await this.sql.run("UPDATE agent_schedule_options SET updated_at = ? WHERE agent = ? AND id = ?", [at, this.agent, id]);
  }

  async countSchedules(source: ScheduleSource): Promise<number> {
    const [row] = await this.sql.all<{ n: number }>(
      "SELECT COUNT(*) AS n FROM agent_schedules s LEFT JOIN agent_schedule_options o ON o.agent = s.agent AND o.id = s.id WHERE s.agent = ? AND COALESCE(o.source, 'chat') = ?",
      [this.agent, source],
    );
    return num(row?.n ?? 0);
  }

  /** Enabled schedules whose next run has come and that have not ended. */
  async dueSchedules(now: number): Promise<Schedule[]> {
    const rows = await this.sql.all(
      `${SCHEDULE_SELECT} WHERE s.agent = ? AND s.next_run_at <= ? AND (s.expires_at = 0 OR s.expires_at > ?) AND COALESCE(o.enabled, 1) = 1`,
      [this.agent, now, now],
    );
    return rows.map(toSchedule);
  }

  /** Moves a schedule's next run forward; false if another tick already did. */
  async advanceSchedule(id: string, from: number, to: number): Promise<boolean> {
    const result = await this.sql.run("UPDATE agent_schedules SET next_run_at = ? WHERE agent = ? AND id = ? AND next_run_at = ?", [
      to,
      this.agent,
      id,
      from,
    ]);
    return result.changes > 0;
  }

  async deleteExpiredSchedules(now: number): Promise<number> {
    const result = await this.sql.run("DELETE FROM agent_schedules WHERE agent = ? AND expires_at > 0 AND expires_at <= ?", [this.agent, now]);
    if (result.changes > 0) {
      await this.sql.run("DELETE FROM agent_schedule_options WHERE agent = ? AND id NOT IN (SELECT id FROM agent_schedules WHERE agent = ?)", [
        this.agent,
        this.agent,
      ]);
    }
    return result.changes;
  }

  async startRun(run: Omit<ScheduleRun, "status" | "finishedAt" | "detail">): Promise<void> {
    await this.sql.run(
      "INSERT OR IGNORE INTO agent_schedule_runs (agent, id, schedule_id, run_at, trigger, status, started_at) VALUES (?, ?, ?, ?, ?, 'running', ?)",
      [this.agent, run.id, run.scheduleId, run.runAt, run.trigger, run.startedAt],
    );
  }

  /** Records how a run ended, on the run and as the schedule's last status. */
  async finishRun(run: { id: string; scheduleId: string; startedAt: number }, status: ScheduleRunStatus, detail: string | null, at: number): Promise<void> {
    await this.sql.run("UPDATE agent_schedule_runs SET status = ?, finished_at = ?, detail = ? WHERE agent = ? AND id = ?", [
      status,
      at,
      detail === null ? null : detail.slice(0, 1000),
      this.agent,
      run.id,
    ]);
    await this.sql.run("UPDATE agent_schedule_options SET last_run_at = ?, last_status = ? WHERE agent = ? AND id = ?", [
      run.startedAt,
      status,
      this.agent,
      run.scheduleId,
    ]);
  }

  async scheduleRuns(scheduleId: string, limit = 50): Promise<ScheduleRun[]> {
    const rows = await this.sql.all("SELECT * FROM agent_schedule_runs WHERE agent = ? AND schedule_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?", [
      this.agent,
      scheduleId,
      limit,
    ]);
    return rows.map(toRun);
  }

  /** Saves a run and its queued tries. Safe to repeat: rows that exist stay as they are. */
  async createEvalRun(
    run: Pick<EvalRunRow, "id" | "startedBy" | "provider" | "model" | "effort" | "total" | "startedAt">,
    snapshot: unknown,
    tries: Pick<EvalResultRow, "caseName" | "tryNumber">[],
  ): Promise<void> {
    await this.sql.run(
      `INSERT OR IGNORE INTO agent_eval_runs (agent, id, status, started_by, provider, model, effort, total, started_at, snapshot)
       VALUES (?, ?, 'running', ?, ?, ?, ?, ?, ?, ?)`,
      [this.agent, run.id, run.startedBy, run.provider, run.model, run.effort, run.total, run.startedAt, JSON.stringify(snapshot)],
    );
    for (const [position, { caseName, tryNumber }] of tries.entries()) {
      await this.sql.run("INSERT OR IGNORE INTO agent_eval_results (agent, run_id, position, case_name, try_number, status) VALUES (?, ?, ?, ?, ?, 'queued')", [
        this.agent,
        run.id,
        position,
        caseName,
        tryNumber,
      ]);
    }
  }

  async startEvalTry(runId: string, position: number, at: number): Promise<void> {
    await this.sql.run("UPDATE agent_eval_results SET status = 'running', started_at = ? WHERE agent = ? AND run_id = ? AND position = ?", [at, this.agent, runId, position]);
  }

  async saveEvalResult(runId: string, result: Omit<EvalResultRow, "caseName" | "tryNumber">): Promise<void> {
    await this.sql.run(
      `UPDATE agent_eval_results SET status = ?, checks = ?, answer = ?, tool_calls = ?, started_at = ?, duration_ms = ?, model_calls = ?,
         input_tokens = ?, output_tokens = ?, error = ? WHERE agent = ? AND run_id = ? AND position = ?`,
      [
        result.status,
        JSON.stringify(result.checks),
        result.answer,
        JSON.stringify(result.toolCalls),
        result.startedAt,
        result.durationMs,
        result.modelCalls,
        result.inputTokens,
        result.outputTokens,
        result.error,
        this.agent,
        runId,
        result.position,
      ],
    );
  }

  async updateEvalRun(id: string, run: Pick<EvalRunRow, "status" | "passed" | "mustPassFailed" | "finishedAt" | "inputTokens" | "outputTokens" | "error">): Promise<void> {
    await this.sql.run(
      `UPDATE agent_eval_runs SET status = ?, passed = ?, must_pass_failed = ?, finished_at = ?, input_tokens = ?, output_tokens = ?, error = ?
       WHERE agent = ? AND id = ?`,
      [run.status, run.passed, run.mustPassFailed ? 1 : 0, run.finishedAt, run.inputTokens, run.outputTokens, run.error, this.agent, id],
    );
  }

  /** Newest first. */
  async evalRuns(limit: number): Promise<EvalRunRow[]> {
    const rows = await this.sql.all(`SELECT ${EVAL_RUN_COLUMNS} FROM agent_eval_runs WHERE agent = ? ORDER BY started_at DESC, rowid DESC LIMIT ?`, [this.agent, limit]);
    return rows.map(toEvalRun);
  }

  async runningEvalRuns(): Promise<EvalRunRow[]> {
    const rows = await this.sql.all(`SELECT ${EVAL_RUN_COLUMNS} FROM agent_eval_runs WHERE agent = ? AND status = 'running'`, [this.agent]);
    return rows.map(toEvalRun);
  }

  async evalRun(id: string): Promise<{ run: EvalRunRow; snapshot: unknown } | undefined> {
    const [row] = await this.sql.all(`SELECT ${EVAL_RUN_COLUMNS}, snapshot FROM agent_eval_runs WHERE agent = ? AND id = ?`, [this.agent, id]);
    return row && { run: toEvalRun(row), snapshot: JSON.parse(str(row.snapshot)) as unknown };
  }

  /** In the order they run. */
  async evalResults(runId: string): Promise<EvalResultRow[]> {
    const rows = await this.sql.all("SELECT * FROM agent_eval_results WHERE agent = ? AND run_id = ? ORDER BY position", [this.agent, runId]);
    return rows.map(toEvalResult);
  }

  /** The tries of each case of the newest `limit` runs, counted by status, with the cases in the order they run. */
  async evalCaseTries(limit: number): Promise<Map<string, EvalCaseTries[]>> {
    const rows = await this.sql.all(
      `SELECT run_id, case_name, status, COUNT(*) AS n, MIN(position) AS place FROM agent_eval_results
       WHERE agent = ? AND run_id IN (SELECT id FROM agent_eval_runs WHERE agent = ? ORDER BY started_at DESC, rowid DESC LIMIT ?) GROUP BY run_id, case_name, status ORDER BY place`,
      [this.agent, this.agent, limit],
    );
    const runs = new Map<string, EvalCaseTries[]>();
    for (const row of rows) {
      const [id, name] = [str(row.run_id), str(row.case_name)];
      if (!runs.has(id)) runs.set(id, []);
      const cases = runs.get(id)!;
      let own = cases.find((c) => c.name === name);
      if (!own) cases.push((own = { name, tries: { queued: 0, running: 0, pass: 0, fail: 0, error: 0, interrupted: 0 } }));
      own.tries[str(row.status) as EvalTryStatus] = num(row.n);
    }
    return runs;
  }

  async evalRunsSince(since: number): Promise<number> {
    const [row] = await this.sql.all<{ n: number }>("SELECT COUNT(*) AS n FROM agent_eval_runs WHERE agent = ? AND started_at > ?", [this.agent, since]);
    return num(row?.n ?? 0);
  }
}
