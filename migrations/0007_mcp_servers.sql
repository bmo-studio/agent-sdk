CREATE TABLE IF NOT EXISTS agent_mcp_configs (
  agent TEXT NOT NULL,
  version INTEGER NOT NULL,
  config TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  PRIMARY KEY (agent, version)
);

CREATE TABLE IF NOT EXISTS agent_mcp_secrets (
  agent TEXT NOT NULL,
  server TEXT NOT NULL,
  name TEXT NOT NULL,
  host TEXT NOT NULL,
  sealed TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  PRIMARY KEY (agent, server, name)
);
