import type { KeyValue, Services, SqlStore, SqlValue } from "../../ports.js";

export function d1Store(db: D1Database): SqlStore {
  return {
    async run(sql: string, params: SqlValue[] = []) {
      const result = await db.prepare(sql).bind(...params).run();
      return { changes: result.meta.changes ?? 0 };
    },
    async all<T>(sql: string, params: SqlValue[] = []) {
      const result = await db.prepare(sql).bind(...params).all<T>();
      return result.results;
    },
    async exec(sql: string) {
      await db.exec(sql);
    },
  };
}

/** The agent's store on a Durable Object's own SQLite. */
export function durableObjectStore(storage: DurableObjectStorage): SqlStore {
  const { sql } = storage;
  return {
    async run(text: string, params: SqlValue[] = []) {
      // cursor.rowsWritten also counts index rows; total_changes() is the count D1 reports.
      return storage.transactionSync(() => {
        const before = Number(sql.exec("SELECT total_changes() AS n").one().n);
        sql.exec(text, ...params).toArray();
        return { changes: Number(sql.exec("SELECT total_changes() AS n").one().n) - before };
      });
    },
    async all<T>(text: string, params: SqlValue[] = []) {
      return sql.exec(text, ...params).toArray() as T[];
    },
    async exec(text: string) {
      sql.exec(text);
    },
  };
}

/** Drops the agent's tables from a Durable Object, and returns a store with nothing in it. */
export function emptyDurableObjectStore(storage: DurableObjectStorage): SqlStore {
  const tables = storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'agent\\_%' ESCAPE '\\'").toArray();
  for (const { name } of tables) storage.sql.exec(`DROP TABLE "${name}"`);
  return durableObjectStore(storage);
}

export function isNamespace(binding: Fetcher | DurableObjectNamespace): binding is DurableObjectNamespace {
  return typeof (binding as DurableObjectNamespace).idFromName === "function";
}

/** Services over service bindings and Container namespaces; a container is addressed by the name "default". */
export function bindingServices(bindings: Record<string, Fetcher | DurableObjectNamespace>): Services {
  return {
    names: () => Object.keys(bindings),
    async fetch(service, request) {
      const binding = bindings[service];
      if (!binding) throw new Error(`no service named ${service}`);
      const target = isNamespace(binding) ? binding.get(binding.idFromName("default")) : binding;
      return target.fetch(request);
    },
  };
}

export function durableKeyValue(storage: DurableObjectStorage): KeyValue {
  return {
    get: (key) => storage.get(key),
    put: (key, value) => storage.put(key, value),
    delete: async (key) => void (await storage.delete(key)),
  };
}
