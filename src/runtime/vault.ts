/** Shorter keys are refused: the key must be random, such as from `openssl rand -base64 32`. */
export const MIN_ENCRYPTION_KEY = 32;
const IV_BYTES = 12;

/** Encrypts short texts for the store. `context` must be the same to open one, so a sealed text only works where it was made for. */
export interface Vault {
  seal(text: string, context: string[]): Promise<string>;
  open(sealed: string, context: string[]): Promise<string>;
}

const encode = (text: string) => new TextEncoder().encode(text);

/** AES-256-GCM with a key derived from `key` for one `purpose`; undefined when `key` is missing or too short. */
export function createVault(key: string | undefined, purpose: "mcp secrets" | "provider keys"): Vault | undefined {
  if (!key || key.length < MIN_ENCRYPTION_KEY) return undefined;
  const derive = async () => {
    const material = await crypto.subtle.importKey("raw", encode(key), "HKDF", false, ["deriveKey"]);
    const params = { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: encode(`agent-sdk ${purpose} v1`) };
    return crypto.subtle.deriveKey(params, material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  };
  const options = (iv: Uint8Array<ArrayBuffer>, context: string[]) => ({ name: "AES-GCM", iv, additionalData: encode(JSON.stringify(context)) });
  return {
    async seal(text, context) {
      const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
      const data = new Uint8Array(await crypto.subtle.encrypt(options(iv, context), await derive(), encode(text)));
      return btoa(String.fromCharCode(...iv, ...data));
    },
    async open(sealed, context) {
      const bytes = Uint8Array.from(atob(sealed), (char) => char.charCodeAt(0));
      const data = await crypto.subtle.decrypt(options(bytes.slice(0, IV_BYTES), context), await derive(), bytes.slice(IV_BYTES));
      return new TextDecoder().decode(data);
    },
  };
}
