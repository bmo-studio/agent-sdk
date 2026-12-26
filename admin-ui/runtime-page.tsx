import { useEffect } from "preact/hooks";
import type { ConnectionState, HostRole, RuntimeView } from "./api.js";
import { formatAgo } from "./format.js";
import { Fact, Page, Panel, Problem, type Loaded } from "./ui.js";

const POLL_MS = 15_000;
/** The clock ticks every minute; a few can be late or lost. */
const TICK_LATE_MS = 3 * 60_000;

const CONNECTIONS: Record<ConnectionState, { text: string; badge: string; hint?: string }> = {
  connected: { text: "Connected", badge: "on" },
  connecting: { text: "Connecting", badge: "running", hint: "The agent is connecting. This usually takes less than a minute." },
  reconnecting: { text: "Reconnecting", badge: "refused", hint: "The connection dropped. The agent retries by itself." },
  failed: { text: "Failed", badge: "failed" },
  unknown: { text: "Unknown", badge: "", hint: "The runtime did not say whether the agent is connected. This page checks again every 15 seconds." },
};

const ROLES: Record<HostRole, string> = {
  connection: "Chat connection",
  queue: "Job queue",
  store: "Store",
  clock: "Clock",
  source: "Data source",
  service: "Service",
};

const titled = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

function LastTick({ view }: { view: RuntimeView }) {
  if (!view.lastTickAt) return <>Not seen yet</>;
  // Both times are the host's, so a wrong clock on this computer does not matter.
  const ms = Date.parse(view.checkedAt) - Date.parse(view.lastTickAt);
  return ms > TICK_LATE_MS ? <span class="badge refused">{formatAgo(ms)}</span> : <>{formatAgo(ms)}</>;
}

const isLate = (view: RuntimeView) => view.lastTickAt !== null && Date.parse(view.checkedAt) - Date.parse(view.lastTickAt) > TICK_LATE_MS;

export function RuntimePage({ runtime }: { runtime: Loaded<RuntimeView> }) {
  const { reload } = runtime;
  useEffect(() => {
    const refresh = () => void (document.hidden || reload());
    refresh();
    const timer = setInterval(refresh, POLL_MS);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [reload]);

  const view = runtime.data;
  const host = view?.host;
  const channels = view?.channels ?? [];
  return (
    <Page title="Runtime" hint="Where this agent runs and whether its chat platforms are connected. To change it, change the deployment.">
      {runtime.error && <Problem>{runtime.error}</Problem>}
      {!view && !runtime.error && <p class="muted">Loading the runtime…</p>}
      {view && !host && <p class="muted">This agent's host does not report where it runs.</p>}
      {view && host && (
        <>
          {channels
            .filter((c) => c.connection === "failed")
            .map((c) => (
              <Problem key={c.name}>
                The agent cannot connect to {titled(c.name)}
                {c.failure ? `: ${c.failure}` : ""}. It will not retry until this is fixed and the agent is deployed again.
              </Problem>
            ))}
          {isLate(view) && <Problem>The clock has stopped. Schedules do not run, and a lost connection may not come back, until it ticks again.</Problem>}
          <Panel title={host.label}>
            <dl class="facts">
              {channels.map((c) => (
                <Fact key={c.name} label={titled(c.name)}>
                  <span class={`badge ${CONNECTIONS[c.connection].badge}`}>{CONNECTIONS[c.connection].text}</span>
                  {CONNECTIONS[c.connection].hint && <span class="hint">{CONNECTIONS[c.connection].hint}</span>}
                </Fact>
              ))}
              <Fact label="Last clock tick">
                <LastTick view={view} />
              </Fact>
            </dl>
          </Panel>
          <Panel title="Components" count={host.components.length} hint="Data sources and services are listed, not checked.">
            <table>
              <thead>
                <tr>
                  <th>Part</th>
                  <th>Runs on</th>
                  <th>Binding</th>
                </tr>
              </thead>
              <tbody>
                {host.components.map((c) => (
                  <tr key={`${c.role}:${c.name ?? ""}`}>
                    <td>
                      {ROLES[c.role]}
                      {c.name && (
                        <>
                          : <span class="code">{c.name}</span>
                        </>
                      )}
                    </td>
                    <td data-label="Runs on">{c.provider}</td>
                    <td data-label="Binding">{c.binding ? <span class="code">{c.binding}</span> : <span class="muted">—</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Panel>
        </>
      )}
    </Page>
  );
}
