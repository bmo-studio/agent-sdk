import type { Secrets } from "../ports.js";
import { claude, type ClaudeOptions } from "./claude/index.js";
import { openai, type OpenAiEffort } from "./openai/index.js";
import type { ModelClient } from "./types.js";

export const MODEL_PROVIDERS = ["claude", "openai"] as const;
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

const DEFAULT_KEY_SECRET: Record<ModelProvider, string> = { claude: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY" };

const CLAUDE_EFFORT: Record<ModelEffort, NonNullable<ClaudeOptions["effort"]>> = {
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

const OPENAI_EFFORT: Record<ModelEffort, OpenAiEffort> = {
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "high",
  max: "high",
};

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

/** Builds the `ModelClient` a config names, reading its API key from `secrets`. */
export function modelFromConfig(secrets: Secrets, config?: Partial<ModelConfig>, options: { fetch?: typeof fetch } = {}): ModelClient {
  const resolved = resolveModelConfig(secrets, config);
  const apiKey = secrets.require(resolved.apiKeySecret ?? DEFAULT_KEY_SECRET[resolved.provider]);
  const common = {
    apiKey,
    ...(resolved.baseURL ? { baseURL: resolved.baseURL } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  };
  switch (resolved.provider) {
    case "claude":
      return claude({
        ...common,
        ...(resolved.model ? { model: resolved.model } : {}),
        ...(resolved.effort ? { effort: CLAUDE_EFFORT[resolved.effort] } : {}),
      });
    case "openai":
      if (!resolved.model) throw new Error(`the openai provider needs a model: set ${MODEL_VARS.model} or config.model`);
      return openai({ ...common, model: resolved.model, ...(resolved.effort ? { effort: OPENAI_EFFORT[resolved.effort] } : {}) });
  }
}

export { claude, DEFAULT_CLAUDE_MODEL, type ClaudeOptions } from "./claude/index.js";
export { openai, type OpenAiEffort, type OpenAiOptions } from "./openai/index.js";
