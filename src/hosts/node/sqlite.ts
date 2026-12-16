import { DatabaseSync } from "node:sqlite";
import type { SqlStore, SqlValue } from "../../ports.js";

/** A SqlStore on Node's built-in SQLite, for tests and local runs. */
export function nodeSqliteStore(path = ":memory:"): SqlStore & { close(): void } {
  const db = new DatabaseSync(path);
  return {
    async run(sql: string, params: SqlValue[] = []) {
      const result = db.prepare(sql).run(...params);
      return { changes: Number(result.changes) };
    },
    async all<T>(sql: string, params: SqlValue[] = []) {
      return db.prepare(sql).all(...params) as T[];
    },
    async exec(sql: string) {
      db.exec(sql);
    },
    close: () => db.close(),
  };
}
