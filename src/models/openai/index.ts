import type { AssistantPart, ModelClient, ModelMessage, ModelRequest, ModelResponse, StopReason } from "../types.js";

export type OpenAiEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh";

export interface OpenAiOptions {
  apiKey: string;
  model: string;
  /** Sent as `reasoning_effort`; left out when unset, so the model's own default applies. */
  effort?: OpenAiEffort;
  baseURL?: string;
  fetch?: typeof fetch;
  /** Retries after a 429 or 5xx. Default 2. */
  retries?: number;
  /** First retry delay; it doubles each time. Default 1000 ms. */
  retryDelayMs?: number;
}

export const OPENAI_BASE_URL = "https://api.openai.com/v1";

type ChatPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

type ChatToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: ChatPart[] }
  | { role: "assistant"; content: string | null; tool_calls?: ChatToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export interface ChatCompletion {
  choices: {
    finish_reason: string | null;
    message: { content: string | null; refusal?: string | null; tool_calls?: ChatToolCall[] };
  }[];
  usage?: { prompt_tokens: number; completion_tokens: number };
}

/** Chat Completions wants tool results as `tool` messages right after the call, before the user's next words. */
export function toChatMessages(system: string, messages: ModelMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [{ role: "system", content: system }];
  for (const message of messages) {
    if (message.role === "assistant") {
      const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
      const calls = message.content.flatMap((part): ChatToolCall[] =>
        part.type === "tool_call"
          ? [{ id: part.id, type: "function", function: { name: part.name, arguments: JSON.stringify(part.input ?? {}) } }]
          : [],
      );
      out.push({ role: "assistant", content: text || (calls.length ? null : ""), ...(calls.length ? { tool_calls: calls } : {}) });
      continue;
    }
    const parts: ChatPart[] = [];
    for (const part of message.content) {
      if (part.type === "tool_result") {
        out.push({ role: "tool", tool_call_id: part.toolCallId, content: part.isError ? `Error: ${part.content}` : part.content });
      } else if (part.type === "text") {
        parts.push({ type: "text", text: part.text });
      } else {
        parts.push({ type: "image_url", image_url: { url: part.url } });
      }
    }
    if (parts.length) out.push({ role: "user", content: parts });
  }
  return out;
}

function stopReason(choice: ChatCompletion["choices"][number]): StopReason {
  if (choice.message.refusal) return "refusal";
  switch (choice.finish_reason) {
    case "stop":
      return choice.message.tool_calls?.length ? "tool_calls" : "end";
    case "tool_calls":
      return "tool_calls";
    case "length":
      return "max_tokens";
    case "content_filter":
      return "refusal";
    default:
      return "other";
  }
}

function parseArguments(text: string): unknown {
  try {
    return JSON.parse(text || "{}");
  } catch {
    return { _unparsed_arguments: text };
  }
}

export function fromChatCompletion(completion: ChatCompletion): ModelResponse {
  const choice = completion.choices[0];
  if (!choice) throw new Error("OpenAI returned no choices");
  const content: AssistantPart[] = [];
  if (choice.message.content) content.push({ type: "text", text: choice.message.content });
  for (const call of choice.message.tool_calls ?? []) {
    content.push({ type: "tool_call", id: call.id, name: call.function.name, input: parseArguments(call.function.arguments) });
  }
  return {
    content,
    stop: stopReason(choice),
    usage: { inputTokens: completion.usage?.prompt_tokens ?? 0, outputTokens: completion.usage?.completion_tokens ?? 0 },
  };
}

/** An OpenAI model behind the `ModelClient` interface, over the Chat Completions API with `fetch`. */
export function openai(options: OpenAiOptions): ModelClient {
  const doFetch = options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const url = `${(options.baseURL ?? OPENAI_BASE_URL).replace(/\/+$/, "")}/chat/completions`;
  const retries = options.retries ?? 2;
  const delay = options.retryDelayMs ?? 1000;

  return {
    id: options.model,
    async complete(request: ModelRequest): Promise<ModelResponse> {
      const body = JSON.stringify({
        model: options.model,
        messages: toChatMessages(request.system, request.messages),
        max_completion_tokens: request.maxTokens,
        ...(options.effort ? { reasoning_effort: options.effort } : {}),
        ...(request.tools.length
          ? {
              tools: request.tools.map((tool) => ({
                type: "function",
                function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
              })),
            }
          : {}),
      });
      for (let attempt = 0; ; attempt++) {
        const response = await doFetch(url, {
          method: "POST",
          headers: { authorization: `Bearer ${options.apiKey}`, "content-type": "application/json" },
          body,
        });
        if (response.ok) return fromChatCompletion((await response.json()) as ChatCompletion);
        const retryable = response.status === 429 || response.status >= 500;
        if (!retryable || attempt >= retries) {
          const detail = (await response.text()).slice(0, 500);
          throw new Error(`OpenAI ${response.status}: ${detail}`);
        }
        await response.body?.cancel();
        await new Promise((resolve) => setTimeout(resolve, delay * 2 ** attempt));
      }
    },
  };
}
