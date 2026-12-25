CREATE TABLE IF NOT EXISTS agent_provider_keys (
  agent TEXT NOT NULL,
  provider TEXT NOT NULL,
  sealed TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  PRIMARY KEY (agent, provider)
);
