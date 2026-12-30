CREATE TABLE IF NOT EXISTS agent_job_holds (
  agent TEXT NOT NULL,
  key TEXT NOT NULL,
  body TEXT NOT NULL,
  session_key TEXT,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (agent, key)
);

CREATE INDEX IF NOT EXISTS agent_job_holds_session ON agent_job_holds (agent, session_key, created_at);

CREATE TABLE IF NOT EXISTS agent_runs (
  agent TEXT NOT NULL,
  id TEXT NOT NULL,
  job_key TEXT NOT NULL,
  input TEXT,
  result TEXT,
  posted INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  PRIMARY KEY (agent, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS agent_runs_job ON agent_runs (agent, job_key);

CREATE TABLE IF NOT EXISTS agent_run_events (
  agent TEXT NOT NULL,
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  data TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (agent, run_id, seq)
);
