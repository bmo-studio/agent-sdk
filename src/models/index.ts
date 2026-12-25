import type { Secrets } from "../ports.js";
import { claude, CLAUDE_EFFORTS, DEFAULT_CLAUDE_EFFORT, DEFAULT_CLAUDE_MODEL, listClaudeModels, type ClaudeEffort } from "./claude/index.js";
import { listOpenAiModels, openai, OPENAI_EFFORTS, type OpenAiEffort } from "./openai/index.js";
import { providerMessage, redactKey, withTimeout } from "./provider-message.js";
import type { ListedModel, ModelChoice, ModelClient, SwitchableModel } from "./types.js";

export const MODEL_PROVIDERS = ["openai", "claude"] as const;
export type ModelProvider = (typeof MODEL_PROVIDERS)[number];

export const MODEL_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
/** One effort scale for every provider; each maps it to its nearest own value. */
export type ModelEffort = (typeof MODEL_EFFORTS)[number];

/** Which model to use, as plain data: a Worker switches provider by changing this or its vars. */
export interface ModelConfig {
  provider: ModelProvider;
  /** The provider's model id. Claude defaults to `claude-opus-5-5`; OpenAI needs one. */
  model?: string;
  effort?: ModelEffort;
  /** The secret holding the API key, for `modelFromConfig`. Defaults: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`. */
  apiKeySecret?: string;
  baseURL?: string;
}

/** The vars that override a `ModelConfig`, so a deployment can switch model without a code change. */
export const MODEL_VARS = {
  provider: "MODEL_PROVIDER",
  model: "MODEL_NAME",
  effort: "MODEL_EFFORT",
  apiKeySecret: "MODEL_API_KEY_SECRET",
} as const;

interface ClientOptions {
  apiKey: string;
  model: string;
  effort: string | null;
  baseURL?: string;
  fetch?: typeof fetch;
  retries?: number;
}

interface Provider {
  name: string;
  keySecret: string;
  defaultModel?: string;
  /** The provider's own values, in order. */
  efforts: readonly string[];
  /** What a deployment's `ModelEffort` becomes. */
  effortFor: Record<ModelEffort, string>;
  /** What a deployment without an effort sends. */
  defaultEffort: string | null;
  client(options: ClientOptions): ModelClient;
  list(options: Pick<ClientOptions, "apiKey" | "baseURL" | "fetch">): Promise<ListedModel[]>;
}

