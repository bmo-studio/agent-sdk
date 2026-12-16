import type { SqlStore } from "../ports.js";
import { MIGRATIONS } from "./migrations.js";

export { MIGRATIONS, migrationFiles } from "./migrations.js";

export type AuditKind =
  | "message"
  | "refusal"
  | "tool_call"
  | "confirmation"
  | "reply"
  | "schedule"
  | "error";

export interface AuditRow {
  id: number;
  at: number;
  kind: AuditKind;
  actorId: string | null;
  channelId: string | null;
  data: Record<string, unknown>;
}

export type ConfirmationStatus = "pending" | "confirmed" | "cancelled" | "expired" | "done" | "failed";

export interface Confirmation {
  id: string;
  askerId: string;
  askerName: string;
  channelId: string;
  messageId: string | null;
  tool: string;
  input: unknown;
  preview: string;
  scheduled: boolean;
  status: ConfirmationStatus;
  createdAt: number;
  expiresAt: number;
}

export interface Schedule {
  id: string;
  creatorId: string;
  creatorName: string;
  channelId: string;
  prompt: string;
  tools: string[];
  everyMinutes: number;
  nextRunAt: number;
  expiresAt: number;
  createdAt: number;
}

const applied = new WeakSet<SqlStore>();

/** Applies the schema once per store object. Every statement is idempotent, so concurrent isolates are safe. */
export async function migrate(sql: SqlStore): Promise<void> {
  if (applied.has(sql)) return;
  await sql.run("CREATE TABLE IF NOT EXISTS agent_migrations (id INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)");
  const done = new Set((await sql.all<{ id: number }>("SELECT id FROM agent_migrations")).map((row) => Number(row.id)));
  for (const migration of MIGRATIONS) {
    if (done.has(migration.id)) continue;
    for (const statement of migration.statements) await sql.run(statement);
    await sql.run("INSERT OR IGNORE INTO agent_migrations (id, applied_at) VALUES (?, ?)", [migration.id, Date.now()]);
  }
  applied.add(sql);
}

type Row = Record<string, unknown>;
const str = (value: unknown): string => String(value);
const num = (value: unknown): number => Number(value);

function toConfirmation(row: Row): Confirmation {
  return {
    id: str(row.id),
    askerId: str(row.asker_id),
    askerName: str(row.asker_name),
    channelId: str(row.channel_id),
    messageId: row.message_id == null ? null : str(row.message_id),
    tool: str(row.tool),
    input: JSON.parse(str(row.input)),
    preview: str(row.preview),
    scheduled: num(row.scheduled) === 1,
    status: str(row.status) as ConfirmationStatus,
    createdAt: num(row.created_at),
    expiresAt: num(row.expires_at),
  };
}

function toSchedule(row: Row): Schedule {
  return {
    id: str(row.id),
    creatorId: str(row.creator_id),
    creatorName: str(row.creator_name),
    channelId: str(row.channel_id),
    prompt: str(row.prompt),
    tools: JSON.parse(str(row.tools)) as string[],
    everyMinutes: num(row.every_minutes),
    nextRunAt: num(row.next_run_at),
    expiresAt: num(row.expires_at),
    createdAt: num(row.created_at),
  };
}

/** The agent's state: rate limits, pending confirmations, schedules, jobs and audit. */
export class AgentStore {
  constructor(
    readonly sql: SqlStore,
    readonly agent: string,
  ) {}

  migrate(): Promise<void> {
    return migrate(this.sql);
  }

  async audit(at: number, kind: AuditKind, actorId: string | null, channelId: string | null, data: Record<string, unknown>): Promise<void> {
    await this.sql.run("INSERT INTO agent_audit (agent, at, kind, actor_id, channel_id, data) VALUES (?, ?, ?, ?, ?, ?)", [
      this.agent,
      at,
      kind,
      actorId,
      channelId,
      JSON.stringify(data),
    ]);
  }

  async auditRows(limit = 1000): Promise<AuditRow[]> {
    const rows = await this.sql.all("SELECT id, at, kind, actor_id, channel_id, data FROM agent_audit WHERE agent = ? ORDER BY id LIMIT ?", [
      this.agent,
      limit,
    ]);
    return rows.map((row) => ({
      id: num(row.id),
      at: num(row.at),
      kind: str(row.kind) as AuditKind,
      actorId: row.actor_id == null ? null : str(row.actor_id),
      channelId: row.channel_id == null ? null : str(row.channel_id),
      data: JSON.parse(str(row.data)) as Record<string, unknown>,
    }));
  }

  async purge(before: number): Promise<number> {
    const audit = await this.sql.run("DELETE FROM agent_audit WHERE agent = ? AND at < ?", [this.agent, before]);
    await this.sql.run("DELETE FROM agent_jobs WHERE agent = ? AND created_at < ?", [this.agent, before]);
    await this.sql.run("DELETE FROM agent_questions WHERE agent = ? AND at < ?", [this.agent, before]);
    await this.sql.run("DELETE FROM agent_confirmations WHERE agent = ? AND created_at < ? AND status <> 'pending'", [this.agent, before]);
    return audit.changes;
  }

