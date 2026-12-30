import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AgentStore, migrate, migrationFiles } from "../src/index.js";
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

  it("adds a column again without failing, as a migration that stopped halfway does", async () => {
    const sql = nodeSqliteStore();
    await sql.run("CREATE TABLE things (id TEXT PRIMARY KEY)");
    await sql.run("ALTER TABLE things ADD COLUMN note TEXT");
    const added = [{ id: 1, name: "note", statements: ["ALTER TABLE things ADD COLUMN note TEXT", "ALTER TABLE things ADD size INTEGER NOT NULL DEFAULT 0"] }];
    await migrate(sql, added);
    await sql.run("INSERT INTO things (id, note) VALUES ('a', 'kept')");
    expect(await sql.all("SELECT id, note, size FROM things")).toEqual([{ id: "a", note: "kept", size: 0 }]);
    expect(await sql.all("SELECT id FROM agent_migrations")).toEqual([{ id: 1 }]);
  });

  it("still fails on any other migration error", async () => {
    const missing = [{ id: 1, name: "missing", statements: ["ALTER TABLE absent ADD COLUMN note TEXT"] }];
    await expect(migrate(nodeSqliteStore(), missing)).rejects.toThrow(/no such table/);
    const sql = nodeSqliteStore();
    await sql.run("CREATE TABLE things (id TEXT PRIMARY KEY)");
    const twice = [{ id: 1, name: "twice", statements: ["CREATE TABLE things (id TEXT PRIMARY KEY)"] }];
    await expect(migrate(sql, twice)).rejects.toThrow(/already exists/);
    expect(await sql.all("SELECT id FROM agent_migrations")).toEqual([]);
  });
});
