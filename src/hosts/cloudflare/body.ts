/** Far above any chat platform's event. */
export const MAX_WEBHOOK_BYTES = 256 * 1024;

/** The request with its body read into memory; undefined when the body is over the limit, whatever its headers say. */
export async function boundedRequest(request: Request, max = MAX_WEBHOOK_BYTES): Promise<Request | undefined> {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  if (request.body) {
    const reader = (request.body as ReadableStream<Uint8Array<ArrayBuffer>>).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel();
        return undefined;
      }
      parts.push(value);
    }
  }
  return new Request(request.url, { method: request.method, headers: request.headers, body: new Blob(parts) });
}
