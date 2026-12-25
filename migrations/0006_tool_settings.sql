CREATE TABLE IF NOT EXISTS agent_tool_settings (
  agent TEXT NOT NULL,
  tool TEXT NOT NULL,
  version INTEGER NOT NULL,
  enabled INTEGER,
  approval TEXT,
  description TEXT,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  PRIMARY KEY (agent, tool, version)
);
