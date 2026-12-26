CREATE TABLE IF NOT EXISTS agent_notes (
  agent TEXT NOT NULL,
  id TEXT NOT NULL,
  text TEXT NOT NULL,
  source TEXT NOT NULL,
  version INTEGER NOT NULL,
  saved_at INTEGER NOT NULL,
  edited_at INTEGER,
  link TEXT,
  excerpt TEXT NOT NULL,
  PRIMARY KEY (agent, id)
);
