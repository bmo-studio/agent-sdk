import type { SqlStore } from "../../src/index.js";
import { nodeSqliteStore } from "../../src/testing/index.js";

/** A store that can stop taking calls, as a consumer that died would leave it. */
export function mortalStore() {
  const sql = nodeSqliteStore();
  let dies: (statement: string) => boolean = () => false;
  let dead = false;
  const guard = (statement: string) => {
    if (dead || dies(statement)) {
      dead = true;
      throw new Error("the consumer died");
    }
  };
  const store: SqlStore = {
    run: async (statement, params) => (guard(statement), sql.run(statement, params)),
    all: async (statement, params) => (guard(statement), sql.all(statement, params)),
    exec: async (statement) => (guard(statement), sql.exec(statement)),
  };
  return {
    store,
    /** The same database with no guard, for what a test reads or writes itself. */
    sql,
    kill: () => void (dead = true),
    /** The consumer dies at the first statement that matches. */
    killAt: (match: (statement: string) => boolean) => void (dies = match),
    revive() {
      dead = false;
      dies = () => false;
    },
  };
}
