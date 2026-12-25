import type { ChannelSession } from "../../runtime/channel.js";
import type { ConnectionState, HostComponent, HostStatus } from "../../runtime/host.js";
import { isNamespace } from "./adapters.js";
import { bindingNames, type CloudflareBindings, type HostConfig } from "./config.js";

/** What the gateway Durable Object answers. */
export interface GatewayState {
  status: ChannelSession["status"];
  failure: string | null;
  connected: boolean;
  /** When the cron last reached the gateway, in ms. */
  lastTickAt: number | null;
}

export function cloudflareComponents(config: HostConfig, bindings: CloudflareBindings = {}): HostComponent[] {
  const names = bindingNames(bindings);
  return [
    { role: "connection", provider: "Durable Object", binding: names.gateway },
    { role: "queue", provider: "Queues", binding: names.queue },
    { role: "store", provider: "D1", binding: names.db },
    { role: "clock", provider: "Cron trigger" },
    ...Object.entries(bindings.sources ?? {}).map(([name, binding]): HostComponent => ({ role: "source", provider: "Hyperdrive", name, binding })),
    ...Object.entries(bindings.services ?? {}).map(
      ([name, binding]): HostComponent => ({
        role: "service",
        provider: isNamespace(config.services[name]!) ? "Container" : "Service binding",
        name,
        binding,
      }),
    ),
  ];
}

function connectionOf({ status, connected }: GatewayState): ConnectionState {
  switch (status) {
    case "ready":
      // The object was moved or restarted and lost its socket; the next tick reconnects.
      return connected ? "connected" : "reconnecting";
    case "waiting":
      return "reconnecting";
    case "failed":
      return "failed";
    case "idle":
    case "connecting":
      return "connecting";
  }
}

export function hostStatus(state: GatewayState): HostStatus {
  return {
    connection: connectionOf(state),
    ...(state.failure ? { failure: state.failure } : {}),
    ...(state.lastTickAt === null ? {} : { lastTickAt: state.lastTickAt }),
  };
}
