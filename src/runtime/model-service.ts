import { z } from "zod";
import type { ListedModel, ModelChoice, ModelClient, ModelProviderInfo, SwitchableModel } from "../models/types.js";
import type { Scheduler } from "../ports.js";
import type { AgentStore, AuditKind, ModelVersion } from "../store-sql/index.js";
import { ScheduleError } from "./schedule-service.js";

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
  providers: ModelProviderInfo[];
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface ModelOptionsView {
  providers: (ModelProviderInfo & {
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
  get(): Promise<ModelView>;
  update(input: unknown, actor: string): Promise<ModelView>;
  /** The models to choose from, kept for an hour unless `refresh`. */
  options(refresh?: boolean): Promise<ModelOptionsView>;
  /** Saved changes, newest first. */
  history(): Promise<ModelVersionView[]>;
}

export interface ModelServiceDeps {
  model: ModelClient | SwitchableModel;
  store: AgentStore;
  clock: Scheduler;
  audit(kind: AuditKind, actorId: string | null, channelId: string | null, data: Record<string, unknown>): Promise<void>;
}

const iso = (ms: number) => new Date(ms).toISOString();

export function createModelService({ model, store, clock, audit }: ModelServiceDeps): ModelService {
  return "deployment" in model ? switchable(model, store, clock, audit) : fixed(model);
}

function fixed(client: ModelClient): ModelService {
  return {
    current: async () => client,
    get: async () => ({
      provider: client.provider ?? null,
      model: client.id,
      effort: null,
      version: 0,
      isDefault: true,
      editable: false,
      deployment: null,
      providers: [],
      updatedAt: null,
      updatedBy: null,
    }),
    update: async () => {
      throw new ScheduleError("conflict", "this agent's model is fixed in its code");
    },
    options: async () => ({ providers: [] }),
    history: async () => [],
  };
}

function switchable(source: SwitchableModel, store: AgentStore, clock: Scheduler, audit: ModelServiceDeps["audit"]): ModelService {
  const lists = new Map<string, { models: ListedModel[]; at: number }>();

  function view(saved: ModelVersion | undefined): ModelView {
    return {
      ...(saved?.choice ?? source.deployment),
      version: saved?.version ?? 0,
      isDefault: !saved?.choice,
      editable: true,
      deployment: source.deployment,
      providers: source.providers(),
      updatedAt: saved ? iso(saved.createdAt) : null,
      updatedBy: saved?.createdBy ?? null,
    };
  }

  function parse(input: unknown): z.output<typeof modelInput> {
    const parsed = modelInput.safeParse(input);
    if (!parsed.success) {
      const fields = Object.fromEntries(parsed.error.issues.map((issue) => [issue.path.join(".") || "body", issue.message]));
      throw new ScheduleError("invalid", "the request is not valid", fields);
    }
    const { choice } = parsed.data;
    const provider = source.providers().find(({ id }) => id === (choice ?? source.deployment).provider);
    if (!provider) throw new ScheduleError("invalid", "the request is not valid", { "choice.provider": "unknown provider" });
    if (choice?.effort && !provider.efforts.includes(choice.effort)) {
      throw new ScheduleError("invalid", "the request is not valid", { "choice.effort": `use one of ${provider.efforts.join(", ")}, or null` });
    }
    if (!provider.connected) {
      throw new ScheduleError("invalid", `${provider.name} has no API key; set the secret ${provider.keySecret}`, { "choice.provider": "no API key" });
    }
    return parsed.data;
  }

  const changed = () => new ScheduleError("conflict", "the model was changed after you opened it");

  async function listed(provider: ModelProviderInfo, inUse: ModelChoice, refresh: boolean): Promise<ModelOptionsView["providers"][number]> {
    let error: string | null = null;
    let list = lists.get(provider.id);
    if (provider.connected && (refresh || !list || clock.now() - list.at >= LIST_TTL_MS)) {
      try {
        list = { models: await source.list(provider.id), at: clock.now() };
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

  return {
    async current() {
      return source.client((await store.latestModel())?.choice ?? source.deployment);
    },
    async get() {
      await store.migrate();
      return view(await store.latestModel());
    },
    async update(input, actor) {
      const { choice, version } = parse(input);
      await store.migrate();
      const before = await store.latestModel();
      if ((before?.version ?? 0) !== version) throw changed();
      if (choice) {
        try {
          await source.check(choice);
        } catch (error) {
          throw new ScheduleError("check_failed", error instanceof Error ? error.message : String(error));
        }
      }
      if (!(await store.saveModel({ choice, createdAt: clock.now(), createdBy: actor }, version))) throw changed();
      const saved = await store.latestModel();
      await audit("model_change", actor, null, {
        version: version + 1,
        change: choice ? "edited" : "deployment",
        ...(choice ?? source.deployment),
        from: before?.choice ?? source.deployment,
      });
      return view(saved);
    },
    async options(refresh = false) {
      await store.migrate();
      const inUse = (await store.latestModel())?.choice ?? source.deployment;
      return { providers: await Promise.all(source.providers().map((provider) => listed(provider, inUse, refresh))) };
    },
    async history() {
      await store.migrate();
      return (await store.models(HISTORY_MAX)).map(({ version, choice, createdAt, createdBy }) => ({ version, choice, createdAt: iso(createdAt), createdBy }));
    },
  };
}
