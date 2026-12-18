import { z } from "zod";
import { defineTool, type Tool } from "../../runtime/define.js";

export interface Ga4ReportOptions {
  name: string;
  /** The GA4 property id (digits only). */
  property: string;
  /** The name of the secret that holds the service account's JSON key. */
  credentials: string;
  description?: string;
  maxRows?: number;
  fetch?: typeof fetch;
}

export const GA4_SCOPE = "https://www.googleapis.com/auth/analytics.readonly";
const DATA_API = "https://analyticsdata.googleapis.com/v1beta";

interface ServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

const tokens = new Map<string, { token: string; expiresAt: number }>();

function base64url(data: ArrayBuffer | Uint8Array | string): string {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemToPkcs8(pem: string): ArrayBuffer {
  const body = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "").replace(/\s+/g, "");
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

/** Signs a service-account JWT with RS256 through Web Crypto. */
export async function signServiceAccountJwt(account: ServiceAccount, scope: string, nowSeconds: number): Promise<string> {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(
    JSON.stringify({
      iss: account.client_email,
      scope,
      aud: account.token_uri ?? "https://oauth2.googleapis.com/token",
      iat: nowSeconds,
      exp: nowSeconds + 3600,
    }),
  );
  const key = await crypto.subtle.importKey("pkcs8", pemToPkcs8(account.private_key), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${header}.${claims}`));
  return `${header}.${claims}.${base64url(signature)}`;
}

export async function accessToken(account: ServiceAccount, now: number, fetcher: typeof fetch): Promise<string> {
  const cached = tokens.get(account.client_email);
  if (cached && cached.expiresAt - 60_000 > now) return cached.token;
  const assertion = await signServiceAccountJwt(account, GA4_SCOPE, Math.floor(now / 1000));
  const response = await fetcher(account.token_uri ?? "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
  });
  const json = (await response.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
  if (!response.ok || !json.access_token) throw new Error(`Google token request failed: ${response.status} ${json.error ?? ""}`.trim());
  tokens.set(account.client_email, { token: json.access_token, expiresAt: now + (json.expires_in ?? 3600) * 1000 });
  return json.access_token;
}

export function clearGa4TokenCache(): void {
  tokens.clear();
}

const NAME = z.string().regex(/^[A-Za-z0-9_:]{1,80}$/);
const DATE = z.string().regex(/^(\d{4}-\d{2}-\d{2}|today|yesterday|\d{1,4}daysAgo)$/);

/** A tool that runs a GA4 Data API `runReport` with a read-only service account. */
export function ga4Report(options: Ga4ReportOptions): Tool {
  if (!/^\d+$/.test(options.property)) throw new Error("ga4Report: property must be the numeric property id");
  const maxRows = options.maxRows ?? 200;
  const fetcher = options.fetch ?? ((input, init) => fetch(input, init));
  return defineTool({
    name: options.name,
    description:
      options.description ??
      "Runs a Google Analytics 4 report (runReport). Dates are YYYY-MM-DD, today, yesterday or NdaysAgo. Use GA4 API names for dimensions and metrics, such as date, pagePath, sessionSource, activeUsers, sessions, screenPageViews.",
    input: z.object({
      startDate: DATE,
      endDate: DATE,
      dimensions: z.array(NAME).max(9).default([]),
      metrics: z.array(NAME).min(1).max(10),
      dimensionFilter: z.record(z.string(), z.unknown()).optional().describe("A GA4 FilterExpression."),
      orderBys: z.array(z.record(z.string(), z.unknown())).max(5).optional().describe("GA4 OrderBy objects."),
      limit: z.number().int().min(1).max(maxRows).optional(),
    }),
    approval: "auto",
    async run(ctx, input) {
      const account = JSON.parse(ctx.secrets.require(options.credentials)) as ServiceAccount;
      const token = await accessToken(account, ctx.clock.now(), fetcher);
      const response = await fetcher(`${DATA_API}/properties/${options.property}:runReport`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          dateRanges: [{ startDate: input.startDate, endDate: input.endDate }],
          dimensions: input.dimensions.map((name) => ({ name })),
          metrics: input.metrics.map((name) => ({ name })),
          ...(input.dimensionFilter ? { dimensionFilter: input.dimensionFilter } : {}),
          ...(input.orderBys ? { orderBys: input.orderBys } : {}),
          limit: input.limit ?? maxRows,
        }),
      });
      const json = (await response.json().catch(() => ({}))) as {
        dimensionHeaders?: { name: string }[];
        metricHeaders?: { name: string }[];
        rows?: { dimensionValues?: { value: string }[]; metricValues?: { value: string }[] }[];
        rowCount?: number;
        error?: { message?: string };
      };
      if (!response.ok) throw new Error(`GA4 runReport failed: ${response.status} ${json.error?.message ?? ""}`.trim());
      const dimensions = (json.dimensionHeaders ?? []).map((h) => h.name);
      const metrics = (json.metricHeaders ?? []).map((h) => h.name);
      const rows = (json.rows ?? []).map((row) =>
        Object.fromEntries([
          ...dimensions.map((name, i) => [name, row.dimensionValues?.[i]?.value ?? null]),
          ...metrics.map((name, i) => [name, Number(row.metricValues?.[i]?.value ?? NaN)]),
        ]),
      );
      return { rows, rowCount: json.rowCount ?? rows.length, truncated: (json.rowCount ?? rows.length) > rows.length };
    },
  });
}
