export interface ResultLimits {
  rows: number;
  bytes: number;
}

export const DEFAULT_RESULT_LIMITS: ResultLimits = { rows: 200, bytes: 16 * 1024 };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function cutRows(value: unknown, maxRows: number): { value: unknown; dropped: number } {
  if (Array.isArray(value)) {
    return value.length > maxRows ? { value: value.slice(0, maxRows), dropped: value.length - maxRows } : { value, dropped: 0 };
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["rows", "items", "data", "results"]) {
      const list = record[key];
      if (Array.isArray(list) && list.length > maxRows) {
        return { value: { ...record, [key]: list.slice(0, maxRows) }, dropped: list.length - maxRows };
      }
    }
  }
  return { value, dropped: 0 };
}

function cutBytes(text: string, maxBytes: number): string {
  const bytes = encoder.encode(text);
  if (bytes.length <= maxBytes) return text;
  return decoder.decode(bytes.slice(0, maxBytes)).replace(/�$/, "");
}

/** Renders a tool result for the model, cut to the row and byte limits, saying what was cut. */
export function renderResult(value: unknown, limits: ResultLimits): { text: string; truncated: boolean } {
  const { value: rowsCut, dropped } = cutRows(value, limits.rows);
  let text = typeof rowsCut === "string" ? rowsCut : JSON.stringify(rowsCut ?? null);
  const notes: string[] = [];
  if (dropped) notes.push(`${dropped} more rows were cut (limit ${limits.rows})`);
  if (encoder.encode(text).length > limits.bytes) {
    text = cutBytes(text, limits.bytes);
    notes.push(`the result was cut at ${limits.bytes} bytes`);
  }
  if (notes.length) text += `\n[truncated: ${notes.join("; ")}]`;
  return { text, truncated: notes.length > 0 };
}
