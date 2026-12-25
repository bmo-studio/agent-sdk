import Anthropic from "@anthropic-ai/sdk";
import { OpenAiError } from "./openai/index.js";

const MAX_LENGTH = 300;
/** Providers quote a refused key back, whole or with its middle starred out. */
const KEY_LIKE = /\bsk-[\w*.-]+|[\w-]*\*{3,}[\w-]*/g;

/** Removes a key from a text, and anything that looks like part of one. */
export const redactKey = (text: string, key: string): string => text.replaceAll(key, "[key]").replace(KEY_LIKE, "[key]");

/** A provider's error as people may read it: its own words, never any part of the key. */
export function providerMessage(error: unknown, provider: string, key: string): string {
  const { status, detail } = read(error);
  if (status === 401) return `${provider} does not accept the key`;
  if (isTimeout(error)) return `${provider} did not answer in time`;
  if (status === undefined && !(error instanceof Anthropic.APIError && error.apiMessage)) return `${provider} could not be reached`;
  const text = redactKey(detail, key).replace(/\s+/g, " ").trim();
  return text.slice(0, MAX_LENGTH).replace(/[.\s]+$/, "") || `HTTP ${status}`;
}

function read(error: unknown): { status: number | undefined; detail: string } {
  if (error instanceof OpenAiError) return error;
  if (error instanceof Anthropic.APIError) {
    const status = error.status as number | undefined;
    return { status, detail: error.apiMessage ?? `HTTP ${status}` };
  }
  return { status: undefined, detail: "" };
}

function isTimeout(error: unknown): boolean {
  if (error instanceof Anthropic.APIConnectionTimeoutError) return true;
  for (let cause = error; cause instanceof Error; cause = cause.cause) if (cause.name === "TimeoutError") return true;
  return false;
}

/** Any text without key-like parts, or passwords in database URLs. */
export function redactKeys(text: string): string {
  return text.replace(KEY_LIKE, "[key]").replace(/(\w+:\/\/[^\s:/@]*):[^\s@]*@/g, "$1:[password]@");
}

/** `fetch` that gives up after `ms`, on top of any signal the caller sends. */
export function withTimeout(doFetch: typeof fetch, ms: number): typeof fetch {
  return (input, init) => {
    const timeout = AbortSignal.timeout(ms);
    return doFetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
  };
}
