import pg from "pg";
import type { PgClient, SqlSource } from "../../ports.js";

/** A SqlSource over `pg`, one short-lived connection per use. Every query uses the extended protocol. */
export function pgSource(connectionStrings: Record<string, string>, options: { connectTimeoutMs?: number } = {}): SqlSource {
  return {
    names: () => Object.keys(connectionStrings),
    async connect(name: string): Promise<PgClient> {
      const connectionString = connectionStrings[name];
      if (!connectionString) throw new Error(`no SQL source named ${name}`);
      const client = new pg.Client({ connectionString, connectionTimeoutMillis: options.connectTimeoutMs ?? 10_000 });
      await client.connect();
      return {
        async query(text, values = []) {
          const result = await client.query({ text, values, queryMode: "extended" } as pg.QueryConfig);
          return { rows: result.rows as Record<string, unknown>[], fields: result.fields.map((f) => ({ name: f.name })), rowCount: result.rowCount };
        },
        release: () => client.end(),
      };
    },
  };
}
