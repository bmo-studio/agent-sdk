import { z } from "zod";
import type { ListedModel, ModelChoice, ModelClient, ModelProviderInfo, SwitchableModel } from "../models/types.js";
import type { Scheduler } from "../ports.js";
import type { AgentStore, AuditKind, ProviderKey } from "../store-sql/index.js";
import { parseInput } from "./input.js";
import { ScheduleError } from "./schedule-service.js";
import { createVault, MIN_ENCRYPTION_KEY } from "./vault.js";

const HISTORY_MAX = 50;
const LIST_TTL_MS = 3600_000;

const modelInput = z
  .object({
    /** The new model; `null` goes back to the deployment's. */
    choice: z
      .object({
        provider: z.string().min(1).max(64),
        model: z
          .string()
          .trim()
          .max(128)
          .regex(/^[\w.:/@-]+$/, "not a model id"),
        effort: z.string().min(1).max(32).nullable().default(null),
      })
      .strict()
      .nullable(),
    /** The version this change started from, so that it cannot overwrite someone else's. */
    version: z.number().int().min(0),
  })
  .strict();

const keyInput = z
  .object({
    key: z
      .string()
      .trim()
      .regex(/^[\x21-\x7e]*$/, "a key is one line of plain characters without spaces")
      .min(8, "a key has at least 8 characters")
      .max(512, "a key has at most 512 characters"),
  })
  .strict();

export type ProviderKeyInput = z.input<typeof keyInput>;

export interface ProviderView extends ModelProviderInfo {
  /** Whether there is a key that can be used. */
  connected: boolean;
  /** The key entered in the admin UI; its value is never returned. */
  savedKey: {
    savedAt: string;
    savedBy: string;
    /** False once the secret that encrypted it has changed: the key has to be entered again. */
    readable: boolean;
  } | null;
}

export type ModelInput = z.input<typeof modelInput>;

