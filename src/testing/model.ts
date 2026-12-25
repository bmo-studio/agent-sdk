import type { AssistantPart, ModelClient, ModelRequest, ModelResponse } from "../models/types.js";

export type ScriptStep = ModelResponse | ((request: ModelRequest) => ModelResponse | Promise<ModelResponse>);

let callIds = 0;

export function reply(text: string, usage = { inputTokens: 100, outputTokens: 20 }): ModelResponse {
  return { content: [{ type: "text", text }], stop: "end", usage };
}

export function callTool(name: string, input: unknown, text?: string, usage = { inputTokens: 100, outputTokens: 20 }): ModelResponse {
  const content: AssistantPart[] = [];
  if (text) content.push({ type: "text", text });
  content.push({ type: "tool_call", id: `call_${++callIds}`, name, input });
  return { content, stop: "tool_calls", usage };
}

export interface ScriptedModel extends ModelClient {
  readonly requests: ModelRequest[];
  /** Steps still unplayed. */
  readonly remaining: number;
  push(...steps: ScriptStep[]): void;
}

/** A model that plays back scripted responses and records every request it gets. */
export function scriptedModel(...steps: ScriptStep[]): ScriptedModel {
  const queue = [...steps];
  const requests: ModelRequest[] = [];
  return {
    id: "scripted",
    requests,
    get remaining() {
      return queue.length;
    },
    push: (...more) => void queue.push(...more),
    async complete(request) {
      const { onText: _onText, signal: _signal, ...sent } = request;
      requests.push(structuredClone(sent));
      const step = queue.shift();
      if (!step) throw new Error("the scripted model has no more responses");
      return typeof step === "function" ? step(request) : step;
    },
  };
}

/** The text of the last tool result the model was given. */
export function lastToolResult(request: ModelRequest | undefined): string | undefined {
  const last = request?.messages.at(-1);
  if (!last || last.role !== "user") return undefined;
  const part = last.content.find((p) => p.type === "tool_result");
  return part?.type === "tool_result" ? part.content : undefined;
}
