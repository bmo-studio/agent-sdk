import { Container } from "@cloudflare/containers";

/**
 * A base class for an MCP server in a Cloudflare Container, such as
 * `docker.gitea.com/gitea-mcp-server` in HTTP mode. It has no route of its own: the Worker reaches
 * it only through its Durable Object binding, listed under `bindings.services`. Internet access is
 * off; a subclass lists the hosts its server needs in `allowedHosts` and sets `envVars`.
 */
export class McpContainer<Env = unknown> extends Container<Env> {
  override defaultPort = 8080;
  override sleepAfter: string | number = "15m";
  override enableInternet = false;
}
