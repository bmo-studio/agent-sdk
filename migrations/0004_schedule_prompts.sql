CREATE TABLE IF NOT EXISTS agent_schedule_prompts (
  agent TEXT NOT NULL,
  id TEXT NOT NULL,
  text TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL,
  PRIMARY KEY (agent, id)
);
