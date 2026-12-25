import type {
  AssistantPart,
  ListedModel,
  ModelClient,
  ModelMessage,
  ModelRequest,
  ModelResponse,
  StopReason,
} from "../types.js";

/** What the current models take; some take fewer. */
export const OPENAI_EFFORTS = [
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type OpenAiEffort = (typeof OPENAI_EFFORTS)[number] | "minimal";

export interface OpenAiOptions {
  apiKey: string;
  model: string;
  /** Sent as `reasoning.effort`; left out when unset, so the model's own default applies. */
  effort?: OpenAiEffort | null;
  baseURL?: string;
  fetch?: typeof fetch;
  /** Retries after a 429 or 5xx. Default 2. */
  retries?: number;
  /** First retry delay; it doubles each time. Default 1000 ms. */
  retryDelayMs?: number;
}

export const OPENAI_BASE_URL = "https://api.openai.com/v1";

type InputContent =
  | { type: "input_text"; text: string }
  | { type: "input_image"; image_url: string };

/** One item of the Responses API's `input` (and of a response's `output`, which is replayed as input). */
export type ResponseItem =
  | { type: "message"; role: "user"; content: InputContent[] }
  | {
      type: "message";
      role: "assistant";
      content: { type: "output_text"; text: string }[];
    }
  | { type: "function_call"; call_id: string; name: string; arguments: string }
  | { type: "function_call_output"; call_id: string; output: string }
  | { type: string; [key: string]: unknown };

interface OutputItem {
  type: string;
  content?: { type: string; text?: string; refusal?: string }[];
  call_id?: string;
  name?: string;
  arguments?: string;
}

export interface OpenAiResponse {
  status?: string;
  incomplete_details?: { reason?: string } | null;
  output?: OutputItem[];
  usage?: { input_tokens: number; output_tokens: number };
}

/**
 * The history as Responses API input items. An assistant turn with `raw` is replayed as the output
 * items the API returned, so its reasoning items (with their encrypted content) stay attached to the
 * function calls they led to.
 */
export function toInputItems(messages: ModelMessage[]): ResponseItem[] {
  const out: ResponseItem[] = [];
  for (const message of messages) {
    if (message.role === "assistant") {
      if (Array.isArray(message.raw)) {
        out.push(...(message.raw as ResponseItem[]));
        continue;
      }
      const text = message.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("");
      if (text)
        out.push({
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text }],
        });
      for (const part of message.content) {
        if (part.type === "tool_call") {
          out.push({
            type: "function_call",
            call_id: part.id,
            name: part.name,
            arguments: JSON.stringify(part.input ?? {}),
          });
        }
      }
      continue;
    }
    const content: InputContent[] = [];
    for (const part of message.content) {
      if (part.type === "tool_result") {
        out.push({
          type: "function_call_output",
          call_id: part.toolCallId,
          output: part.isError ? `Error: ${part.content}` : part.content,
        });
      } else if (part.type === "text") {
        content.push({ type: "input_text", text: part.text });
      } else {
        content.push({ type: "input_image", image_url: part.url });
      }
    }
    if (content.length) out.push({ type: "message", role: "user", content });
  }
  return out;
}

function parseArguments(text: string | undefined): unknown {
  try {
    return JSON.parse(text || "{}");
  } catch {
    return { _unparsed_arguments: text };
  }
}

function stopReason(
  response: OpenAiResponse,
  content: AssistantPart[],
  refused: boolean,
): StopReason {
  if (refused) return "refusal";
  if (response.status === "incomplete") {
    const reason = response.incomplete_details?.reason;
    if (reason === "max_output_tokens") return "max_tokens";
    if (reason === "content_filter") return "refusal";
    return "other";
  }
  if (content.some((part) => part.type === "tool_call")) return "tool_calls";
  return response.status === "completed" || response.status === undefined
    ? "end"
    : "other";
}

export function fromResponse(response: OpenAiResponse): ModelResponse {
  const output = response.output ?? [];
  const content: AssistantPart[] = [];
  let refused = false;
  for (const item of output) {
    if (item.type === "message") {
      for (const part of item.content ?? []) {
        if (part.type === "output_text" && part.text)
          content.push({ type: "text", text: part.text });
        if (part.type === "refusal") refused = true;
      }
    } else if (item.type === "function_call" && item.call_id && item.name) {
      content.push({
        type: "tool_call",
        id: item.call_id,
        name: item.name,
        input: parseArguments(item.arguments),
      });
    }
  }
  return {
    content,
    raw: output,
    stop: stopReason(response, content, refused),
    usage: {
      inputTokens: response.usage?.input_tokens ?? 0,
      outputTokens: response.usage?.output_tokens ?? 0,
    },
  };
}

interface StreamEvent {
  type: string;
  delta?: string;
  response?: OpenAiResponse & { error?: { message?: string } | null };
  message?: string;
}

