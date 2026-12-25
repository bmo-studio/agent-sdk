import { useState } from "preact/hooks";
import { ApiError, type Api, type ModelInput, type ModelVersionView, type ModelView } from "./api.js";
import { effortText, formatTime } from "./format.js";
import { Logo } from "./logos.js";
import { Confirm, messageOf, Page, Panel, Problem, useLoad } from "./ui.js";

type Choice = Required<NonNullable<ModelInput["choice"]>>;
type Provider = ModelView["providers"][number];

const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

function ProviderRow(props: { provider: Provider; model: string | undefined; selected: boolean; disabled: boolean; onPick: () => void }) {
  const { provider, model, selected } = props;
  return (
    <button type="button" class="provider" aria-pressed={selected} disabled={props.disabled} onClick={props.onPick}>
      <Logo provider={provider.id} />
      <span>
        <strong>{provider.name}</strong>
        <span class="hint">{!provider.connected ? (provider.savedKey ? "Needs its API key again" : "API key") : model ? `Connected · ${model}` : "Connected"}</span>
      </span>
      <span class={`pill ${model && provider.connected ? "on" : ""}`}>{!provider.connected ? "Connect" : model ? "In use" : selected ? "Selected" : "Select"}</span>
    </button>
  );
}

function KeyForm(props: { provider: Provider; action: string; onSave: (key: string) => Promise<void>; onCancel?: () => void }) {
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const { name } = props.provider;
  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await props.onSave(key);
    } catch (e) {
      const refused = e instanceof ApiError && e.code === "check_failed";
      setError(refused ? `The key was not saved. ${sentence(e.message)}` : sentence((e instanceof ApiError && e.fields.key) || messageOf(e)));
      setBusy(false);
    }
  };
  return (
    <form
      class="key-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy) void submit();
      }}
    >
      <label>
        API key
        <input type="password" autocomplete="off" required readOnly={busy} value={key} aria-invalid={Boolean(error)} onInput={(e) => setKey(e.currentTarget.value)} />
        <span class="hint">Stored encrypted and sent only to {name}. Nobody can read it back.</span>
      </label>
      {error && <Problem>{error}</Problem>}
      <div class="buttons">
        <button type="submit" class="primary" disabled={!key.trim() || busy}>
          {busy ? "Checking…" : props.action}
        </button>
        {props.onCancel && !busy && (
          <button type="button" onClick={props.onCancel}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

function SavedKey(props: { provider: Provider; inUse: boolean; onSave: (key: string) => Promise<void>; onRemove: () => Promise<void> }) {
  const [step, setStep] = useState<"replace" | "remove">();
  const { name, savedKey } = props.provider;
  if (!savedKey) return null;
  return (
    <Panel
      title={`${name} API key`}
      hint={`Saved ${formatTime(savedKey.savedAt)} by ${savedKey.savedBy}.${props.inUse ? " It cannot be removed while the agent uses it." : ""}`}
      actions={
        <>
          {step !== "replace" && (
            <button type="button" onClick={() => setStep("replace")}>
              Replace
            </button>
          )}
          <button type="button" disabled={props.inUse} onClick={() => setStep("remove")}>
            Remove
          </button>
        </>
      }
    >
      {step === "replace" && (
        <div class="panel-body">
          <KeyForm
            provider={props.provider}
            action="Check and replace"
            onSave={async (key) => {
              await props.onSave(key);
              setStep(undefined);
            }}
            onCancel={() => setStep(undefined)}
          />
        </div>
      )}
      {step === "remove" && (
        <Confirm title={`Remove the ${name} key`} action="Remove" danger onClose={() => setStep(undefined)} onConfirm={props.onRemove}>
          The agent cannot use {name} until someone enters a key again. This does not revoke the key at {name}.
        </Confirm>
      )}
    </Panel>
  );
}

const Changes = (props: { versions: ModelVersionView[]; nameOf: (provider: string) => string }) => (
  <ul class="changes">
    {props.versions.map(({ version, choice, createdAt, createdBy }) => (
      <li key={version}>
        <strong>{choice ? `${props.nameOf(choice.provider)}, ${choice.model}` : "Back to the deployment's model"}</strong>
        <span class="muted">{choice && `Effort: ${effortText(choice.effort).toLowerCase()}`}</span>
        <span class="muted">
          {formatTime(createdAt)}, by {createdBy}
        </span>
      </li>
    ))}
  </ul>
);

export function ModelPage({ api }: { api: Api }) {
  const view = useLoad(api.model, "model");
  const options = useLoad(api.modelOptions, "options");
  const history = useLoad(api.modelHistory, "history");
  const [draft, setDraft] = useState<Choice>();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [done, setDone] = useState<string>();
  const [confirming, setConfirming] = useState<{ to: Choice; reset: boolean }>();

  const m = view.data;
  if (!m) return <Page title="Model">{view.error ? <Problem>{view.error}</Problem> : <p class="muted">Loading the model…</p>}</Page>;

  const { deployment } = m;
  if (!m.editable || !deployment || !m.provider) {
    return (
      <Page title="Model" hint="The model is set in the agent's code. Change it there.">
        <Panel title="In use">
          <div class="panel-body code">{m.model}</div>
        </Panel>
      </Page>
    );
  }

  const inUse: Choice = { provider: m.provider, model: m.model, effort: m.effort };
  const pick = draft ?? inUse;
  const nameOf = (id: string) => m.providers.find((p) => p.id === id)?.name ?? id;
  const provider = m.providers.find((p) => p.id === pick.provider);
  const name = nameOf(pick.provider);
  const listed = options.data?.find((p) => p.id === pick.provider);
  const models = listed?.models ?? (pick.provider === inUse.provider ? [{ id: inUse.model, efforts: null }] : []);
  const own = models.find((model) => model.id === pick.model)?.efforts;
  const levels = own ?? provider?.efforts ?? [];
  const efforts = [null, ...levels, ...(pick.effort !== null && !levels.includes(pick.effort) ? [pick.effort] : [])];
  const dirty = draft !== undefined;

  const choose = (change: Partial<Choice>) => {
    const next = { ...pick, ...change };
    const taken = models.find((model) => model.id === next.model)?.efforts;
    if (change.model && next.effort !== null && taken && !taken.includes(next.effort)) next.effort = null;
    const same = next.provider === inUse.provider && next.model === inUse.model && next.effort === inUse.effort;
    setDraft(same ? undefined : next);
    setError(undefined);
    setDone(undefined);
  };
  const reload = () => Promise.all([view.reload(), options.reload(), history.reload()]);

  const saveKey = async (key: string) => {
    await api.saveProviderKey(pick.provider, key);
    await reload();
    setError(undefined);
    setDone("Key saved.");
  };
  const removeKey = async () => {
    await api.removeProviderKey(pick.provider);
    await reload();
    if (pick.provider !== inUse.provider) setDraft({ provider: pick.provider, model: "", effort: null });
    setError(undefined);
    setDone(undefined);
  };

  const save = async (choice: Choice | null) => {
    setBusy(choice ? `Sending a short test to ${choice.model}.` : "Changing the model.");
    setError(undefined);
    setDone(undefined);
    try {
      await api.saveModel(choice, m.version);
      await reload();
      setDraft(undefined);
      setDone("Saved. The agent uses it from the next question.");
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        await reload();
        setError(
          choice
            ? "Someone else changed the model while you were choosing. What you chose is still selected. Save again to replace the model now in use."
            : "Someone else changed the model in the meantime. Check the one now in use and try again.",
        );
      } else if (e instanceof ApiError && e.code === "check_failed") {
        setError(`${nameOf(choice?.provider ?? inUse.provider)} refused the check, so nothing was changed: ${sentence(e.message)} ${inUse.model} is still in use.`);
      } else {
        setError(sentence(messageOf(e)));
      }
    }
    setBusy(undefined);
  };
  const request = (to: Choice, reset: boolean) => {
    if (to.provider === inUse.provider) void save(reset ? null : to);
    else setConfirming({ to, reset });
  };

  return (
    <Page
      title="Model"
      actions={
        !m.isDefault && (
          <button
            type="button"
            disabled={Boolean(busy)}
            onClick={() => {
              setDraft(undefined);
              request(deployment, true);
            }}
          >
            Use the deployment's model
          </button>
        )
      }
    >
      {view.error && <Problem>{view.error}</Problem>}
      <section aria-labelledby="provider">
        <h2 id="provider">Provider</h2>
        <div class="providers">
          {m.providers.map((p) => (
            <ProviderRow
              key={p.id}
              provider={p}
              model={p.id === inUse.provider ? inUse.model : undefined}
              selected={p.id === pick.provider}
              disabled={Boolean(busy)}
              onPick={() => p.id !== pick.provider && choose(p.id === inUse.provider ? inUse : { provider: p.id, model: "", effort: null })}
            />
          ))}
        </div>
      </section>

      <section class="panel" aria-label={`${name} settings`}>
        {!provider?.connected ? (
          <div class="panel-body connect">
            <h2>Connect {name}</h2>
            {provider?.savedKey && <p class="muted">The saved key can no longer be decrypted, because the secret that encrypted it has changed. Enter it again.</p>}
            {provider && m.canSaveKeys ? (
              <KeyForm key={provider.id} provider={provider} action="Check and connect" onSave={saveKey} />
            ) : (
              <p class="muted">This agent has nothing to encrypt an API key with. Give it an encryption key of at least 32 random characters first.</p>
            )}
            {error && <Problem>{error}</Problem>}
          </div>
        ) : (
          <div class="panel-body choices">
            <fieldset disabled={Boolean(busy)}>
              <legend>{name} models</legend>
              {!options.data && !options.error && <p class="hint">Loading models…</p>}
              {(listed?.error ?? options.error) && <Problem>{`${name} did not list its models: ${sentence(listed?.error ?? options.error!)}`}</Problem>}
              <div class="models">
                {models.map(({ id }) => (
                  <label key={id} class="option">
                    <input type="radio" name="model" checked={id === pick.model} onChange={() => choose({ model: id })} />
                    <span class="code">{id}</span>
                    {pick.provider === inUse.provider && id === inUse.model && <span class="in-use">In use</span>}
                  </label>
                ))}
              </div>
              {listed && !listed.error && models.length === 0 && <p class="hint">{name} lists no model for this key that the agent can use.</p>}
            </fieldset>
            <fieldset disabled={Boolean(busy)}>
              <legend>Reasoning effort</legend>
              <p class="hint">{own ? `The levels ${name} lists for the chosen model.` : `${name}'s levels. Some models refuse some of them; the check before saving catches that.`}</p>
              <div class="buttons">
                {efforts.map((effort) => (
                  <button key={effort} type="button" class="chip" aria-pressed={effort === pick.effort} onClick={() => choose({ effort })}>
                    {effortText(effort)}
                  </button>
                ))}
              </div>
            </fieldset>
            <div class="save">
              {error && <Problem>{error}</Problem>}
              <div class="buttons">
                <button type="button" class="primary" disabled={!dirty || !pick.model || Boolean(busy)} onClick={() => request(pick, false)}>
                  {busy ? "Checking…" : "Check and save"}
                </button>
                {dirty && !busy && (
                  <button type="button" onClick={() => choose(inUse)}>
                    Discard changes
                  </button>
                )}
                <span role="status" class={done ? "done" : "muted"}>
                  {busy ?? done}
                </span>
              </div>
            </div>
          </div>
        )}
      </section>

      {provider?.connected && <SavedKey key={provider.id} provider={provider} inUse={provider.id === inUse.provider} onSave={saveKey} onRemove={removeKey} />}

      {(history.error || Boolean(history.data?.length)) && (
        <Panel title="Changes">
          {history.error && <Problem>{history.error}</Problem>}
          {history.data && <Changes versions={history.data} nameOf={nameOf} />}
        </Panel>
      )}

      {confirming && (
        <Confirm
          title={`Switch to ${nameOf(confirming.to.provider)}`}
          action={confirming.reset ? "Switch" : "Check and switch"}
          onClose={() => setConfirming(undefined)}
          onConfirm={async () => void save(confirming.reset ? null : confirming.to)}
        >
          From the next question, everything the agent reads goes to {nameOf(confirming.to.provider)} ({confirming.to.model}) instead of {nameOf(inUse.provider)}: questions, thread messages, images and tool
          results.
        </Confirm>
      )}
    </Page>
  );
}
