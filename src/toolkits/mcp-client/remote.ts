import type { Outbound } from "../../ports.js";
import { McpError, McpSession } from "./index.js";

const TIMEOUT_MS = 10_000;
/** A tool may take longer than the calls that set the session up. */
const CALL_TIMEOUT_MS = 60_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export interface RemoteMcpOptions {
  outbound: Outbound;
  /** Every request must be to it. */
  host: string;
  url: string;
  headers: Record<string, string>;
  /** Values that must not come back out: replaced wherever the server repeats them. */
  secrets: string[];
  /** For the calls that set the session up. */
  timeoutMs?: number;
}

async function readText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new McpError("the server's answer is too large");
    }
    text += decoder.decode(value, { stream: true });
  }
}

/** An MCP client for a public HTTPS server over the Outbound port, or a private one over the Services port. */
export class RemoteMcpClient extends McpSession {
  constructor(private readonly options: RemoteMcpOptions) {
    super();
  }

  private redact(text: string): string {
    for (const secret of this.options.secrets) {
      for (const form of new Set([secret, JSON.stringify(secret).slice(1, -1)])) text = text.replaceAll(form, "[secret]");
    }
    return text;
  }

  protected async send(method: string, headers: Record<string, string>, body: string): Promise<Response> {
    const { outbound, host, url } = this.options;
    const timeout = method === "tools/call" ? CALL_TIMEOUT_MS : (this.options.timeoutMs ?? TIMEOUT_MS);
    try {
      const request = new Request(url, { method: "POST", headers: { ...this.options.headers, ...headers }, body, signal: AbortSignal.timeout(timeout) });
      const response = await outbound.fetch(host, request);
      const text = this.redact(await readText(response));
      const kept = ["content-type", "mcp-session-id"].flatMap((name) => (response.headers.has(name) ? [[name, response.headers.get(name)!] as [string, string]] : []));
      // A 204 takes no body.
      return new Response(text || null, { status: response.status, headers: kept });
    } catch (error) {
      if (error instanceof Error && error.name === "TimeoutError") throw new McpError(`${host} did not answer within ${timeout / 1000} seconds`);
      throw new McpError(this.redact(error instanceof Error ? error.message : String(error)));
    }
  }
}
