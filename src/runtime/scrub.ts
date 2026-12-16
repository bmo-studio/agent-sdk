import type { ScrubPattern } from "./define.js";

const SIGNED_URL_PARAMS = /[?&](x-amz-signature|x-amz-credential|x-goog-signature|signature|sig|se|token|access_token|expires|hm|ex|is)=/i;

export const BUILT_IN_PATTERNS: ScrubPattern[] = [
  { label: "email", pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g },
  { label: "uuid", pattern: /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g },
  { label: "id", pattern: /\b(?:0x)?[0-9a-fA-F]{24,}\b/g },
  { label: "location", pattern: /-?\b\d{1,2}\.\d{4,}\s*,\s*-?\d{1,3}\.\d{4,}\b/g },
  { label: "phone", pattern: /(?:\+|\b00)\d{1,3}(?:[\s.-]?\(?\d{1,4}\)?){2,5}\d/g },
  { label: "phone", pattern: /\b0\d{2,3}[\s.-]?\d{3}[\s.-]?\d{3,4}\b/g },
];

const URL = /https?:\/\/[^\s<>()"']+/g;

export interface Scrubber {
  (text: string): string;
}

/** Redacts personal data and secrets from text the bot is about to send. */
export function createScrubber(extra: ScrubPattern[] = []): Scrubber {
  const patterns = [...BUILT_IN_PATTERNS, ...extra].map(({ label, pattern }) => ({
    label,
    pattern: new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`),
  }));
  return (text) => {
    let out = text.replace(URL, (url) => (SIGNED_URL_PARAMS.test(url) ? "[signed link removed]" : url));
    for (const { label, pattern } of patterns) out = out.replace(pattern, `[${label} removed]`);
    return out;
  };
}
