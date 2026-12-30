import { beforeEach, describe, expect, it } from "vitest";
import { clearGa4TokenCache, ga4Report, GA4_SCOPE } from "../src/toolkits/ga4-report/index.js";
import { noopTracer, secretsFrom, type ToolContext } from "../src/index.js";

async function serviceAccount() {
  const keys = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", keys.privateKey));
  const pem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(pkcs8).toString("base64").replace(/.{64}/g, "$&\n")}\n-----END PRIVATE KEY-----\n`;
  return { publicKey: keys.publicKey, json: JSON.stringify({ client_email: "reader@project.iam.gserviceaccount.test", private_key: pem }) };
}

const b64 = (s: string) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");

beforeEach(() => clearGa4TokenCache());

describe("ga4Report", () => {
  it("signs an RS256 JWT with the read-only scope, caches the token and runs the report", async () => {
    const account = await serviceAccount();
    const calls: { url: string; body: string; auth?: string }[] = [];
    let tokenRequests = 0;
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = String(init?.body ?? "");
      calls.push({ url, body, auth: (init?.headers as Record<string, string>)?.authorization });
      if (url === "https://oauth2.googleapis.com/token") {
        tokenRequests++;
        const assertion = new URLSearchParams(body).get("assertion")!;
        const [header, claims, signature] = assertion.split(".");
        const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", account.publicKey, b64(signature!), new TextEncoder().encode(`${header}.${claims}`));
        expect(valid).toBe(true);
        expect(JSON.parse(b64(header!).toString())).toEqual({ alg: "RS256", typ: "JWT" });
        expect(JSON.parse(b64(claims!).toString())).toMatchObject({ scope: GA4_SCOPE, iss: "reader@project.iam.gserviceaccount.test" });
        return Response.json({ access_token: "ya29.test", expires_in: 3600 });
      }
      return Response.json({
        dimensionHeaders: [{ name: "date" }],
        metricHeaders: [{ name: "activeUsers" }],
        rows: [{ dimensionValues: [{ value: "20260101" }], metricValues: [{ value: "12" }] }],
        rowCount: 1,
      });
    }) as typeof fetch;
    const tool = ga4Report({ name: "analytics", property: "123456", credentials: "GA4_KEY", fetch: fetcher });
    const ctx: ToolContext = {
      agent: "t",
      asker: { id: "1", name: "a" },
      channelId: "1",
      scheduled: false,
      sql: { names: () => [], connect: async () => { throw new Error("no"); } },
      services: { names: () => [], fetch: async () => new Response() },
      secrets: secretsFrom({ GA4_KEY: account.json }),
      callId: "run:call",
      tracer: noopTracer,
      clock: { now: () => Date.now() },
    };
    const input = tool.parse({ startDate: "7daysAgo", endDate: "today", dimensions: ["date"], metrics: ["activeUsers"] });
    expect(input.ok).toBe(true);
    const result = await tool.run(ctx, input.ok ? input.value : undefined);
    expect(result).toEqual({ rows: [{ date: "20260101", activeUsers: 12 }], rowCount: 1, truncated: false });
    await tool.run(ctx, input.ok ? input.value : undefined);
    expect(tokenRequests).toBe(1);
    const report = calls.find((c) => c.url.includes(":runReport"))!;
    expect(report.url).toBe("https://analyticsdata.googleapis.com/v1beta/properties/123456:runReport");
    expect(report.auth).toBe("Bearer ya29.test");
    expect(JSON.parse(report.body)).toMatchObject({ dateRanges: [{ startDate: "7daysAgo", endDate: "today" }], limit: 200 });
  });

  it("rejects bad names and dates before any request", () => {
    const tool = ga4Report({ name: "analytics", property: "1", credentials: "K" });
    expect(tool.parse({ startDate: "last week", endDate: "today", metrics: ["x"] }).ok).toBe(false);
    expect(tool.parse({ startDate: "today", endDate: "today", metrics: ["a b"] }).ok).toBe(false);
    expect(() => ga4Report({ name: "analytics", property: "properties/1", credentials: "K" })).toThrow();
  });
});
