import { useEffect, useState } from "preact/hooks";
import { ApiError, type AgentInfo, type Api, type ScheduleView } from "./api.js";
import { cronText, formatTime, PRESETS, TIME_ZONES } from "./format.js";
import { Dialog, messageOf, Problem } from "./ui.js";

const MAX_PROMPT = 4000;
const NO_PROMPT = "Say what the agent should do.";

interface Values {
  name: string;
  channelId: string;
  prompt: string;
  tools: string[];
  cron: string;
  timezone: string;
  quiet: boolean;
}

type Errors = Partial<Record<string, string>>;

function check(values: Values): Errors {
  const errors: Errors = {};
  if (!values.name) errors.name = "Give the schedule a name.";
  if (!values.channelId) errors.channelId = "Choose a channel.";
  if (!values.tools.length) errors.tools = "Choose at least one tool.";
  if (!values.cron) errors.cron = "Say when it runs.";
  if (!values.prompt) errors.prompt = NO_PROMPT;
  return errors;
}

const same = (a: unknown, b: unknown) =>
  Array.isArray(a) && Array.isArray(b) ? [...a].sort().join() === [...b].sort().join() : a === b;

function changed(values: Values, schedule: ScheduleView): Partial<Values> {
  return Object.fromEntries(Object.entries(values).filter(([key, value]) => !same(value, schedule[key as keyof Values])));
}

const FieldError = ({ id, error }: { id: string; error?: string | undefined }) =>
  error ? (
    <span class="problem" id={`${id}-error`} role="alert">
      {error}
    </span>
  ) : null;

