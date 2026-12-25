import { discordChannel } from "../../src/channels/discord/index.js";
import { createWorker } from "../../src/hosts/cloudflare/index.js";
import { scriptedModel, reply } from "../../src/testing/kit.js";
import { echoAgent } from "../../examples/echo/agent.js";
import type { Job } from "../../src/runtime/jobs.js";

export const model = scriptedModel();
model.push(...Array.from({ length: 20 }, () => reply("pong")));

export const worker = createWorker(echoAgent, {
  channel: discordChannel({ api: "https://discord.test/api/v10" }),
  model: () => model,
  api: { chat: true },
  log: () => {},
});

export class Gateway extends worker.Gateway {}

export default {
  fetch: worker.fetch,
  queue: worker.queue,
  scheduled: worker.scheduled,
} satisfies ExportedHandler<unknown, Job>;
