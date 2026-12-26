import { useEffect, useState } from "preact/hooks";
import type { AgentInfo, Api, ScheduleView, TriggerRunView, TriggerView } from "./api.js";
import { formatDuration, formatTime, timingText } from "./format.js";
import { PromptPanel } from "./prompt-panel.js";
import { Enabled, Fact, fontFor, messageOf, Page, Panel, Problem, Status, useLoad } from "./ui.js";

const POLL_MS = 3000;

const TYPES: Record<TriggerView["on"], { type: string; when: string; runs: string }> = {
  message: {
    type: "Discord message",
    when: "Mention, reply or thread message",
    runs: "Runs when someone mentions the agent, replies to it, or writes in one of its threads.",
  },
};

interface Props {
  api: Api;
  info: AgentInfo;
  notify: (text: string) => void;
}

function Row(props: { name: string; href: string; when: string; type: string; item: TriggerView | ScheduleView; timezone?: string | null }) {
  const { name, href, when, type, item, timezone } = props;
  return (
    <tr>
      <td>
        <div class="item">
          <div>
            <a class={fontFor(name)} href={href}>
              {name}
            </a>
            <span class="hint">{when}</span>
          </div>
        </div>
      </td>
      <td data-label="Type">{type}</td>
      <td data-label="Status">
        <Enabled enabled={item.enabled} />
      </td>
      <td data-label="Last run">
        <Status status={item.lastStatus} />
        {item.lastRunAt && <span class="hint">{formatTime(item.lastRunAt, timezone)}</span>}
      </td>
    </tr>
  );
}

/** Message triggers and schedules in one table. */
export function Triggers({ api, info }: Props) {
  const triggers = useLoad(api.triggers, "triggers");
  const schedules = useLoad(api.list, "schedules");
  const error = triggers.error ?? schedules.error;
  const count = triggers.data && schedules.data && triggers.data.length + schedules.data.length;
  return (
    <Page title="Triggers" hint={`What makes the agent run: a Discord message or a set time. Each trigger has its own instructions and tools.${info.memory.enabled ? " Memory is shared." : ""}`}>
      {error && <Problem>{error}</Problem>}
      {triggers.data?.length === 0 && <p class="muted">This agent has no message trigger. It answers messages with its system prompt and all its tools.</p>}
      <Panel title="All triggers" count={count}>
        {count === undefined && !error && <p class="empty">Loading triggers…</p>}
        {count === 0 && <p class="empty">No triggers yet.</p>}
        {Boolean(triggers.data?.length || schedules.data?.length) && (
          <table>
            <thead>
              <tr>
                <th>Trigger</th>
                <th>Type</th>
                <th>Status</th>
                <th>Last run</th>
              </tr>
            </thead>
            <tbody>
              {triggers.data?.map((t) => (
                <Row key={`trigger:${t.key}`} name={t.name} href={`#/triggers/${encodeURIComponent(t.key)}`} when={TYPES[t.on].when} type={TYPES[t.on].type} item={t} />
              ))}
              {schedules.data?.map((s) => (
                <Row key={`schedule:${s.id}`} name={s.name} href={`#/schedules/${encodeURIComponent(s.id)}`} when={timingText(s)} type="Schedule" item={s} timezone={s.timezone} />
              ))}
            </tbody>
          </table>
        )}
      </Panel>
    </Page>
  );
}

const Runs = ({ runs }: { runs: TriggerRunView[] }) =>
  runs.length === 0 ? (
    <p class="empty">No runs yet.</p>
  ) : (
    <table>
      <thead>
        <tr>
          <th>Started</th>
          <th>Result</th>
          <th>Took</th>
          <th>Detail</th>
        </tr>
      </thead>
      <tbody>
        {runs.map((run) => (
          <tr key={run.id}>
            <td class="fit">{formatTime(run.startedAt)}</td>
            <td data-label="Result">
              <Status status={run.status} />
            </td>
            <td data-label="Took" class="fit">{formatDuration(run)}</td>
            <td data-label="Detail">
              <span class={`detail ${fontFor(run.detail ?? "") ?? ""}`}>{run.detail ?? "—"}</span>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );

const Tools = ({ tools }: { tools: TriggerView["tools"] }) => (tools.length ? <span class="code">{tools.map((tool) => tool.name).join(", ")}</span> : <>None</>);

export function TriggerPage({ api, info, id, notify, draft, setDraft }: Props & { id: string } & Pick<Parameters<typeof PromptPanel>[0], "draft" | "setDraft">) {
  const trigger = useLoad(() => api.trigger(id), id);
  const runs = useLoad(() => api.triggerRuns(id), id);
  const [busy, setBusy] = useState(false);
  const running = runs.data?.some((run) => run.status === "running") ?? false;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void runs.reload(), POLL_MS);
    return () => clearInterval(timer);
  }, [running]);

  const parent = { title: "Triggers", href: "#/triggers" };
  const t = trigger.data;
  if (!t) {
    return (
      <Page title="Trigger" parent={parent}>
        {trigger.error ? <Problem>{trigger.error}</Problem> : <p class="muted">Loading the trigger…</p>}
      </Page>
    );
  }
  const toggle = async () => {
    setBusy(true);
    try {
      await api.setTriggerEnabled(t.key, !t.enabled);
      notify(t.enabled ? "Paused. The agent is silent in these channels." : "Resumed.");
      await trigger.reload();
    } catch (error) {
      notify(messageOf(error));
    }
    setBusy(false);
  };
  const withApproval = (approval: TriggerView["tools"][number]["approval"]) => t.tools.filter((tool) => tool.approval === approval);
  const missing = withApproval(null);
  return (
    <Page
      title={t.name}
      parent={parent}
      hint={
        <>
          <Enabled enabled={t.enabled} /> {t.enabled ? TYPES[t.on].runs : "The agent does not answer in these channels."}
        </>
      }
      actions={
        <button disabled={busy} onClick={() => void toggle()}>
          {t.enabled ? "Pause" : "Resume"}
        </button>
      }
    >
      {trigger.error && <Problem>{trigger.error}</Problem>}
      <Panel title="Details" hint="Channels and tools are set in the agent's code.">
        <dl class="facts">
          <Fact label="Channels">
            {t.allChannels ? `All listed channels (${t.channels.length})` : <span class="code">{t.channels.join(", ")}</span>}
          </Fact>
          <Fact label="Tools">
            <Tools tools={withApproval("auto")} />
          </Fact>
          <Fact label="Tools that need Confirm">
            <Tools tools={withApproval("confirm")} />
          </Fact>
          {missing.length > 0 && (
            <Fact label="Tools not available now">
              <Tools tools={missing} />
            </Fact>
          )}
        </dl>
      </Panel>
      <PromptPanel
        prompt={api.prompt(t.key)}
        title="Instructions"
        hint="Added after the agent's own prompt, for this trigger only."
        applies="from the next message"
        notify={notify}
        draft={draft}
        setDraft={setDraft}
      />
      <Panel title="Runs" count={runs.data?.length} hint={`Kept for ${info.retentionDays} days.`}>
        {runs.error && <Problem>{runs.error}</Problem>}
        {runs.data ? <Runs runs={runs.data} /> : !runs.error && <p class="empty">Loading runs…</p>}
      </Panel>
    </Page>
  );
}
