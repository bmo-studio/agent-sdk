import { createWorker } from "../../src/hosts/cloudflare/index.js";
import { scriptedModel, reply } from "../../src/testing/kit.js";
import { echoAgent } from "../../examples/echo/agent.js";
import type { Job } from "../../src/runtime/jobs.js";

export const model = scriptedModel();
model.push(...Array.from({ length: 20 }, () => reply("pong")));

export const worker = createWorker(echoAgent, {
  model: () => model,
  discordApi: "https://discord.test/api/v10",
  log: () => {},
});

export class Gateway extends worker.Gateway {}

export default {
  fetch: worker.fetch,
  queue: worker.queue,
  scheduled: worker.scheduled,
} satisfies ExportedHandler<unknown, Job>;
