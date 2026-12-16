import type { Job } from "../../runtime/jobs.js";
import { secretsFrom, type Secrets } from "../../ports.js";

/** The names of the Worker's bindings. Defaults in parentheses. */
export interface CloudflareBindings {
  /** D1 database for the agent's store ("DB"). */
  db?: string;
  /** Queue producer for jobs ("JOBS"). */
  queue?: string;
  /** Durable Object namespace of the gateway ("GATEWAY"). */
  gateway?: string;
  /** Secret holding the Discord bot token ("DISCORD_BOT_TOKEN"). */
  discordToken?: string;
  /** Secret holding the Anthropic API key ("ANTHROPIC_API_KEY"). */
  anthropicKey?: string;
  /** SqlSource name -> Hyperdrive binding name. */
  sources?: Record<string, string>;
  /** Services name -> service binding or Durable Object (Container) namespace binding name. */
  services?: Record<string, string>;
  /** Secrets that tools may read, by name. Nothing else of the environment reaches a tool. */
  secrets?: string[];
}

type ServiceBinding = Fetcher | DurableObjectNamespace;

/** Everything the host takes from the environment, read once, in one typed object. */
export interface HostConfig {
  discordToken: string;
  anthropicKey: string;
  db: D1Database;
  queue: Queue<Job>;
  gateway: DurableObjectNamespace;
  sources: Record<string, string>;
  services: Record<string, ServiceBinding>;
  secrets: Secrets;
}

function binding<T>(env: Record<string, unknown>, name: string, what: string): T {
  const value = env[name];
  if (value === undefined || value === null || value === "") throw new Error(`missing ${what} binding ${name}`);
  return value as T;
}

export function hostConfig(env: unknown, names: CloudflareBindings = {}): HostConfig {
  const e = env as Record<string, unknown>;
  const sources: Record<string, string> = {};
  for (const [name, bindingName] of Object.entries(names.sources ?? {})) {
    sources[name] = binding<Hyperdrive>(e, bindingName, "Hyperdrive").connectionString;
  }
  const services: Record<string, ServiceBinding> = {};
  for (const [name, bindingName] of Object.entries(names.services ?? {})) services[name] = binding<ServiceBinding>(e, bindingName, "service");
  const secrets: Record<string, string> = {};
  for (const name of names.secrets ?? []) secrets[name] = binding<string>(e, name, "secret");
  return {
    discordToken: binding<string>(e, names.discordToken ?? "DISCORD_BOT_TOKEN", "secret"),
    anthropicKey: binding<string>(e, names.anthropicKey ?? "ANTHROPIC_API_KEY", "secret"),
    db: binding<D1Database>(e, names.db ?? "DB", "D1"),
    queue: binding<Queue<Job>>(e, names.queue ?? "JOBS", "queue"),
    gateway: binding<DurableObjectNamespace>(e, names.gateway ?? "GATEWAY", "Durable Object"),
    sources,
    services,
    secrets: secretsFrom(secrets),
  };
}
