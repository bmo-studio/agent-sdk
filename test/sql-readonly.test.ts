import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { singleStatement, sqlReadonly, stripSql } from "../src/toolkits/sql-readonly/index.js";
import { noopTracer, secretsFrom, type Services, type ToolContext } from "../src/index.js";
import { pgSource } from "../src/testing/index.js";
import { startPostgres, type TestPostgres } from "./support/postgres.js";

describe("the single-statement check", () => {
  it.each([
    ["select 1", true],
    ["select 1;", true],
    ["  with x as (select 1) select * from x ;  ", true],
    ["select ';' as semi, \"a;b\" from t -- ; comment", true],
    ["select $$;$$, $tag$ ; $tag$", true],
    ["select 1 /* ; */", true],
    ["select 1; select 2", false],
    ["select 1; drop table users", false],
    ["select E'\\'' ; commit; delete from users; --'", false],
    ["delete from users", false],
    ["update users set a = 1", false],
    ["", false],
  ])("%s -> %s", (sql, ok) => {
    expect(singleStatement(sql).ok).toBe(ok);
  });

  it("removes comments and literals", () => {
    expect(stripSql("select 'a;b' -- x;\n, 1")).toBe("select ''  \n, 1");
  });
});

const services: Services = { names: () => [], fetch: async () => new Response(null, { status: 404 }) };

let db: TestPostgres | string;
beforeAll(async () => {
  db = await startPostgres();
  if (typeof db === "string") {
    console.warn(`skipping sqlReadonly database tests: ${db}`);
    return;
  }
  const client = new pg.Client({ connectionString: db.url });
  await client.connect();
  await client.query("create table items (id int primary key, name text)");
  await client.query("insert into items select g, 'item ' || g from generate_series(1, 500) g");
  await client.end();
}, 180_000);

afterAll(() => {
  if (typeof db !== "string") db?.stop();
});

function ctx(): ToolContext {
  const url = (db as TestPostgres).url;
  return {
    agent: "test",
    asker: { id: "1", name: "tester" },
    channelId: "1",
    scheduled: false,
    sql: pgSource({ app: url }),
    services,
    secrets: secretsFrom({}),
    callId: "run:call",
    tracer: noopTracer,
    clock: { now: () => Date.now() },
  };
}

describe("sqlReadonly against Postgres", () => {
  const tool = sqlReadonly({ name: "query_app", source: "app", maxRows: 100, statementTimeoutMs: 500 });
  const skip = () => typeof db === "string";

  it("returns rows, columns and truncation info", async (t) => {
    if (skip()) return t.skip();
    const result = (await tool.run(ctx(), { sql: "select id, name from items order by id" })) as { rows: unknown[]; columns: string[]; truncated: boolean };
    expect(result.rows).toHaveLength(100);
    expect(result.columns).toEqual(["id", "name"]);
    expect(result.truncated).toBe(true);
    const small = (await tool.run(ctx(), { sql: "select count(*)::int as n from items" })) as { rows: { n: number }[]; truncated: boolean };
    expect(small).toMatchObject({ rows: [{ n: 500 }], truncated: false });
  });

  it("refuses writes, even hidden in a CTE", async (t) => {
    if (skip()) return t.skip();
    await expect(tool.run(ctx(), { sql: "with d as (delete from items returning *) select * from d" })).rejects.toThrow(/data-modifying|read-only/);
    await expect(tool.run(ctx(), { sql: "select * from items for update" })).rejects.toThrow(/read-only/);
    await expect(tool.run(ctx(), { sql: "select 1; delete from items" })).rejects.toThrow(/one statement/);
    const after = (await tool.run(ctx(), { sql: "select count(*)::int as n from items" })) as { rows: { n: number }[] };
    expect(after.rows[0]!.n).toBe(500);
  });

  it("stops a slow query at the statement timeout", async (t) => {
    if (skip()) return t.skip();
    await expect(tool.run(ctx(), { sql: "select pg_sleep(5)" })).rejects.toThrow(/statement timeout/);
  });

  it("rejects multiple statements at the protocol level too", async (t) => {
    if (skip()) return t.skip();
    const client = await ctx().sql.connect("app");
    await expect(client.query("select 1; select 2")).rejects.toThrow(/multiple commands/);
    await client.release();
  });
});
