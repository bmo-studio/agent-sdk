declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    JOBS: Queue;
    GATEWAY: DurableObjectNamespace;
    DISCORD_BOT_TOKEN: string;
    ANTHROPIC_API_KEY: string;
  }
}
