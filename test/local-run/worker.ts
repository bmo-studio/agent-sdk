/**
 * A full agent for `wrangler dev`, to watch a run go on after its consumer is killed. Run it with `./run.sh`.
 *
 * Real: the runtime, D1 and the local queue, which delivers a job again when its consumer ends without acking.
 * Stand-ins: Discord (FakeDiscord, in memory), the model (a fixed script) and the kill itself. `wrangler dev`
 * enforces no memory or CPU limit, so the `crash` tool stops for good and the consumer throws without acking.
 */
import { discordChannel } from "../../src/channels/discord/index.js";
import { createWorker } from "../../src/hosts/cloudflare/index.js";
import { defineAgent, defineTool, z, type Job } from "../../src/index.js";
import type { ModelClient } from "../../src/models/types.js";
import { callTool, FakeDiscord, nextSnowflake, reply } from "../../src/testing/kit/index.js";
import { echoAgent } from "../../examples/echo/agent.js";

interface Env {
  DB: D1Database;
  JOBS: Queue<Job>;
}

let db: D1Database;
/** Ends the consumer that is running now, as a kill would: nothing more is saved and nothing is acked. */
let kill: () => void = () => {};

const record = async (tool: string, callId: string) => {
  await db.prepare("INSERT INTO local_run_calls (tool, call_id, at) VALUES (?, ?, ?)").bind(tool, callId, new Date().toISOString()).run();
  const row = await db.prepare("SELECT COUNT(*) AS n FROM local_run_calls WHERE call_id = ?").bind(callId).first<{ n: number }>();
  return row?.n ?? 0;
};

const count = defineTool({
  name: "count",
  description: "Counts a call.",
  input: z.object({}),
  approval: "auto",
  run: async (ctx) => ({ calls: await record("count", ctx.callId) }),
});

const crash = defineTool({
  name: "crash",
  description: "Kills its consumer the first time it runs, or every time.",
  input: z.object({ always: z.boolean().default(false) }),
  approval: "auto",
  run: async (ctx, input) => {
    const calls = await record("crash", ctx.callId);
    if (input.always || calls === 1) {
      kill();
      await new Promise(() => {});
    }
    return { calls };
  },
});

const agent = defineAgent({
  ...echoAgent,
  name: "local-run",
  tools: [count, crash],
  policy: { limits: { ...echoAgent.policy.limits, questionsPerHour: 100 } },
  schedules: { enabled: false, tools: [] },
});

/** Decides from the transcript alone, as a real model does, so it plays the same after a restart: count, crash, answer. */
const model: ModelClient = {
  id: "fixed-script",
  async complete(request) {
    const sent = JSON.stringify(request.messages);
    const results = sent.split('"type":"tool_result"').length - 1;
    if (results === 0) return callTool("count", {});
    if (results === 1) return callTool("crash", { always: sent.includes("always") });
    return reply("Both tools have run.");
  },
};

const discord = new FakeDiscord(agent.access.workspace);
const CHANNEL = agent.access.channels[0]!;
discord.addChannel(CHANNEL);
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => (String(input instanceof Request ? input.url : input).startsWith("https://discord.test/") ? discord.fetch(input, init) : realFetch(input, init));

const worker = createWorker(agent, { channel: discordChannel({ api: discord.api }), model: () => model, log: (line) => console.log(line) });

export class Gateway extends worker.Gateway {}

const tables = ["local_run_calls", "agent_job_holds", "agent_jobs", "agent_runs", "agent_run_events"];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/test/ask") {
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS local_run_calls (tool TEXT, call_id TEXT, at TEXT)").run();
      const text = url.searchParams.get("text") ?? "go";
      const staff = { id: nextSnowflake(), username: "staff" };
      const message = discord.post(CHANNEL, staff, `<@${discord.bot.id}> ${text}`, { member: { roles: [agent.access.roles[0]!] }, mentions: [discord.bot] });
      await env.JOBS.send({
        kind: "message",
        message: {
          id: message.id,
          channelId: CHANNEL,
          workspaceId: agent.access.workspace,
          homeChannelId: CHANNEL,
          inThread: false,
          author: { id: staff.id, name: "staff" },
          roles: [agent.access.roles[0]!],
          text,
          images: [],
          attachments: [],
        },
      });
      return Response.json({ asked: text, id: message.id });
    }
    if (url.pathname === "/test/state") {
      const state: Record<string, unknown> = { replies: discord.botMessages().map((m) => m.content) };
      for (const table of tables) {
        state[table] = await env.DB.prepare(`SELECT * FROM ${table}`).all().then((r) => r.results, () => "no such table yet");
      }
      return Response.json(state);
    }
    return worker.fetch(request, env, ctx);
  },
  async queue(batch, env, ctx) {
    db = env.DB;
    const delivery = batch.messages[0]?.attempts;
    console.log(`delivery ${delivery} starts`);
    const killed = new Promise<never>((_resolve, reject) => {
      kill = () => reject(new Error(`simulated kill on delivery ${delivery}: the consumer stops without acking`));
    });
    await Promise.race([worker.queue(batch, env, ctx), killed]);
    console.log(`delivery ${delivery} ended and was acked`);
  },
} satisfies ExportedHandler<Env, Job>;
