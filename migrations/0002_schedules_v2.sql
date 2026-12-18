CREATE TABLE IF NOT EXISTS agent_schedule_options (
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
);

CREATE TABLE IF NOT EXISTS agent_schedule_runs (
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
);

CREATE INDEX IF NOT EXISTS agent_schedule_runs_schedule ON agent_schedule_runs (agent, schedule_id, started_at);

CREATE TABLE IF NOT EXISTS agent_confirmation_homes (
  agent TEXT NOT NULL,
  id TEXT NOT NULL,
  home_channel_id TEXT NOT NULL,
  PRIMARY KEY (agent, id)
);
