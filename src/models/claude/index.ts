import Anthropic from "@anthropic-ai/sdk";
import type { AssistantPart, ListedModel, ModelClient, ModelMessage, ModelRequest, ModelResponse, StopReason } from "../types.js";

export const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type ClaudeEffort = (typeof CLAUDE_EFFORTS)[number];

export interface ClaudeOptions {
  apiKey: string;
  model?: string;
  /** Default "medium"; `null` sends none, so the model's own default applies. */
  effort?: ClaudeEffort | null;
  /** Server-side refusal fallbacks ("default" routing). On by default for the models that have them; set false to turn off. */
  fallbacks?: boolean;
  /** Retries after a 429, a 5xx or a lost connection. Default 2. */
  retries?: number;
  baseURL?: string;
  fetch?: typeof fetch;
}

export const DEFAULT_CLAUDE_MODEL = "claude-opus-5-5";
export const DEFAULT_CLAUDE_EFFORT: ClaudeEffort = "medium";
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
const NO_FALLBACK = /^claude-haiku-/;

type Block = Anthropic.Beta.Messages.BetaContentBlockParam;

function toParams(messages: ModelMessage[]): Anthropic.Beta.Messages.BetaMessageParam[] {
  return messages.map((message) => {
    if (message.role === "assistant") {
      if (message.raw !== undefined) return { role: "assistant", content: message.raw as Block[] };
      return {
        role: "assistant",
        content: message.content.map((part): Block =>
          part.type === "text"
            ? { type: "text", text: part.text }
            : { type: "tool_use", id: part.id, name: part.name, input: part.input as Record<string, unknown> },
        ),
      };
    }
    return {
      role: "user",
      content: message.content.map((part): Block => {
        switch (part.type) {
          case "text":
            return { type: "text", text: part.text };
          case "image":
            return { type: "image", source: { type: "url", url: part.url } };
          case "tool_result":
            return { type: "tool_result", tool_use_id: part.toolCallId, content: part.content, is_error: part.isError ?? false };
        }
      }),
    };
  });
}

function stopReason(reason: string | null): StopReason {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
      return "end";
    case "tool_use":
      return "tool_calls";
    case "max_tokens":
      return "max_tokens";
    case "refusal":
      return "refusal";
    default:
      return "other";
  }
}

function connect(options: Omit<ClaudeOptions, "model">): Anthropic {
  return new Anthropic({
    apiKey: options.apiKey,
    ...(options.baseURL ? { baseURL: options.baseURL } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.retries === undefined ? {} : { maxRetries: options.retries }),
  });
}

/** The models that take images and adaptive thinking, both of which `claude()` relies on. */
export async function listClaudeModels(options: Omit<ClaudeOptions, "model" | "effort" | "fallbacks">): Promise<ListedModel[]> {
  const found: { id: string; efforts: string[]; released: number }[] = [];
  for await (const { id, capabilities, lifecycle, created_at } of connect(options).models.list({ limit: 100 })) {
    if (lifecycle === "retired" || !capabilities?.image_input?.supported || !capabilities.thinking?.types?.adaptive?.supported) continue;
    const { effort } = capabilities;
    found.push({ id, efforts: CLAUDE_EFFORTS.filter((level) => effort?.[level]?.supported), released: Date.parse(created_at) || 0 });
  }
  return found.sort((a, b) => b.released - a.released).map(({ id, efforts }) => ({ id, efforts }));
}

/** Claude behind the `ModelClient` interface: adaptive thinking, prompt caching, streaming. */
export function claude(options: ClaudeOptions): ModelClient {
  const client = connect(options);
  const model = options.model ?? DEFAULT_CLAUDE_MODEL;
  const fallbacks = options.fallbacks ?? !NO_FALLBACK.test(model);
  const effort = options.effort === undefined ? DEFAULT_CLAUDE_EFFORT : options.effort;

  return {
    id: model,
    provider: "claude",
    async complete(request: ModelRequest): Promise<ModelResponse> {
      const tools = request.tools.map((tool, index) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.inputSchema as Anthropic.Beta.Messages.BetaTool.InputSchema,
        ...(index === request.tools.length - 1 ? { cache_control: { type: "ephemeral" as const } } : {}),
      }));
      const stream = client.beta.messages.stream({
        model,
        max_tokens: request.maxTokens,
        system: [{ type: "text", text: request.system, cache_control: { type: "ephemeral" } }],
        messages: toParams(request.messages),
        ...(tools.length ? { tools } : {}),
        thinking: { type: "adaptive" },
        ...(effort ? { output_config: { effort } } : {}),
        cache_control: { type: "ephemeral" },
        ...(fallbacks ? { betas: [FALLBACK_BETA], fallbacks: "default" as const } : {}),
      }, request.signal ? { signal: request.signal } : {});
      if (request.onText) stream.on("text", request.onText);
      const message = await stream.finalMessage();
      const content: AssistantPart[] = [];
      for (const block of message.content) {
        if (block.type === "text") content.push({ type: "text", text: block.text });
        else if (block.type === "tool_use") content.push({ type: "tool_call", id: block.id, name: block.name, input: block.input });
      }
      return {
        content,
        raw: message.content,
        stop: stopReason(message.stop_reason),
        usage: {
          inputTokens:
            message.usage.input_tokens + (message.usage.cache_read_input_tokens ?? 0) + (message.usage.cache_creation_input_tokens ?? 0),
          outputTokens: message.usage.output_tokens,
        },
      };
    },
  };
}
