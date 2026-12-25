import { describe, expect, it } from "vitest";
// @ts-expect-error a build script without types
import { current, generate } from "../scripts/admin-ui.mjs";
import { createAdminUi } from "../src/index.js";

const ui = createAdminUi();
const get = (path: string, method = "GET") => ui(new Request(`https://agent.test${path}`, { method }));

describe("the admin UI", () => {
  it("is built from the current source (npm run build:admin-ui)", async () => {
    expect((await generate()) === current()).toBe(true);
  });

  it("serves its page, script and stylesheet and leaves other paths to the host", async () => {
    expect(get("/admin")?.headers.get("location")).toBe("/admin/");
    for (const [path, type] of [["/admin/", "text/html"], ["/admin/app.js", "text/javascript"], ["/admin/app.css", "text/css"]] as const) {
      const response = get(path)!;
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(`${type}; charset=utf-8`);
      expect((await response.text()).length).toBeGreaterThan(100);
    }
    expect(get("/admin/constructor")?.status).toBe(404);
    expect(get("/admin/", "POST")?.status).toBe(405);
    expect(get("/administrator")).toBeUndefined();
    expect(get("/api/v1/agent")).toBeUndefined();
  });

  it("serves the fonts its stylesheet uses, cached by content hash", async () => {
    const css = await get("/admin/app.css")!.text();
    const fonts = [...css.matchAll(/url\("?\.\/([^")]+\.woff2)"?\)/g)].map((match) => match[1]!);
    expect(fonts.length).toBeGreaterThan(0);
    for (const font of fonts) {
      const response = get(`/admin/${font}`)!;
      expect(response.headers.get("content-type")).toBe("font/woff2");
      expect(response.headers.get("cache-control")).toContain("immutable");
      expect(new TextDecoder().decode((await response.arrayBuffer()).slice(0, 4))).toBe("wOF2");
    }
  });

  it("loads the chat as a script of its own, cached by content hash", async () => {
    const js = await get("/admin/app.js")!.text();
    const [, chat] = /import\("\.\/(chat-[A-Z0-9]+\.js)"\)/.exec(js)!;
    const response = get(`/admin/${chat}`)!;
    expect(response.headers.get("content-type")).toContain("text/javascript");
    expect(response.headers.get("cache-control")).toContain("immutable");
    // React and assistant-ui stay out of the script every page loads.
    expect(js.length).toBeLessThan((await response.text()).length / 3);
  });

  it("allows only its own scripts and calls, and no framing", async () => {
    const response = get("/admin/")!;
    const policy = response.headers.get("content-security-policy")!;
    expect(policy).toContain("script-src 'self'");
    expect(policy).toContain("connect-src 'self'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).not.toContain("unsafe");
    expect(await response.text()).not.toMatch(/<script(?![^>]*src=)|style=/);
  });

  it("points at another API path, escaped", async () => {
    const page = createAdminUi({ basePath: "/ui/", apiBasePath: '/a"b' })(new Request("https://agent.test/ui/"))!;
    expect(await page.text()).toContain('content="/a&quot;b"');
  });
});
