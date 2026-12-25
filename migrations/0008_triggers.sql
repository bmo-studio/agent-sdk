CREATE TABLE IF NOT EXISTS agent_trigger_prompts (
  agent TEXT NOT NULL,
  trigger_key TEXT NOT NULL,
  version INTEGER NOT NULL,
  text TEXT,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  PRIMARY KEY (agent, trigger_key, version)
);

CREATE TABLE IF NOT EXISTS agent_trigger_states (
  agent TEXT NOT NULL,
  trigger_key TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL,
  PRIMARY KEY (agent, trigger_key)
);

CREATE TABLE IF NOT EXISTS agent_trigger_runs (
  agent TEXT NOT NULL,
  id TEXT NOT NULL,
  trigger_key TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  detail TEXT,
  PRIMARY KEY (agent, id)
);

CREATE INDEX IF NOT EXISTS agent_trigger_runs_started ON agent_trigger_runs (agent, trigger_key, started_at);
