import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AgentStore, migrationFiles } from "../src/index.js";
import { nodeSqliteStore } from "../src/testing/index.js";

describe("store-sql", () => {
  it("keeps migrations/ in step with the schema in code", () => {
    for (const file of migrationFiles()) {
      expect(readFileSync(new URL(`../migrations/${file.name}`, import.meta.url), "utf8")).toBe(file.sql);
    }
  });

  it("migrates idempotently and keeps agents apart", async () => {
    const sql = nodeSqliteStore();
    const a = new AgentStore(sql, "a");
    const b = new AgentStore(sql, "b");
    await a.migrate();
    await new AgentStore(nodeSqliteStore(), "c").migrate();
    await a.audit(1, "message", "u", "c", { x: 1 });
    await b.audit(2, "reply", "u", "c", { y: 2 });
    expect((await a.auditRows()).map((r) => r.kind)).toEqual(["message"]);
    expect(await a.claimJob("k", 1)).toBe(true);
    expect(await a.claimJob("k", 1)).toBe(false);
    expect(await b.claimJob("k", 1)).toBe(true);
    expect(await a.purge(5)).toBe(1);
    expect(await b.auditRows()).toHaveLength(1);
  });
});