/** Hands on the text of a streamed response and returns the whole response, which its last event holds. */
async function readStream(
  response: Response,
  onText: (text: string) => void,
): Promise<OpenAiResponse> {
  if (!response.body) throw new Error("OpenAI sent no stream");
  let buffer = "";
  const decoder = new TextDecoder();
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop()!;
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      const event = JSON.parse(data) as StreamEvent;
      if (event.type === "response.output_text.delta" && event.delta)
        onText(event.delta);
      if (
        event.response &&
        (event.type === "response.completed" ||
          event.type === "response.incomplete")
      )
        return event.response;
      if (event.type === "response.failed" || event.type === "error")
        throw new Error(
          `OpenAI failed: ${event.response?.error?.message ?? event.message ?? "unknown error"}`,
        );
    }
  }
  throw new Error("OpenAI's stream ended before the response did");
}

/** A refused request. `detail` is OpenAI's own explanation, without the HTTP status. */
export class OpenAiError extends Error {
  readonly detail: string;
  constructor(
    readonly status: number,
    body: string,
  ) {
    super(`OpenAI ${status}: ${body.slice(0, 500)}`);
    let message: unknown;
    try {
      message = (JSON.parse(body) as { error?: { message?: unknown } } | null)
        ?.error?.message;
    } catch {
      message = undefined;
    }
    this.detail =
      typeof message === "string" && message ? message : `HTTP ${status}`;
  }
}

/** `gpt-6`, `gpt-6.3-astra`: a version and at most one tier name, so no dated snapshots either. */
const GENERAL = /^gpt-\d+(\.\d+)?(-[a-z]+)?$/;
const SPECIALIZED =
  /audio|chat|codex|embed|image|instruct|live|moderation|realtime|search|speech|transcribe|translate|tts|video|vision|voice/;

function isShutDown(date: unknown, now: number): boolean {
  if (typeof date === "number") return date * 1000 <= now;
  return typeof date === "string" && Date.parse(date) <= now;
}

/**
 * The general GPT models the key can use. OpenAI lists no capabilities, so the ids alone tell which are for
 * audio, images, code, search and so on. An id of any other shape is left out until it is known to be general.
 */
export async function listOpenAiModels(
  options: Pick<OpenAiOptions, "apiKey" | "baseURL" | "fetch">,
): Promise<ListedModel[]> {
  const doFetch = options.fetch ?? ((input, init) => fetch(input, init));
  const base = (options.baseURL ?? OPENAI_BASE_URL).replace(/\/+$/, "");
  const response = await doFetch(`${base}/models`, {
    headers: { authorization: `Bearer ${options.apiKey}` },
  });
  if (!response.ok)
    throw new OpenAiError(response.status, await response.text());
  const { data } = (await response.json()) as {
    data: { id: string; created?: number; shutdown_date?: unknown }[];
  };
  const now = Date.now();
  return data
    .filter(
      ({ id, shutdown_date }) =>
        GENERAL.test(id) &&
        !SPECIALIZED.test(id) &&
        !isShutDown(shutdown_date, now),
    )
    .sort((a, b) => (b.created ?? 0) - (a.created ?? 0))
    .map(({ id }) => ({ id, efforts: null }));
}

/**
 * An OpenAI model behind the `ModelClient` interface, over the Responses API with `fetch`. Nothing
 * is stored at OpenAI (`store: false`); reasoning comes back encrypted and is replayed with the
 * history, which reasoning models need to use tools.
 */
export function openai(options: OpenAiOptions): ModelClient {
  const doFetch =
    options.fetch ??
    ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const url = `${(options.baseURL ?? OPENAI_BASE_URL).replace(/\/+$/, "")}/responses`;
  const retries = options.retries ?? 2;
  const delay = options.retryDelayMs ?? 1000;

  return {
    id: options.model,
    provider: "openai",
    async complete(request: ModelRequest): Promise<ModelResponse> {
      const body = JSON.stringify({
        model: options.model,
        instructions: request.system,
        input: toInputItems(request.messages),
        max_output_tokens: request.maxTokens,
        store: false,
        ...(request.onText ? { stream: true } : {}),
        include: ["reasoning.encrypted_content"],
        ...(options.effort ? { reasoning: { effort: options.effort } } : {}),
        ...(request.tools.length
          ? {
              tools: request.tools.map((tool) => ({
                type: "function",
                name: tool.name,
                description: tool.description,
                parameters: tool.inputSchema,
              })),
            }
          : {}),
      });
      for (let attempt = 0; ; attempt++) {
        const response = await doFetch(url, {
          method: "POST",
          headers: {
            authorization: `Bearer ${options.apiKey}`,
            "content-type": "application/json",
          },
          body,
          ...(request.signal ? { signal: request.signal } : {}),
        });
        if (response.ok && request.onText)
          return fromResponse(await readStream(response, request.onText));
        if (response.ok)
          return fromResponse((await response.json()) as OpenAiResponse);
        const retryable = response.status === 429 || response.status >= 500;
        if (!retryable || attempt >= retries) {
          throw new OpenAiError(response.status, await response.text());
        }
        await response.body?.cancel();
        await new Promise((resolve) =>
          setTimeout(resolve, delay * 2 ** attempt),
        );
      }
    },
  };
}
