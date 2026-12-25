import { chunks, css, fonts, html, js } from "./assets.generated.js";

export interface AdminUiOptions {
  /** Path the UI is served under. Default "/admin". */
  basePath?: string;
  /** Where the UI finds the admin API on the same origin. Default "/api/v1". */
  apiBasePath?: string;
}

/** Handles a request under `basePath`, or returns undefined for any other path. */
export type AdminUi = (request: Request) => Response | undefined;

const HEADERS = {
  "cache-control": "no-cache",
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; font-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

const FONTS: Record<string, string> = fonts;
const CHUNKS: Record<string, string> = chunks;
const IMMUTABLE = "public, max-age=31536000, immutable";

const escapeAttribute = (text: string) => text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/**
 * The admin UI for `createAdminApi`: a static page that asks for the admin token and calls the API with it.
 * It holds no data of its own, so it is served without a token.
 */
export function createAdminUi(options: AdminUiOptions = {}): AdminUi {
  const base = (options.basePath ?? "/admin").replace(/\/$/, "");
  const api = (options.apiBasePath ?? "/api/v1").replace(/\/$/, "");
  const files: Record<string, [type: string, body: string]> = {
    "/": ["text/html", html.replace("{{apiBase}}", () => escapeAttribute(api))],
    "/app.js": ["text/javascript", js],
    "/app.css": ["text/css", css],
  };
  return (request) => {
    const { pathname } = new URL(request.url);
    if (pathname !== base && !pathname.startsWith(`${base}/`)) return undefined;
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: { ...HEADERS, allow: "GET, HEAD" } });
    // The page loads its files by relative path, so it needs the trailing slash.
    if (pathname === base) return new Response(null, { status: 308, headers: { ...HEADERS, location: `${base}/` } });
    const asset = pathname.slice(base.length + 1);
    if (Object.hasOwn(CHUNKS, asset)) {
      const body = request.method === "HEAD" ? null : CHUNKS[asset]!;
      return new Response(body, { headers: { ...HEADERS, "cache-control": IMMUTABLE, "content-type": "text/javascript; charset=utf-8" } });
    }
    if (Object.hasOwn(FONTS, asset)) {
      const body = request.method === "HEAD" ? null : Uint8Array.from(atob(FONTS[asset]!), (char) => char.charCodeAt(0));
      return new Response(body, { headers: { ...HEADERS, "cache-control": IMMUTABLE, "content-type": "font/woff2" } });
    }
    const file = Object.hasOwn(files, pathname.slice(base.length)) ? files[pathname.slice(base.length)] : undefined;
    if (!file) return new Response("Not found", { status: 404, headers: HEADERS });
    return new Response(request.method === "HEAD" ? null : file[1], { headers: { ...HEADERS, "content-type": `${file[0]}; charset=utf-8` } });
  };
}
