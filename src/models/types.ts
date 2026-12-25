export type JsonSchema = Record<string, unknown>;

export interface ModelToolSpec {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

export type UserPart =
  | { type: "text"; text: string }
  | { type: "image"; url: string }
  | { type: "tool_result"; toolCallId: string; content: string; isError?: boolean };

export type AssistantPart =
  | { type: "text"; text: string }
  | { type: "tool_call"; id: string; name: string; input: unknown };

export type ModelMessage =
  | { role: "user"; content: UserPart[] }
  /** `raw` is the provider's own content, replayed unchanged so thinking blocks stay valid. */
  | { role: "assistant"; content: AssistantPart[]; raw?: unknown };

export interface ModelRequest {
  system: string;
  messages: ModelMessage[];
  tools: ModelToolSpec[];
  maxTokens: number;
  /** Takes the answer's text as it arrives. A client that cannot stream may ignore it: the response holds all of it. */
  onText?: (text: string) => void;
  /** Stops the call. */
  signal?: AbortSignal;
}

export type StopReason = "end" | "tool_calls" | "max_tokens" | "refusal" | "other";

export interface ModelResponse {
  content: AssistantPart[];
  raw?: unknown;
  stop: StopReason;
  usage: { inputTokens: number; outputTokens: number };
}

/** The one thing the runtime needs from a model provider. */
export interface ModelClient {
  readonly id: string;
  /** The provider behind it, for the audit log. */
  readonly provider?: string;
  complete(request: ModelRequest): Promise<ModelResponse>;
}

/** A model of one provider, with that provider's own effort value; `null` sends none, so the model's default applies. */
export interface ModelChoice {
  provider: string;
  model: string;
  effort: string | null;
}

export interface ModelProviderInfo {
  id: string;
  name: string;
  /** The name of the secret that holds the API key. */
  keySecret: string;
  /** Whether that secret is set. */
  connected: boolean;
  /** Every effort value the provider knows; a model may take fewer. */
  efforts: string[];
}

export interface ListedModel {
  id: string;
  /** The effort values the provider lists for this model; `null` when it lists none for any model. */
  efforts: string[] | null;
}

/** A model that can be changed while the agent runs. It holds the API keys, so nothing it returns contains one. */
export interface SwitchableModel {
  /** The model of the deployment's config and vars. */
  readonly deployment: ModelChoice;
  providers(): ModelProviderInfo[];
  /** Throws when the provider's key secret is not set. */
  client(choice: ModelChoice): ModelClient;
  /** Sends the model one short request with a tool; throws a message fit to show when it does not work. */
  check(choice: ModelChoice): Promise<void>;
  /** The provider's models that suit an agent, newest first; throws a message fit to show. */
  list(provider: string): Promise<ListedModel[]>;
}
