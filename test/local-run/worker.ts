/**
 * The Cloudflare side of the kill scenarios (test/support/kill): a full agent for `wrangler dev`, driven over HTTP
 * by kill.local.ts. Run it with `npm run test:local-run`.
 *
 * Real: the runtime, D1 and the local queue, which delivers a job again when its consumer ends without acking.
 * Stand-ins: Discord (FakeDiscord, in memory), the model (a fixed script) and the kill itself. `wrangler dev`
 * enforces no memory or CPU limit, so a killed consumer throws without acking and its run never goes on.
 */
import { discordChannel } from "../../src/channels/discord/index.js";
import { createWorker } from "../../src/hosts/cloudflare/index.js";
import { d1Store } from "../../src/hosts/cloudflare/adapters.js";
import type { Job } from "../../src/index.js";
import { FakeDiscord, nextSnowflake } from "../../src/testing/kit/index.js";
import { killAgent, killLog, killModel, type KillLog } from "../support/kill/agent.js";

interface Env {
  DB: D1Database;
  JOBS: Queue<Job>;
}

let log: KillLog | undefined;
const logOn = (env: Env) => (log ??= killLog(d1Store(env.DB)));
/** Set by the consumer that is running now. */
let kill: () => void = () => {};

const agent = killAgent({
  get log() {
    return log!;
  },
  async kill() {
    kill();
    return new Promise<never>(() => {});
  },
});

const discord = new FakeDiscord(agent.access.workspace);
const CHANNEL = agent.access.channels[0]!;
discord.addChannel(CHANNEL);
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => (String(input instanceof Request ? input.url : input).startsWith("https://discord.test/") ? discord.fetch(input, init) : realFetch(input, init));

const worker = createWorker(agent, { channel: discordChannel({ api: discord.api }), model: () => killModel, log: (line) => console.log(line) });

export class Gateway extends worker.Gateway {}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/test/ask") {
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
      return Response.json({ asked: text });
    }
    if (url.pathname === "/test/state") {
      // The agent's tables are made by its first job, so until then there is no state to read.
      return logOn(env)
        .state(discord.botMessages().map((m) => m.content ?? ""))
        .then(
          (state) => Response.json(state),
          (error) => Response.json({ error: String(error) }, { status: 503 }),
        );
    }
    return worker.fetch(request, env, ctx);
  },
  async queue(batch, env, ctx) {
    await logOn(env).delivery();
    const delivery = batch.messages[0]?.attempts;
    const killed = new Promise<never>((_resolve, reject) => {
      kill = () => reject(new Error(`simulated kill on delivery ${delivery}: the consumer stops without acking`));
    });
    await Promise.race([worker.queue(batch, env, ctx), killed]);
  },
} satisfies ExportedHandler<Env, Job>;