const PROVIDERS: Record<ModelProvider, Provider> = {
  openai: {
    name: "OpenAI",
    keySecret: "OPENAI_API_KEY",
    efforts: OPENAI_EFFORTS,
    effortFor: { minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
    defaultEffort: null,
    client: ({ effort, ...options }) => openai({ ...options, effort: effort as OpenAiEffort | null }),
    list: listOpenAiModels,
  },
  claude: {
    name: "Anthropic",
    keySecret: "ANTHROPIC_API_KEY",
    defaultModel: DEFAULT_CLAUDE_MODEL,
    efforts: CLAUDE_EFFORTS,
    effortFor: { minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
    defaultEffort: DEFAULT_CLAUDE_EFFORT,
    client: ({ effort, ...options }) => claude({ ...options, effort: effort as ClaudeEffort | null }),
    list: (options) => listClaudeModels({ ...options, retries: 0 }),
  },
};

const CHECK_TIMEOUT_MS = 45_000;
const LIST_TIMEOUT_MS = 15_000;

function oneOf<T extends string>(values: readonly T[], value: string, what: string): T {
  if ((values as readonly string[]).includes(value)) return value as T;
  throw new Error(`unknown ${what} "${value}"; expected one of ${values.join(", ")}`);
}

/**
 * The `ModelConfig` with any `MODEL_*` var set in `secrets` laid over it. When `MODEL_PROVIDER` names
 * another provider than `config`, only the config's effort carries over: its model, key secret and
 * base URL belong to the other provider.
 */
export function resolveModelConfig(secrets: Secrets, config?: Partial<ModelConfig>): ModelConfig {
  const varProvider = secrets.get(MODEL_VARS.provider);
  const provider = varProvider || config?.provider;
  if (!provider) throw new Error(`no model provider: set ${MODEL_VARS.provider} or pass a model config`);
  const base: Partial<ModelConfig> = !varProvider || varProvider === config?.provider ? (config ?? {}) : { effort: config?.effort };
  const model = secrets.get(MODEL_VARS.model) || base.model;
  const effort = secrets.get(MODEL_VARS.effort) || base.effort;
  const apiKeySecret = secrets.get(MODEL_VARS.apiKeySecret) || base.apiKeySecret;
  return {
    provider: oneOf(MODEL_PROVIDERS, provider, "model provider"),
    ...(model ? { model } : {}),
    ...(effort ? { effort: oneOf(MODEL_EFFORTS, effort, "model effort") } : {}),
    ...(apiKeySecret ? { apiKeySecret } : {}),
    ...(base.baseURL ? { baseURL: base.baseURL } : {}),
  };
}

/** A failed run is logged and audited, and a provider may quote part of a refused key. */
function withoutKey(error: unknown, key: string): unknown {
  const text = String(error);
  const safe = redactKey(text, key);
  return safe === text ? error : new Error(safe);
}

function deploymentChoice(config: ModelConfig): ModelChoice {
  const provider = PROVIDERS[config.provider];
  const model = config.model ?? provider.defaultModel;
  if (!model) throw new Error(`the ${config.provider} provider needs a model: set ${MODEL_VARS.model} or config.model`);
  return { provider: config.provider, model, effort: config.effort ? provider.effortFor[config.effort] : provider.defaultEffort };
}

/** The base URL belongs to the config's own provider only. */
const baseOf = (config: ModelConfig, provider: string) => (provider === config.provider && config.baseURL ? { baseURL: config.baseURL } : {});

function build(config: ModelConfig, { provider, model, effort }: ModelChoice, options: Pick<ClientOptions, "apiKey" | "fetch" | "retries">): ModelClient {
  return PROVIDERS[oneOf(MODEL_PROVIDERS, provider, "model provider")].client({ ...options, ...baseOf(config, provider), model, effort });
}

function guarded(client: ModelClient, key: string): ModelClient {
  return { ...client, complete: (request) => client.complete(request).catch((error: unknown) => Promise.reject(withoutKey(error, key))) };
}

/** Builds the `ModelClient` a config names, reading its API key from `secrets`. */
export function modelFromConfig(secrets: Secrets, config?: Partial<ModelConfig>, options: { fetch?: typeof fetch } = {}): ModelClient {
  const resolved = resolveModelConfig(secrets, config);
  const choice = deploymentChoice(resolved);
  const apiKey = secrets.require(resolved.apiKeySecret ?? PROVIDERS[resolved.provider].keySecret);
  return guarded(build(resolved, choice, { ...options, apiKey }), apiKey);
}

/**
 * The model a config names, which people can change in the admin UI to any model of a provider they entered a key for.
 * Keys come from there only: of `secrets`, just the `MODEL_*` vars are read, and `apiKeySecret` is not used.
 */
export function switchableModel(secrets: Secrets, config?: Partial<ModelConfig>, options: { fetch?: typeof fetch } = {}): SwitchableModel {
  const resolved = resolveModelConfig(secrets, config);
  const deployment = deploymentChoice(resolved);
  const doFetch: typeof fetch = options.fetch ?? ((input, init) => fetch(input, init));

  async function showing<T>(id: ModelProvider, key: string, action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      // No `cause`: the provider's own error can quote the key.
      // eslint-disable-next-line preserve-caught-error
      throw new Error(providerMessage(error, PROVIDERS[id].name, key));
    }
  }

  return {
    deployment,
    providers: () => MODEL_PROVIDERS.map((id) => ({ id, name: PROVIDERS[id].name, efforts: [...PROVIDERS[id].efforts] })),
    client: (choice, apiKey) => guarded(build(resolved, choice, { apiKey, fetch: doFetch }), apiKey),
    check: async (choice, apiKey) =>
      showing(oneOf(MODEL_PROVIDERS, choice.provider, "model provider"), apiKey, async () => {
        await build(resolved, choice, { apiKey, fetch: withTimeout(doFetch, CHECK_TIMEOUT_MS), retries: 0 }).complete({
          system: "This is a connection test.",
          messages: [{ role: "user", content: [{ type: "text", text: "Reply with OK." }] }],
          tools: [{ name: "ping", description: "Does nothing. Do not call it.", inputSchema: { type: "object", properties: {} } }],
          maxTokens: 256,
        });
      }),
    list: async (provider, apiKey) => {
      const id = oneOf(MODEL_PROVIDERS, provider, "model provider");
      return showing(id, apiKey, () => PROVIDERS[id].list({ apiKey, ...baseOf(resolved, id), fetch: withTimeout(doFetch, LIST_TIMEOUT_MS) }));
    },
  };
}

export { claude, DEFAULT_CLAUDE_MODEL, type ClaudeEffort, type ClaudeOptions } from "./claude/index.js";
export { openai, type OpenAiEffort, type OpenAiOptions } from "./openai/index.js";
