import type { Secrets } from "../ports.js";
import { claude, CLAUDE_EFFORTS, DEFAULT_CLAUDE_EFFORT, DEFAULT_CLAUDE_MODEL, listClaudeModels, type ClaudeEffort } from "./claude/index.js";
import { listOpenAiModels, openai, OPENAI_EFFORTS, type OpenAiEffort } from "./openai/index.js";
import { providerMessage, withTimeout } from "./provider-message.js";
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
  /** The secret holding the API key. Defaults: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`. */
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

function deploymentChoice(config: ModelConfig): ModelChoice {
  const provider = PROVIDERS[config.provider];
  const model = config.model ?? provider.defaultModel;
  if (!model) throw new Error(`the ${config.provider} provider needs a model: set ${MODEL_VARS.model} or config.model`);
  return { provider: config.provider, model, effort: config.effort ? provider.effortFor[config.effort] : provider.defaultEffort };
}

/** Builds the `ModelClient` a config names, reading its API key from `secrets`. */
export function modelFromConfig(secrets: Secrets, config?: Partial<ModelConfig>, options: { fetch?: typeof fetch } = {}): ModelClient {
  const model = switchableModel(secrets, config, options);
  return model.client(model.deployment);
}

/**
 * The model a config names, which people can change in the admin UI to any model of a provider whose key is set.
 * The config's own provider keeps its key secret and base URL; another one uses its default secret.
 */
export function switchableModel(secrets: Secrets, config?: Partial<ModelConfig>, options: { fetch?: typeof fetch } = {}): SwitchableModel {
  const resolved = resolveModelConfig(secrets, config);
  const deployment = deploymentChoice(resolved);
  const doFetch: typeof fetch = options.fetch ?? ((input, init) => fetch(input, init));

  const keySecretOf = (id: ModelProvider) => (id === resolved.provider && resolved.apiKeySecret) || PROVIDERS[id].keySecret;
  const connection = (id: ModelProvider) => ({
    apiKey: secrets.require(keySecretOf(id)),
    ...(id === resolved.provider && resolved.baseURL ? { baseURL: resolved.baseURL } : {}),
  });
  function build({ provider, model, effort }: ModelChoice, extra: Pick<ClientOptions, "fetch" | "retries">): ModelClient {
    const id = oneOf(MODEL_PROVIDERS, provider, "model provider");
    return PROVIDERS[id].client({ ...connection(id), model, effort, ...extra });
  }
  async function showing<T>(provider: string, action: () => Promise<T>): Promise<T> {
    const id = oneOf(MODEL_PROVIDERS, provider, "model provider");
    try {
      return await action();
    } catch (error) {
      // No `cause`: the provider's own error can quote the key.
      // eslint-disable-next-line preserve-caught-error
      throw new Error(providerMessage(error, PROVIDERS[id].name, keySecretOf(id), secrets.get(keySecretOf(id))));
    }
  }

  return {
    deployment,
    providers: () =>
      MODEL_PROVIDERS.map((id) => ({
        id,
        name: PROVIDERS[id].name,
        keySecret: keySecretOf(id),
        connected: Boolean(secrets.get(keySecretOf(id))),
        efforts: [...PROVIDERS[id].efforts],
      })),
    client: (choice) => build(choice, { fetch: doFetch }),
    check: (choice) =>
      showing(choice.provider, async () => {
        await build(choice, { fetch: withTimeout(doFetch, CHECK_TIMEOUT_MS), retries: 0 }).complete({
          system: "This is a connection test.",
          messages: [{ role: "user", content: [{ type: "text", text: "Reply with OK." }] }],
          tools: [{ name: "ping", description: "Does nothing. Do not call it.", inputSchema: { type: "object", properties: {} } }],
          maxTokens: 256,
        });
      }),
    list: (provider) =>
      showing(provider, () => {
        const id = oneOf(MODEL_PROVIDERS, provider, "model provider");
        return PROVIDERS[id].list({ ...connection(id), fetch: withTimeout(doFetch, LIST_TIMEOUT_MS) });
      }),
  };
}

export { claude, DEFAULT_CLAUDE_MODEL, type ClaudeEffort, type ClaudeOptions } from "./claude/index.js";
export { openai, type OpenAiEffort, type OpenAiOptions } from "./openai/index.js";
