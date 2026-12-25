CREATE TABLE IF NOT EXISTS agent_models (
  agent TEXT NOT NULL,
  version INTEGER NOT NULL,
  provider TEXT,
  model TEXT,
  effort TEXT,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  PRIMARY KEY (agent, version)
);
