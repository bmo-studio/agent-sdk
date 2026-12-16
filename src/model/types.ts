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
  complete(request: ModelRequest): Promise<ModelResponse>;
}
