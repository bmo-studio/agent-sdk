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
  /** SqlSource name -> Hyperdrive binding name. */
  sources?: Record<string, string>;
  /** Services name -> service binding or Durable Object (Container) namespace binding name. */
  services?: Record<string, string>;
  /** Secrets that tools may read, by name. Nothing else of the environment reaches a tool. */
  secrets?: string[];
  /** Durable Object namespace of the eval runner ("EVALS"). Needed only with `evals`. */
  evals?: string;
  /** Version metadata binding, recorded with each eval run when there is one ("CF_VERSION_METADATA"). */
  version?: string;
}

/** What evals take from the environment. It never throws: an agent must keep answering when only its evals are set up wrong. */
export interface EvalHostConfig {
  namespace: DurableObjectNamespace | undefined;
  versions: Record<string, string>;
  /** Why no run can start; null when nothing is missing. */
  problem: string | null;
}

export function evalConfig(env: unknown, names: CloudflareBindings): EvalHostConfig {
  const e = env as Record<string, unknown>;
  const namespaceName = names.evals ?? "EVALS";
  const namespace = e[namespaceName] as DurableObjectNamespace | undefined;
  const version = e[names.version ?? "CF_VERSION_METADATA"] as { id?: string; tag?: string } | undefined;
  return {
    namespace,
    versions: { ...(version?.id ? { worker: version.id } : {}), ...(version?.tag ? { workerTag: version.tag } : {}) },
    problem: namespace ? null : `missing Durable Object binding ${namespaceName}`,
  };
}

type ServiceBinding = Fetcher | DurableObjectNamespace;

/** Everything the host takes from the environment, read once, in one typed object. */
export interface HostConfig {
  /** Every string variable and secret of the environment, for the channel and model only. */
  hostSecrets: Secrets;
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

/** The agent's own bindings, with the defaults filled in. */
export const bindingNames = (names: CloudflareBindings) => ({
  db: names.db ?? "DB",
  queue: names.queue ?? "JOBS",
  gateway: names.gateway ?? "GATEWAY",
});

export function hostConfig(env: unknown, names: CloudflareBindings = {}): HostConfig {
  const e = env as Record<string, unknown>;
  const own = bindingNames(names);
  const sources: Record<string, string> = {};
  for (const [name, bindingName] of Object.entries(names.sources ?? {})) {
    sources[name] = binding<Hyperdrive>(e, bindingName, "Hyperdrive").connectionString;
  }
  const services: Record<string, ServiceBinding> = {};
  for (const [name, bindingName] of Object.entries(names.services ?? {})) services[name] = binding<ServiceBinding>(e, bindingName, "service");
  const secrets: Record<string, string> = {};
  for (const name of names.secrets ?? []) secrets[name] = binding<string>(e, name, "secret");
  const strings = Object.fromEntries(Object.entries(e).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  return {
    hostSecrets: secretsFrom(strings),
    db: binding<D1Database>(e, own.db, "D1"),
    queue: binding<Queue<Job>>(e, own.queue, "queue"),
    gateway: binding<DurableObjectNamespace>(e, own.gateway, "Durable Object"),
    sources,
    services,
    secrets: secretsFrom(secrets),
  };
}
