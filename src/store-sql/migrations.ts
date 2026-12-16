/** One SQLite schema for every agent; each table is namespaced by an `agent` column. */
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
];

/** The migrations as one SQL file per migration, for `wrangler d1 migrations`. */
export function migrationFiles(): { name: string; sql: string }[] {
  return MIGRATIONS.map((migration) => ({
    name: `${String(migration.id).padStart(4, "0")}_${migration.name}.sql`,
    sql: `${migration.statements.map((statement) => `${statement};`).join("\n\n")}\n`,
  }));
}