function usePreview(api: Api, cron: string, timezone: string) {
  const [preview, setPreview] = useState<{ runs?: string[]; error?: string }>({});
  useEffect(() => {
    if (!cron) return setPreview({});
    let stale = false;
    const timer = setTimeout(() => {
      api.preview(cron, timezone).then(
        (runs) => !stale && setPreview({ runs }),
        (error: unknown) => !stale && setPreview({ error: (error instanceof ApiError && (error.fields.cron ?? error.fields.timezone)) || messageOf(error) }),
      );
    }, 300);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [cron, timezone]);
  return preview;
}

function PromptField(props: { value: string; rows: number; error?: string | undefined; onInput: (value: string) => void }) {
  return (
    <label>
      What the agent should do
      <textarea
        id="prompt"
        aria-invalid={Boolean(props.error)}
        aria-describedby={props.error ? "prompt-error" : undefined}
        rows={props.rows}
        maxLength={MAX_PROMPT}
        value={props.value}
        onInput={(e) => props.onInput(e.currentTarget.value)}
      />
      <span class="hint">
        {props.value.length} of {MAX_PROMPT} characters
      </span>
      <FieldError id="prompt" error={props.error} />
    </label>
  );
}

/** The one field of a code schedule that can change here. */
export function CodePromptForm(props: { api: Api; schedule: ScheduleView; onSaved: () => void; onClose: () => void }) {
  const [prompt, setPrompt] = useState(props.schedule.prompt);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const submit = async (event: Event) => {
    event.preventDefault();
    if (!prompt.trim()) return setError(NO_PROMPT);
    setBusy(true);
    try {
      await props.api.update(props.schedule.id, { prompt: prompt.trim() });
      props.onSaved();
    } catch (e) {
      setError((e instanceof ApiError && e.fields.prompt) || messageOf(e));
      setBusy(false);
    }
  };
  return (
    <Dialog title="Edit prompt" onClose={props.onClose}>
      <form noValidate onSubmit={(event) => void submit(event)}>
        <PromptField
          value={prompt}
          rows={16}
          error={error}
          onInput={(value) => {
            setPrompt(value);
            setError(undefined);
          }}
        />
        <p class="hint">Your text replaces the prompt in the agent's code from the next run. Later changes to it in code are not used until you go back to it.</p>
        <div class="buttons end">
          <button type="button" onClick={props.onClose}>
            Cancel
          </button>
          <button class="primary" disabled={busy || prompt.trim() === props.schedule.prompt.trim()}>
            Save changes
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export function ScheduleForm(props: { api: Api; info: AgentInfo; schedule?: ScheduleView; onSaved: (schedule: ScheduleView) => void; onClose: () => void }) {
  const { api, schedule, info } = props;
  const settings = info.schedules;
  const [values, setValues] = useState<Values>({
    name: schedule?.name ?? "",
    channelId: schedule?.channelId ?? (info.channels.length === 1 ? info.channels[0]! : ""),
    prompt: schedule?.prompt ?? "",
    tools: schedule?.tools ?? [],
    cron: schedule?.cron ?? "0 9 * * 1",
    timezone: schedule?.timezone ?? settings.timezone,
    quiet: schedule?.quiet ?? true,
  });
  const [errors, setErrors] = useState<Errors>({});
  const [failure, setFailure] = useState<string>();
  const [busy, setBusy] = useState(false);
  const cron = values.cron.trim();
  const preview = usePreview(api, cron, values.timezone);

  const set = (change: Partial<Values>) => {
    setValues((old) => ({ ...old, ...change }));
    setErrors((old) => ({ ...old, ...Object.fromEntries(Object.keys(change).map((key) => [key, undefined])) }));
  };
  const toggleTool = (name: string) =>
    set({ tools: values.tools.includes(name) ? values.tools.filter((tool) => tool !== name) : [...values.tools, name] });

  const gap = preview.runs ? Math.min(...preview.runs.slice(1).map((run, i) => (Date.parse(run) - Date.parse(preview.runs![i]!)) / 60_000)) : Infinity;
  const tooOften = gap < settings.minIntervalMinutes ? `Runs are ${gap} minutes apart; the minimum is ${settings.minIntervalMinutes}.` : undefined;
  const removedTools = values.tools.filter((name) => !settings.tools.some((tool) => tool.name === name));
  const channels = values.channelId && !info.channels.includes(values.channelId) ? [values.channelId, ...info.channels] : info.channels;
  const zones = TIME_ZONES.includes(values.timezone) ? TIME_ZONES : [values.timezone, ...TIME_ZONES];

  const submit = async (event: Event) => {
    event.preventDefault();
    const clean = { ...values, name: values.name.trim(), prompt: values.prompt.trim(), cron };
    const problems = check(clean);
    setErrors(problems);
    setFailure(undefined);
    if (Object.keys(problems).length) return;
    setBusy(true);
    try {
      props.onSaved(schedule ? await api.update(schedule.id, changed(clean, schedule)) : await api.create(clean));
    } catch (error) {
      if (error instanceof ApiError) setErrors(error.fields);
      const onField = error instanceof ApiError && Object.keys(error.fields).length > 0;
      setFailure(onField ? "Some fields need a change." : messageOf(error));
      setBusy(false);
    }
  };
  const describe = (id: string) => ({ id, "aria-invalid": Boolean(errors[id]), "aria-describedby": errors[id] ? `${id}-error` : undefined });

  return (
    <Dialog title={schedule ? "Edit schedule" : "New schedule"} onClose={props.onClose}>
      <form noValidate onSubmit={(event) => void submit(event)}>
        <label>
          Name
          <input {...describe("name")} maxLength={100} value={values.name} onInput={(e) => set({ name: e.currentTarget.value })} />
          <FieldError id="name" error={errors.name} />
        </label>
        <PromptField value={values.prompt} rows={6} error={errors.prompt} onInput={(prompt) => set({ prompt })} />
        <fieldset>
          <legend>When it runs</legend>
          <div class="buttons">
            {PRESETS.map((preset) => (
              <button type="button" key={preset.cron} class="chip" aria-pressed={preset.cron === cron} onClick={() => set({ cron: preset.cron })}>
                {preset.label}
              </button>
            ))}
          </div>
          <div class="pair">
            <label>
              Cron (minute hour day month weekday)
              <input {...describe("cron")} class="code" spellcheck={false} value={values.cron} onInput={(e) => set({ cron: e.currentTarget.value })} />
            </label>
            <label>
              Time zone
              <select {...describe("timezone")} value={values.timezone} onChange={(e) => set({ timezone: e.currentTarget.value })}>
                {zones.map((zone) => (
                  <option key={zone}>{zone}</option>
                ))}
              </select>
            </label>
          </div>
          {cron && !preview.error && <p class="words">{cronText(cron)}</p>}
          <FieldError id="cron" error={errors.cron ?? preview.error ?? tooOften} />
          <FieldError id="timezone" error={errors.timezone} />
          {preview.runs && (
            <p class="hint">
              Next runs: {preview.runs.map((run) => formatTime(run, values.timezone)).join(" · ")}
            </p>
          )}
        </fieldset>
        <label>
          Channel
          <select {...describe("channelId")} value={values.channelId} onChange={(e) => set({ channelId: e.currentTarget.value })}>
            <option value="">Choose a channel</option>
            {channels.map((channel) => (
              <option key={channel}>{channel}</option>
            ))}
          </select>
          <FieldError id="channelId" error={errors.channelId} />
        </label>
        <fieldset {...describe("tools")}>
          <legend>Tools it may use</legend>
          {settings.tools.map((tool) => (
            <label class="check" key={tool.name}>
              <input type="checkbox" checked={values.tools.includes(tool.name)} onChange={() => toggleTool(tool.name)} />
              <span>
                <span class="code">{tool.name}</span>
                <span class="hint clamp">{tool.description}</span>
              </span>
            </label>
          ))}
          {removedTools.map((name) => (
            <label class="check" key={name}>
              <input type="checkbox" checked onChange={() => toggleTool(name)} />
              <span>
                <span class="code">{name}</span>
                <span class="hint">No longer available to schedules</span>
              </span>
            </label>
          ))}
          <FieldError id="tools" error={errors.tools} />
        </fieldset>
        <label class="check">
          <input type="checkbox" checked={values.quiet} onChange={(e) => set({ quiet: e.currentTarget.checked })} />
          <span>
            Post only when something needs attention
            <span class="hint">Otherwise every run posts its answer.</span>
          </span>
        </label>
        <p class="hint">
          Runs must be at least {settings.minIntervalMinutes} minutes apart. Schedules made here or in code share {settings.maxRunsPerDay} runs a day.
        </p>
        {failure && <Problem>{failure}</Problem>}
        <div class="buttons end">
          <button type="button" onClick={props.onClose}>
            Cancel
          </button>
          <button class="primary" disabled={busy}>
            {schedule ? "Save changes" : "Create schedule"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
