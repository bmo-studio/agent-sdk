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
