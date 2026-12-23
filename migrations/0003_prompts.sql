CREATE TABLE IF NOT EXISTS agent_prompts (
  agent TEXT NOT NULL,
  version INTEGER NOT NULL,
  text TEXT,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  PRIMARY KEY (agent, version)
);
