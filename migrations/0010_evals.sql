CREATE TABLE IF NOT EXISTS agent_eval_runs (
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
);

CREATE INDEX IF NOT EXISTS agent_eval_runs_started ON agent_eval_runs (agent, started_at);

CREATE TABLE IF NOT EXISTS agent_eval_results (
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
);