export interface ModelView {
  /** The model in use. `provider` is null only for a client of the host's own that does not name one. */
  provider: string | null;
  model: string;
  /** The provider's own value; null sends none, so the model's default applies. */
  effort: string | null;
  /** 0 until the model is first changed. */
  version: number;
  isDefault: boolean;
  /** False when the host builds the model client in code. */
  editable: boolean;
  /** The model from the deployment's config and vars; null when `editable` is false. */
  deployment: ModelChoice | null;
  providers: ProviderView[];
  /** Whether a provider's key can be saved here: the agent needs something to encrypt it with. */
  canSaveKeys: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface ModelOptionsView {
  providers: (ProviderView & {
    /** Newest first. The model in use is always here, even when the provider does not list it. */
    models: ListedModel[];
    /** When the provider was last asked; null if it never answered. */
    listedAt: string | null;
    /** Why the last request failed. */
    error: string | null;
  })[];
}

export interface ModelVersionView {
  version: number;
  /** `null` for a return to the deployment's model. */
  choice: ModelChoice | null;
  createdAt: string;
  createdBy: string;
}

export interface ModelService {
  /** The client for one run. A run keeps it for all its steps, as a provider's raw content is only valid there. */
  current(): Promise<ModelClient>;
  /** The client for another model than the one in use, with its provider's saved key. A client built in code is always itself. */
  client(choice: ModelChoice): Promise<ModelClient>;
  get(): Promise<ModelView>;
  update(input: unknown, actor: string): Promise<ModelView>;
  /** The models to choose from, kept for an hour unless `refresh`. */
  options(refresh?: boolean): Promise<ModelOptionsView>;
  /** Saved changes, newest first. */
  history(): Promise<ModelVersionView[]>;
  /** Saves a provider's API key, encrypted, once the provider accepts it. */
  saveKey(provider: string, input: unknown, actor: string): Promise<ModelView>;
  /** Deletes a saved key; refused while its provider is in use. */
  removeKey(provider: string, actor: string): Promise<ModelView>;
}

export interface ModelServiceDeps {
  model: ModelClient | SwitchableModel;
  store: AgentStore;
  clock: Scheduler;
  agent: string;
  /** What saved keys may be encrypted with, best first: the first encrypts, and any that fits decrypts. */
  encryptionKeys: (string | undefined)[];
  audit(kind: AuditKind, actorId: string | null, channelId: string | null, data: Record<string, unknown>): Promise<void>;
}

const iso = (ms: number) => new Date(ms).toISOString();

export function createModelService(deps: ModelServiceDeps): ModelService {
  return "deployment" in deps.model ? switchable(deps.model, deps) : fixed(deps.model);
}

function fixed(client: ModelClient): ModelService {
  const refuse = async () => {
    throw new ScheduleError("conflict", "this agent's model is fixed in its code");
  };
  return {
    current: async () => client,
    client: async () => client,
    get: async () => ({
      provider: client.provider ?? null,
      model: client.id,
      effort: null,
      version: 0,
      isDefault: true,
      editable: false,
      deployment: null,
      providers: [],
      canSaveKeys: false,
      updatedAt: null,
      updatedBy: null,
    }),
    update: refuse,
    saveKey: refuse,
    removeKey: refuse,
    options: async () => ({ providers: [] }),
    history: async () => [],
  };
}

function switchable(source: SwitchableModel, { store, clock, audit, agent, encryptionKeys }: ModelServiceDeps): ModelService {
  /** `sealed` is the saved key a list was made with, as another isolate may have changed it since. */
  const lists = new Map<string, { models: ListedModel[]; at: number; sealed: string | undefined }>();
  const vaults = encryptionKeys.flatMap((key) => createVault(key, "provider keys") ?? []);
  const context = (provider: string) => [agent, provider];

  async function openKey(row: ProviderKey): Promise<string | undefined> {
    for (const vault of vaults) {
      const key = await vault.open(row.sealed, context(row.provider)).catch(() => undefined);
      if (key !== undefined) return key;
    }
    return undefined;
  }

  interface Connection {
    view: ProviderView;
    /** The saved key; undefined when there is none or it cannot be decrypted. */
    key: string | undefined;
    sealed: string | undefined;
  }
  /** Read from the store every time, so a change applies in every isolate. */
  async function connections(): Promise<Connection[]> {
    const rows = await store.providerKeys();
    return Promise.all(
      source.providers().map(async (provider) => {
        const row = rows.find((r) => r.provider === provider.id);
        const key = row && (await openKey(row));
        return {
          view: {
            ...provider,
            connected: key !== undefined,
            savedKey: row ? { savedAt: iso(row.createdAt), savedBy: row.createdBy, readable: key !== undefined } : null,
          },
          key,
          sealed: key === undefined ? undefined : row!.sealed,
        };
      }),
    );
  }
  async function connectionOf(id: string): Promise<Connection> {
    const found = (await connections()).find(({ view }) => view.id === id);
    if (!found) throw new ScheduleError("not_found", "no such provider");
    return found;
  }

  async function view(): Promise<ModelView> {
    const saved = await store.latestModel();
    return {
      ...(saved?.choice ?? source.deployment),
      version: saved?.version ?? 0,
      isDefault: !saved?.choice,
      editable: true,
      deployment: source.deployment,
      providers: (await connections()).map((c) => c.view),
      canSaveKeys: vaults.length > 0,
      updatedAt: saved ? iso(saved.createdAt) : null,
      updatedBy: saved?.createdBy ?? null,
    };
  }

  async function parse(input: unknown): Promise<z.output<typeof modelInput> & { key: string }> {
    const parsed = parseInput(modelInput, input);
    const { choice } = parsed;
    const connection = (await connections()).find(({ view }) => view.id === (choice ?? source.deployment).provider);
    const provider = connection?.view;
    if (!provider) throw new ScheduleError("invalid", "the request is not valid", { "choice.provider": "unknown provider" });
    if (choice?.effort && !provider.efforts.includes(choice.effort)) {
      throw new ScheduleError("invalid", "the request is not valid", { "choice.effort": `use one of ${provider.efforts.join(", ")}, or null` });
    }
    if (connection.key === undefined) {
      throw new ScheduleError("invalid", `${provider.name} has no API key; enter one on the Model page`, { "choice.provider": "no API key" });
    }
    return { ...parsed, key: connection.key };
  }

  const changed = () => new ScheduleError("conflict", "the model was changed after you opened it");

  async function listed({ view: provider, key, sealed }: Connection, inUse: ModelChoice, refresh: boolean): Promise<ModelOptionsView["providers"][number]> {
    let error: string | null = null;
    let list = lists.get(provider.id);
    if (list?.sealed !== sealed || key === undefined) list = undefined;
    if (key !== undefined && (refresh || !list || clock.now() - list.at >= LIST_TTL_MS)) {
      try {
        list = { models: await source.list(provider.id, key), at: clock.now(), sealed };
        lists.set(provider.id, list);
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
      }
    }
    const models = list?.models ?? [];
    const missing = inUse.provider === provider.id && !models.some(({ id }) => id === inUse.model);
    return {
      ...provider,
      models: missing ? [{ id: inUse.model, efforts: null }, ...models] : models,
      listedAt: list ? iso(list.at) : null,
      error,
    };
  }

  async function client(choice: ModelChoice): Promise<ModelClient> {
    const { view: provider, key } = await connectionOf(choice.provider);
    if (key === undefined) {
      throw new Error(provider.savedKey ? `the saved ${provider.name} key cannot be decrypted; enter it again on the admin UI's Model page` : `no ${provider.name} API key; enter one on the admin UI's Model page`);
    }
    return source.client(choice, key);
  }

  return {
    client,
    current: async () => client((await store.latestModel())?.choice ?? source.deployment),
    async get() {
      await store.migrate();
      return view();
    },
    async update(input, actor) {
      await store.migrate();
      const { choice, version, key } = await parse(input);
      const before = await store.latestModel();
      if ((before?.version ?? 0) !== version) throw changed();
      if (choice) {
        try {
          await source.check(choice, key);
        } catch (error) {
          throw new ScheduleError("check_failed", error instanceof Error ? error.message : String(error));
        }
      }
      if (!(await store.saveModel({ choice, createdAt: clock.now(), createdBy: actor }, version))) throw changed();
      await audit("model_change", actor, null, {
        version: version + 1,
        change: choice ? "edited" : "deployment",
        ...(choice ?? source.deployment),
        from: before?.choice ?? source.deployment,
      });
      return view();
    },
    async options(refresh = false) {
      await store.migrate();
      const inUse = (await store.latestModel())?.choice ?? source.deployment;
      return { providers: await Promise.all((await connections()).map((connection) => listed(connection, inUse, refresh))) };
    },
    async history() {
      await store.migrate();
      return (await store.models(HISTORY_MAX)).map(({ version, choice, createdAt, createdBy }) => ({ version, choice, createdAt: iso(createdAt), createdBy }));
    },
    async saveKey(id, input, actor) {
      await store.migrate();
      const { view: provider } = await connectionOf(id);
      const [vault] = vaults;
      if (!vault) throw new ScheduleError("conflict", `this agent has nothing to encrypt a key with; set an encryption key of at least ${MIN_ENCRYPTION_KEY} random characters`);
      const { key } = parseInput(keyInput, input);
      let models: ListedModel[];
      try {
        models = await source.list(id, key);
      } catch (error) {
        throw new ScheduleError("check_failed", error instanceof Error ? error.message : String(error));
      }
      const sealed = await vault.seal(key, context(id));
      await store.saveProviderKey({ provider: id, sealed, createdAt: clock.now(), createdBy: actor });
      lists.set(id, { models, at: clock.now(), sealed });
      await audit("provider_key_change", actor, null, { provider: id, change: provider.savedKey ? "replaced" : "saved" });
      return view();
    },
    async removeKey(id, actor) {
      await store.migrate();
      const { view: provider } = await connectionOf(id);
      if (!provider.savedKey) throw new ScheduleError("not_found", `${provider.name} has no saved key`);
      const inUse = (await store.latestModel())?.choice ?? source.deployment;
      if (inUse.provider === id) {
        throw new ScheduleError("conflict", `${provider.name} is in use, so its key cannot be removed; choose a model of another provider first, or replace the key`);
      }
      await store.deleteProviderKey(id);
      await audit("provider_key_change", actor, null, { provider: id, change: "removed" });
      return view();
    },
  };
}
