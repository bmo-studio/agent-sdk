/** Keeps @everyone and @here from reading as pings even where a client ignores allowed_mentions. */
export function defuseMentions(text: string): string {
  return text.replace(/@(everyone|here)\b/g, "@​$1");
}

/** Splits text into parts of at most `max` characters, at line breaks where it can. */
export function chunks(text: string, max: number): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max / 2) cut = rest.lastIndexOf(" ", max);
    if (cut < max / 2) cut = max;
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts.length ? parts : ["…"];
}

export function threadName(text: string, fallback = "Question"): string {
  const line = text.split("\n").find((l) => l.trim())?.trim() || fallback;
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

export function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(bytes, (b) => b.toString(36).padStart(2, "0")).join("").slice(0, 16);
}
