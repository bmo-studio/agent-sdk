/**
 * The agent of the kill scenarios, with nothing of a host in it: it runs in Node and in a Worker alike.
 * A host's driver gives it two things: where calls are written down, and how the running consumer dies.
 */
import { echoAgent } from "../../../examples/echo/agent.js";
import { defineAgent, defineTool, z, type SqlStore } from "../../../src/index.js";
import type { ModelClient } from "../../../src/models/types.js";
import { callTool, reply } from "../../../src/testing/kit/index.js";

/** What a question left behind once the queue has nothing more to deliver for it. */
export interface KillState {
  /** The bot's messages, oldest first. */
  replies: string[];
  /** Every time a tool ran, oldest first. */
  calls: { tool: string; callId: string }[];
  /** How many times the queue delivered the job. */
  deliveries: number;
  /** The status of each job. */
  jobs: string[];
  /** Rows a finished job must not leave. */
  left: { holds: number; runs: number; steps: number };
}

/** Writes down tool calls and deliveries in the host's store, so they outlive the consumer that made them. */
export function killLog(store: SqlStore) {
  const ready = store.exec("CREATE TABLE IF NOT EXISTS kill_test_log (id INTEGER PRIMARY KEY AUTOINCREMENT, tool TEXT NOT NULL, call_id TEXT NOT NULL)");
  const count = async (sql: string, params: string[] = []) => Number((await store.all<{ n: number }>(sql, params))[0]?.n ?? 0);
  const add = async (tool: string, callId: string) => {
    await ready;
    await store.run("INSERT INTO kill_test_log (tool, call_id) VALUES (?, ?)", [tool, callId]);
  };
  return {
    /** Records a call, and says how many times this call has run so far. */
    async call(tool: string, callId: string) {
      await add(tool, callId);
      return count("SELECT COUNT(*) AS n FROM kill_test_log WHERE call_id = ?", [callId]);
    },
    delivery: () => add("", ""),
    async state(replies: string[]): Promise<KillState> {
      await ready;
      const calls = await store.all<{ tool: string; callId: string }>("SELECT tool, call_id AS callId FROM kill_test_log WHERE tool <> '' ORDER BY id");
      return {
        replies,
        calls: calls.map(({ tool, callId }) => ({ tool, callId })),
        deliveries: await count("SELECT COUNT(*) AS n FROM kill_test_log WHERE tool = ''"),
        jobs: (await store.all<{ status: string }>("SELECT status FROM agent_jobs ORDER BY created_at")).map((row) => row.status),
        left: {
          holds: await count("SELECT COUNT(*) AS n FROM agent_job_holds"),
          runs: await count("SELECT COUNT(*) AS n FROM agent_runs"),
          steps: await count("SELECT COUNT(*) AS n FROM agent_run_events"),
        },
      };
    },
  };
}

export type KillLog = ReturnType<typeof killLog>;

export interface KillHost {
  log: KillLog;
  /** Ends the consumer that is running now, as a kill would: nothing more is saved, nothing is acked, and it never returns. */
  kill(): Promise<never>;
}

/** An agent with two tools: `count` only counts, `crash` kills its consumer the first time it runs, or every time. */
export function killAgent(host: KillHost) {
  const count = defineTool({
    name: "count",
    description: "Counts a call.",
    input: z.object({}),
    approval: "auto",
    run: async (ctx) => ({ calls: await host.log.call("count", ctx.callId) }),
  });
  const crash = defineTool({
    name: "crash",
    description: "Kills its consumer the first time it runs, or every time.",
    input: z.object({ always: z.boolean().default(false) }),
    approval: "auto",
    run: async (ctx, input) => {
      const calls = await host.log.call("crash", ctx.callId);
      if (input.always || calls === 1) await host.kill();
      return { calls };
    },
  });
  return defineAgent({
    ...echoAgent,
    name: "kill-test",
    tools: [count, crash],
    schedules: { enabled: false, tools: [] },
  });
}

/** Decides from the transcript alone, as a real model does, so it plays the same after a restart: count, crash, answer. */
export const killModel: ModelClient = {
  id: "fixed-script",
  async complete(request) {
    const sent = JSON.stringify(request.messages);
    const results = sent.split('"type":"tool_result"').length - 1;
    if (results === 0) return callTool("count", {});
    if (results === 1) return callTool("crash", { always: sent.includes("always") });
    return reply("Both tools have run.");
  },
};