  async questionsSince(subject: string, since: number): Promise<number> {
    const [row] = await this.sql.all<{ n: number }>("SELECT COUNT(*) AS n FROM agent_questions WHERE agent = ? AND subject = ? AND at > ?", [
      this.agent,
      subject,
      since,
    ]);
    return num(row?.n ?? 0);
  }

  async recordQuestion(subject: string, at: number): Promise<void> {
    await this.sql.run("INSERT INTO agent_questions (agent, subject, at) VALUES (?, ?, ?)", [this.agent, subject, at]);
  }

  /** True the first time a key is claimed: deduplicates redelivered jobs. */
  async claimJob(key: string, at: number): Promise<boolean> {
    const result = await this.sql.run("INSERT OR IGNORE INTO agent_jobs (agent, key, status, created_at) VALUES (?, ?, 'claimed', ?)", [
      this.agent,
      key,
      at,
    ]);
    return result.changes > 0;
  }

  async finishJob(key: string, status: "done" | "failed"): Promise<void> {
    await this.sql.run("UPDATE agent_jobs SET status = ? WHERE agent = ? AND key = ?", [status, this.agent, key]);
  }

  async createConfirmation(c: Omit<Confirmation, "status" | "messageId">): Promise<void> {
    await this.sql.run(
      `INSERT INTO agent_confirmations (agent, id, asker_id, asker_name, channel_id, tool, input, preview, scheduled, status, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      [this.agent, c.id, c.askerId, c.askerName, c.channelId, c.tool, JSON.stringify(c.input ?? null), c.preview, c.scheduled ? 1 : 0, c.createdAt, c.expiresAt],
    );
  }

  async setConfirmationMessage(id: string, messageId: string): Promise<void> {
    await this.sql.run("UPDATE agent_confirmations SET message_id = ? WHERE agent = ? AND id = ?", [messageId, this.agent, id]);
  }

  async getConfirmation(id: string): Promise<Confirmation | undefined> {
    const [row] = await this.sql.all("SELECT * FROM agent_confirmations WHERE agent = ? AND id = ?", [this.agent, id]);
    return row ? toConfirmation(row) : undefined;
  }

  /** Moves a confirmation from one status to another; false if another click got there first. */
  async settleConfirmation(id: string, from: ConfirmationStatus, to: ConfirmationStatus, at: number): Promise<boolean> {
    const result = await this.sql.run("UPDATE agent_confirmations SET status = ?, settled_at = ? WHERE agent = ? AND id = ? AND status = ?", [
      to,
      at,
      this.agent,
      id,
      from,
    ]);
    return result.changes > 0;
  }

  async expiredConfirmations(now: number): Promise<Confirmation[]> {
    const rows = await this.sql.all("SELECT * FROM agent_confirmations WHERE agent = ? AND status = 'pending' AND expires_at <= ?", [this.agent, now]);
    return rows.map(toConfirmation);
  }

  async createSchedule(schedule: Schedule): Promise<void> {
    await this.sql.run(
      `INSERT INTO agent_schedules (agent, id, creator_id, creator_name, channel_id, prompt, tools, every_minutes, next_run_at, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        this.agent,
        schedule.id,
        schedule.creatorId,
        schedule.creatorName,
        schedule.channelId,
        schedule.prompt,
        JSON.stringify(schedule.tools),
        schedule.everyMinutes,
        schedule.nextRunAt,
        schedule.expiresAt,
        schedule.createdAt,
      ],
    );
  }

  async getSchedule(id: string): Promise<Schedule | undefined> {
    const [row] = await this.sql.all("SELECT * FROM agent_schedules WHERE agent = ? AND id = ?", [this.agent, id]);
    return row ? toSchedule(row) : undefined;
  }

  async schedulesBy(creatorId: string): Promise<Schedule[]> {
    const rows = await this.sql.all("SELECT * FROM agent_schedules WHERE agent = ? AND creator_id = ? ORDER BY created_at", [this.agent, creatorId]);
    return rows.map(toSchedule);
  }

  async deleteSchedule(id: string, creatorId: string): Promise<boolean> {
    const result = await this.sql.run("DELETE FROM agent_schedules WHERE agent = ? AND id = ? AND creator_id = ?", [this.agent, id, creatorId]);
    return result.changes > 0;
  }

  async dueSchedules(now: number): Promise<Schedule[]> {
    const rows = await this.sql.all("SELECT * FROM agent_schedules WHERE agent = ? AND next_run_at <= ? AND expires_at > ?", [this.agent, now, now]);
    return rows.map(toSchedule);
  }

  /** Moves a schedule's next run forward; false if another tick already did. */
  async advanceSchedule(id: string, from: number, to: number): Promise<boolean> {
    const result = await this.sql.run("UPDATE agent_schedules SET next_run_at = ? WHERE agent = ? AND id = ? AND next_run_at = ?", [
      to,
      this.agent,
      id,
      from,
    ]);
    return result.changes > 0;
  }

  async deleteExpiredSchedules(now: number): Promise<number> {
    const result = await this.sql.run("DELETE FROM agent_schedules WHERE agent = ? AND expires_at <= ?", [this.agent, now]);
    return result.changes;
  }
}
