import { z } from "zod";
import { defineTool, type Tool } from "../../runtime/define.js";

export interface SqlReadonlyOptions {
  /** The tool's name, as the model sees it. */
  name: string;
  /** The SqlSource connection to query. */
  source: string;
  description?: string;
  maxRows?: number;
  statementTimeoutMs?: number;
}

/** Removes comments and the contents of string literals and quoted identifiers, so `;` can be counted. */
export function stripSql(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const c = sql[i]!;
    const next = sql[i + 1];
    if (c === "-" && next === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      out += " ";
    } else if (c === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth--;
          i += 2;
        } else i++;
      }
      out += " ";
    } else if (c === "'" || c === '"') {
      const escapes = c === "'" && /(^|[^A-Za-z0-9_])[eE]$/.test(sql.slice(Math.max(0, i - 2), i));
      i++;
      while (i < sql.length) {
        if (escapes && sql[i] === "\\") i += 2;
        else if (sql[i] === c && sql[i + 1] === c) i += 2;
        else if (sql[i] === c) break;
        else i++;
      }
      i++;
      out += `${c}${c}`;
    } else if (c === "$") {
      const tag = /^\$[A-Za-z_]?[A-Za-z0-9_]*\$/.exec(sql.slice(i))?.[0];
      if (tag) {
        const end = sql.indexOf(tag, i + tag.length);
        i = end < 0 ? sql.length : end + tag.length;
        out += "''";
      } else {
        out += c;
        i++;
      }
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** Checks that the text is one statement, and returns it without a trailing semicolon. */
export function singleStatement(sql: string): { ok: true; sql: string } | { ok: false; error: string } {
  const trimmed = sql.trim().replace(/;\s*$/, "");
  if (!trimmed) return { ok: false, error: "the query is empty" };
  const stripped = stripSql(trimmed);
  if (stripped.includes(";")) return { ok: false, error: "only one statement is allowed" };
  if (!/^\s*(\(\s*)*(select|with|values|table)\b/i.test(stripped)) return { ok: false, error: "only SELECT, WITH, VALUES and TABLE queries are allowed" };
  return { ok: true, sql: trimmed };
}

/**
 * A tool that runs the model's SQL on a read-only connection: one statement, in a read-only
 * transaction with a statement timeout, through a cursor that fetches at most maxRows + 1 rows.
 * Give the source a database role that can only read what the agent may see.
 */
export function sqlReadonly(options: SqlReadonlyOptions): Tool {
  const maxRows = options.maxRows ?? 200;
  const timeout = Math.max(100, Math.floor(options.statementTimeoutMs ?? 10_000));
  return defineTool({
    name: options.name,
    description:
      options.description ??
      `Runs one read-only PostgreSQL query (SELECT or WITH) on the ${options.source} database and returns up to ${maxRows} rows.`,
    input: z.object({ sql: z.string().min(1).max(20_000).describe("One PostgreSQL SELECT statement.") }),
    approval: "auto",
    async run(ctx, input) {
      const checked = singleStatement(input.sql);
      if (!checked.ok) throw new Error(checked.error);
      const client = await ctx.sql.connect(options.source);
      let open = false;
      try {
        await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
        open = true;
        await client.query(`SET LOCAL statement_timeout = ${timeout}`);
        await client.query(`SET LOCAL idle_in_transaction_session_timeout = ${timeout * 2}`);
        await client.query(`DECLARE agent_cursor NO SCROLL CURSOR FOR ${checked.sql}`);
        const result = await client.query(`FETCH FORWARD ${maxRows + 1} FROM agent_cursor`);
        const truncated = result.rows.length > maxRows;
        const rows = truncated ? result.rows.slice(0, maxRows) : result.rows;
        return {
          columns: (result.fields ?? []).map((field) => field.name),
          rows,
          rowCount: rows.length,
          truncated,
          ...(truncated ? { note: `more than ${maxRows} rows matched; only the first ${maxRows} are shown` } : {}),
        };
      } finally {
        if (open) await client.query("ROLLBACK").catch(() => {});
        await client.release();
      }
    },
  });
}
