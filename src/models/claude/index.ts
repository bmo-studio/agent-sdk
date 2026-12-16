import Anthropic from "@anthropic-ai/sdk";
import type { AssistantPart, ModelClient, ModelMessage, ModelRequest, ModelResponse, StopReason } from "../types.js";

export interface ClaudeOptions {
  apiKey: string;
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  /** Server-side refusal fallbacks ("default" routing). On by default; set false to turn off. */
  fallbacks?: boolean;
  baseURL?: string;
  fetch?: typeof fetch;
}

export const DEFAULT_CLAUDE_MODEL = "claude-opus-5-5";
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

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

/** Claude behind the `ModelClient` interface: adaptive thinking, prompt caching, streaming. */
export function claude(options: ClaudeOptions): ModelClient {
  const client = new Anthropic({
    apiKey: options.apiKey,
    ...(options.baseURL ? { baseURL: options.baseURL } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  const model = options.model ?? DEFAULT_CLAUDE_MODEL;
  const fallbacks = options.fallbacks ?? true;

  return {
    id: model,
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
        output_config: { effort: options.effort ?? "medium" },
        cache_control: { type: "ephemeral" },
        ...(fallbacks ? { betas: [FALLBACK_BETA], fallbacks: "default" as const } : {}),
      });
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
