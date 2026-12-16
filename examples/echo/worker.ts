import { discordChannel } from "../../src/channels/discord/index.js";
import { createWorker, McpContainer } from "../../src/hosts/cloudflare/index.js";
import { claude } from "../../src/models/claude/index.js";
import type { Job } from "../../src/index.js";
import { echoAgent } from "./agent.js";

const worker = createWorker(echoAgent, {
  channel: discordChannel({ tokenSecret: "DISCORD_BOT_TOKEN" }),
  model: (secrets) => claude({ apiKey: secrets.require("ANTHROPIC_API_KEY"), model: "claude-opus-5-5", effort: "medium" }),
  bindings: {
    // Uncomment with the matching wrangler.jsonc sections:
    // sources: { app: "APP_DB" },
    // services: { gitea: "GITEA_MCP" },
    // secrets: ["GA4_SERVICE_ACCOUNT"],
  },
});

export class Gateway extends worker.Gateway {}

/** Only needed when the agent uses gitea-mcp; see the containers section of wrangler.jsonc. */
export class GiteaMcp extends McpContainer<{ GITEA_ACCESS_TOKEN: string; GITEA_HOST: string }> {
  override allowedHosts = ["gitea.example.com"];
  override entrypoint = ["/app/gitea-mcp", "-t", "http", "--port", "8080"];
  constructor(ctx: ConstructorParameters<typeof McpContainer>[0], env: { GITEA_ACCESS_TOKEN: string; GITEA_HOST: string }) {
    super(ctx, env);
    this.envVars = { GITEA_ACCESS_TOKEN: env.GITEA_ACCESS_TOKEN, GITEA_HOST: env.GITEA_HOST };
  }
}

export default {
  fetch: worker.fetch,
  queue: worker.queue,
  scheduled: worker.scheduled,
} satisfies ExportedHandler<unknown, Job>;
