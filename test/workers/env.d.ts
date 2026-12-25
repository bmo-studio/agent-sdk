declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    JOBS: Queue;
    GATEWAY: DurableObjectNamespace;
    EVALS: DurableObjectNamespace;
    DISCORD_BOT_TOKEN: string;
    AGENT_ADMIN_TOKEN: string;
  }
}
