/**
 * One SQLite schema for every agent; each table is namespaced by an `agent` column.
 *
 * A statement may run more than once (see `migrate`), so it is either `CREATE ... IF NOT EXISTS` or
 * `ALTER TABLE ... ADD COLUMN`. A new column is nullable or has a constant default, so code from before it still works.
 * `wrangler d1 migrations apply` does not forgive a repeated `ADD COLUMN`: apply it before the runtime first runs.
 */
export const MIGRATIONS: { id: number; name: string; statements: string[] }[] = [
  {
    id: 1,
    name: "init",
    statements: [
      `CREATE TABLE IF NOT EXISTS agent_questions (
  agent TEXT NOT NULL,
  subject TEXT NOT NULL,
  at INTEGER NOT NULL
)`,
      `CREATE INDEX IF NOT EXISTS agent_questions_subject ON agent_questions (agent, subject, at)`,
      `CREATE TABLE IF NOT EXISTS agent_confirmations (
  agent TEXT NOT NULL,
  id TEXT NOT NULL,
  asker_id TEXT NOT NULL,
  asker_name TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  message_id TEXT,
  tool TEXT NOT NULL,
  input TEXT NOT NULL,
  preview TEXT NOT NULL,
  scheduled INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  settled_at INTEGER,
  PRIMARY KEY (agent, id)
)`,
      `CREATE INDEX IF NOT EXISTS agent_confirmations_expiry ON agent_confirmations (agent, status, expires_at)`,
      `CREATE TABLE IF NOT EXISTS agent_schedules (
  agent TEXT NOT NULL,
  id TEXT NOT NULL,
  creator_id TEXT NOT NULL,
  creator_name TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  prompt TEXT NOT NULL,
  tools TEXT NOT NULL,
  every_minutes INTEGER NOT NULL,
  next_run_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (agent, id)
)`,
      `CREATE INDEX IF NOT EXISTS agent_schedules_due ON agent_schedules (agent, next_run_at)`,
      `CREATE TABLE IF NOT EXISTS agent_jobs (
  agent TEXT NOT NULL,
  key TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (agent, key)
)`,
      `CREATE TABLE IF NOT EXISTS agent_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent TEXT NOT NULL,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  actor_id TEXT,
  channel_id TEXT,
  data TEXT NOT NULL
)`,
      `CREATE INDEX IF NOT EXISTS agent_audit_at ON agent_audit (agent, at)`,
    ],
  },
  {
    id: 2,
    name: "schedules_v2",
    // A schedule with no options row is a chat schedule from before this migration.
    statements: [
      `CREATE TABLE IF NOT EXISTS agent_schedule_options (
  agent TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  source TEXT NOT NULL,
  home_channel_id TEXT,
  cron TEXT,
  timezone TEXT,
  quiet INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by TEXT,
  updated_at INTEGER NOT NULL,
  last_run_at INTEGER,
  last_status TEXT,
  PRIMARY KEY (agent, id)
)`,
      `CREATE TABLE IF NOT EXISTS agent_schedule_runs (
  agent TEXT NOT NULL,
  id TEXT NOT NULL,
  schedule_id TEXT NOT NULL,
  run_at INTEGER NOT NULL,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  detail TEXT,
  PRIMARY KEY (agent, id)
)`,
      `CREATE INDEX IF NOT EXISTS agent_schedule_runs_schedule ON agent_schedule_runs (agent, schedule_id, started_at)`,
      `CREATE TABLE IF NOT EXISTS agent_confirmation_homes (
  agent TEXT NOT NULL,
  id TEXT NOT NULL,
  home_channel_id TEXT NOT NULL,
  PRIMARY KEY (agent, id)
)`,
    ],
  },
  {
    id: 3,
    name: "prompts",
    statements: [
      `CREATE TABLE IF NOT EXISTS agent_prompts (
  agent TEXT NOT NULL,
  version INTEGER NOT NULL,
  text TEXT,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  PRIMARY KEY (agent, version)
)`,
    ],
  },
  {
    id: 4,
    name: "schedule_prompts",
    statements: [
      `CREATE TABLE IF NOT EXISTS agent_schedule_prompts (
  agent TEXT NOT NULL,
  id TEXT NOT NULL,
  text TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL,
  PRIMARY KEY (agent, id)
)`,
    ],
  },
  {
    id: 5,
    name: "models",
    statements: [
      `CREATE TABLE IF NOT EXISTS agent_models (
  agent TEXT NOT NULL,
  version INTEGER NOT NULL,
  provider TEXT,
  model TEXT,
  effort TEXT,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  PRIMARY KEY (agent, version)
)`,
    ],
  },
  {
    id: 6,
    name: "tool_settings",
    statements: [
      `CREATE TABLE IF NOT EXISTS agent_tool_settings (
  agent TEXT NOT NULL,
  tool TEXT NOT NULL,
  version INTEGER NOT NULL,
  enabled INTEGER,
  approval TEXT,
  description TEXT,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  PRIMARY KEY (agent, tool, version)
)`,
    ],
  },
  {
    id: 7,
    name: "mcp_servers",
    statements: [
      `CREATE TABLE IF NOT EXISTS agent_mcp_configs (
  agent TEXT NOT NULL,
  version INTEGER NOT NULL,
  config TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  PRIMARY KEY (agent, version)
)`,
      `CREATE TABLE IF NOT EXISTS agent_mcp_secrets (
  agent TEXT NOT NULL,
  server TEXT NOT NULL,
  name TEXT NOT NULL,
  host TEXT NOT NULL,
  sealed TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  PRIMARY KEY (agent, server, name)
)`,
    ],
  },
  {
    id: 8,
    name: "triggers",
    statements: [
      `CREATE TABLE IF NOT EXISTS agent_trigger_prompts (
  agent TEXT NOT NULL,
  trigger_key TEXT NOT NULL,
  version INTEGER NOT NULL,
  text TEXT,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  PRIMARY KEY (agent, trigger_key, version)
)`,
      `CREATE TABLE IF NOT EXISTS agent_trigger_states (
  agent TEXT NOT NULL,
  trigger_key TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL,
  PRIMARY KEY (agent, trigger_key)
)`,
      `CREATE TABLE IF NOT EXISTS agent_trigger_runs (
  agent TEXT NOT NULL,
  id TEXT NOT NULL,
  trigger_key TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  detail TEXT,
  PRIMARY KEY (agent, id)
)`,
      `CREATE INDEX IF NOT EXISTS agent_trigger_runs_started ON agent_trigger_runs (agent, trigger_key, started_at)`,
    ],
  },
  {
    id: 9,
    name: "provider_keys",
    statements: [
      `CREATE TABLE IF NOT EXISTS agent_provider_keys (
  agent TEXT NOT NULL,
  provider TEXT NOT NULL,
  sealed TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  PRIMARY KEY (agent, provider)
)`,
    ],
  },
  {
    id: 10,
    name: "evals",
    statements: [
      `CREATE TABLE IF NOT EXISTS agent_eval_runs (
  agent TEXT NOT NULL,
  id TEXT NOT NULL,
  status TEXT NOT NULL,
  started_by TEXT NOT NULL,
  provider TEXT,
  model TEXT NOT NULL,
  effort TEXT,
  passed INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL,
  must_pass_failed INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  snapshot TEXT NOT NULL,
  PRIMARY KEY (agent, id)
)`,
      `CREATE INDEX IF NOT EXISTS agent_eval_runs_started ON agent_eval_runs (agent, started_at)`,
      `CREATE TABLE IF NOT EXISTS agent_eval_results (
  agent TEXT NOT NULL,
  run_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  case_name TEXT NOT NULL,
  try_number INTEGER NOT NULL,
  status TEXT NOT NULL,
  checks TEXT NOT NULL DEFAULT '[]',
  answer TEXT,
  tool_calls TEXT NOT NULL DEFAULT '[]',
  started_at INTEGER,
  duration_ms INTEGER,
  model_calls INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  PRIMARY KEY (agent, run_id, position)
)`,
    ],
  },
  {
    id: 11,
    name: "memory",
    statements: [
      `CREATE TABLE IF NOT EXISTS agent_notes (
  agent TEXT NOT NULL,
  id TEXT NOT NULL,
  text TEXT NOT NULL,
  source TEXT NOT NULL,
  version INTEGER NOT NULL,
  saved_at INTEGER NOT NULL,
  edited_at INTEGER,
  link TEXT,
  excerpt TEXT NOT NULL,
  PRIMARY KEY (agent, id)
)`,
    ],
  },
  {
    id: 12,
    name: "runs",
    statements: [
      // A job that can be picked up again: its body and whether it waits. The row goes when the job ends.
      `CREATE TABLE IF NOT EXISTS agent_job_holds (
  agent TEXT NOT NULL,
  key TEXT NOT NULL,
  body TEXT NOT NULL,
  session_key TEXT,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (agent, key)
)`,
      `CREATE INDEX IF NOT EXISTS agent_job_holds_session ON agent_job_holds (agent, session_key, created_at)`,
      `CREATE TABLE IF NOT EXISTS agent_runs (
  agent TEXT NOT NULL,
  id TEXT NOT NULL,
  job_key TEXT NOT NULL,
  input TEXT,
  result TEXT,
  posted INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  PRIMARY KEY (agent, id)
)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS agent_runs_job ON agent_runs (agent, job_key)`,
      `CREATE TABLE IF NOT EXISTS agent_run_events (
  agent TEXT NOT NULL,
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  data TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (agent, run_id, seq)
)`,
    ],
  },
];

/** The migrations as one SQL file per migration, for `wrangler d1 migrations`. */
export function migrationFiles(): { name: string; sql: string }[] {
  return MIGRATIONS.map((migration) => ({
    name: `${String(migration.id).padStart(4, "0")}_${migration.name}.sql`,
    sql: `${migration.statements.map((statement) => `${statement};`).join("\n\n")}\n`,
  }));
}
