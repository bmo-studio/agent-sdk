/** Runs of digits that are not phone numbers: ids, dates and times. */
const NOT_PHONES = [
  /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi,
  /(?<![0-9a-z])[0-9a-f]{24,}(?![0-9a-z])/gi,
  /(?<!\d)\d{17,20}(?!\d)/g,
  /(?<!\d)(?:19|20)\d\d([-/.])\d{1,2}\1\d{1,2}(?!\d)/g,
  /(?<!\d)\d{1,2}([-/.])\d{1,2}\1(?:19|20)\d\d(?!\d)/g,
  /(?<!\d)\d{1,2}:\d\d(?::\d\d)?(?!\d)/g,
];

/** What people put between the digits of a phone number. */
const GAP = "[\\s().\\-\\u2010-\\u2015/]{0,3}";
const digits = (count: string) => `(?:${GAP}\\d){${count}}(?!\\d)`;

const EMAIL = /[\p{L}\p{N}._%+-]+\s?(?:@|\[at\]|\(at\))\s?[\p{L}\p{N}-]+(?:\s?(?:\.|\[dot\]|\(dot\))\s?[\p{L}\p{N}-]+)+/giu;
const PHONES = [
  new RegExp(`\\+${digits("8,15")}`, "g"),
  // Vietnamese numbers: 0, 84 or 0084, then the number. The digit after the prefix is never 0, which leaves "10.000.000.000" alone.
  new RegExp(`(?<!\\d)(?:0084|84)${GAP}[1-9]${digits("8,9")}`, "g"),
  new RegExp(`(?<!\\d)0${GAP}[1-9]${digits("8,9")}`, "g"),
  // A Vietnamese mobile number without its 0.
  /(?<!\d)[35789]\d{8}(?!\d)/g,
  /(?<!\d)\(?\d{3}\)?[\s.-]\d{3}[.-]\d{4}(?!\d)/g,
];

/** Folds full-width characters and drops invisible ones, so that neither hides a number or an address. */
const plain = (text: string) => text.normalize("NFKC").replace(/\p{Cf}/gu, "");

/** Replaces emails and phone numbers, as far as patterns can find them. */
export function redactContacts(text: string): string {
  const ids: string[] = [];
  // Private-use characters keep each id's place while phone numbers are looked for.
  let rest = plain(text).replace(/[\uE000-\uF8FF]/g, "").replace(EMAIL, "[email]");
  for (const pattern of NOT_PHONES) rest = rest.replace(pattern, (id) => `\uE000${String.fromCharCode(0xe100 + (ids.push(id) - 1))}`);
  for (const pattern of PHONES) rest = rest.replace(pattern, "[phone]");
  return rest.replace(/\uE000(.)/g, (_, index: string) => ids[index.charCodeAt(0) - 0xe100] ?? "");
}

export const hasContacts = (text: string): boolean => redactContacts(text) !== plain(text).replace(/[\uE000-\uF8FF]/g, "");
