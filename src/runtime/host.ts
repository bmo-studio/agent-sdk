import type { Scheduler } from "../ports.js";

/** What a component does for the agent. `source` and `service` are the named ones that tools use. */
export type HostRole = "connection" | "queue" | "store" | "clock" | "source" | "service";

export interface HostComponent {
  role: HostRole;
  /** What it runs on, as people know it: "Durable Object", "SQLite". */
  provider: string;
  /** The name the agent's code uses for a source or a service. */
  name?: string;
  /** What the host's configuration calls it, such as a binding. Never a secret, address or account id. */
  binding?: string;
}

export type ConnectionState = "connected" | "connecting" | "reconnecting" | "failed" | "unknown";

export interface ChannelStatus {
  connection: ConnectionState;
  /** Why the connection failed for good, in words for people. */
  failure?: string;
}

export interface HostChannel {
  /** The channel's name, such as "discord". */
  name: string;
  /** Reads the state without changing it: it must not connect, or start a stopped service. */
  status(): Promise<ChannelStatus>;
}

/** Where the agent runs. A host describes itself, so nothing outside `src/hosts/` knows the platforms. */
export interface Host {
  /** Stable id of the host implementation, such as "cloudflare". */
  kind: string;
  /** For people: "Cloudflare Workers", "VPS". */
  label: string;
  /** The chat platforms it connects to. */
  channels: HostChannel[];
  components: HostComponent[];
  /** When the host's clock last fired, in ms. Like a channel's status, it only reads. */
  lastTickAt(): Promise<number | undefined>;
}

/** What the REST API serves. */
export interface RuntimeView {
  /** Null when the host does not describe itself. */
  host: { kind: string; label: string; components: HostComponent[] } | null;
  channels: { name: string; connection: ConnectionState; failure: string | null }[];
  lastTickAt: string | null;
  /** The host's time of this answer, to compare `lastTickAt` with. */
  checkedAt: string;
}

export interface HostService {
  get(): Promise<RuntimeView>;
}

export const HOST_STATUS_TIMEOUT_MS = 3000;

async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

export function createHostService(deps: { host?: Host | undefined; clock: Scheduler; log: (line: string) => void }): HostService {
  const { host, clock, log } = deps;

  /** One slow or failing answer must not hide the others. */
  async function read<T>(what: string, work: () => Promise<T>): Promise<T | undefined> {
    try {
      return await within(HOST_STATUS_TIMEOUT_MS, work());
    } catch (error) {
      log(`${what} is unknown: ${String(error)}`);
      return undefined;
    }
  }

  return {
    async get() {
      const [lastTickAt, channels] = await Promise.all([
        host && read("the host's last tick", () => host.lastTickAt()),
        Promise.all(
          (host?.channels ?? []).map(async ({ name, status }) => {
            const { connection, failure } = (await read(`the status of ${name}`, status)) ?? { connection: "unknown" as const };
            return { name, connection, failure: failure ?? null };
          }),
        ),
      ]);
      return {
        host: host
          ? {
              kind: host.kind,
              label: host.label,
              // Field by field, so nothing else a host keeps on a component is served.
              components: host.components.map(({ role, provider, name, binding }) => ({
                role,
                provider,
                ...(name ? { name } : {}),
                ...(binding ? { binding } : {}),
              })),
            }
          : null,
        channels,
        lastTickAt: lastTickAt === undefined ? null : new Date(lastTickAt).toISOString(),
        checkedAt: new Date(clock.now()).toISOString(),
      };
    },
  };
}
