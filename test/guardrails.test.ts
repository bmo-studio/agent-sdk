import { describe, expect, it } from "vitest";
import { echoAgent } from "../examples/echo/agent.js";
import { chunks, createScrubber, defineAgent, defineTool, renderResult, z } from "../src/index.js";

describe("the scrubber", () => {
  const scrub = createScrubber([{ label: "student id", pattern: /\bHS\d{6}\b/ }]);
  it.each([
    ["mail a.b+c@sub.example.org now", "mail [email removed] now"],
    ["call +1 (415) 555-0100", "call [phone removed]"],
    ["call 0912 345 678", "call [phone removed]"],
    ["id 507f1f77bcf86cd799439011ab", "id [id removed]"],
    ["uuid 550e8400-e29b-41d4-a716-446655440000", "uuid [uuid removed]"],
    ["at 21.028511,105.804817", "at [location removed]"],
    ["see https://cdn.discordapp.com/a/b.png?ex=1&is=2&hm=abc", "see [signed link removed]"],
    ["student HS123456", "student [student id removed]"],
    ["revenue was 1,234,567 in 2026", "revenue was 1,234,567 in 2026"],
    ["a snowflake 1234567890123456789 stays", "a snowflake 1234567890123456789 stays"],
  ])("%s", (input, output) => {
    expect(scrub(input)).toBe(output);
  });
});

describe("result size", () => {
  it("cuts rows and bytes and says so", () => {
    const rendered = renderResult({ rows: Array.from({ length: 10 }, (_, i) => ({ i })) }, { rows: 3, bytes: 1000 });
    expect(rendered.text).toContain("7 more rows were cut");
    const big = renderResult("x".repeat(5000), { rows: 3, bytes: 100 });
    expect(big.text.startsWith("x".repeat(100) + "\n[truncated")).toBe(true);
  });
});

describe("chunks", () => {
  it("splits long text at line breaks", () => {
    const parts = chunks(`${"a".repeat(1500)}\n${"b".repeat(1500)}`, 2000);
    expect(parts).toEqual(["a".repeat(1500), "b".repeat(1500)]);
  });
});

describe("defineAgent and defineTool", () => {
  it("validates the definition", () => {
    expect(() => defineAgent({ ...echoAgent, access: { ...echoAgent.access, roles: [] } })).toThrow(/roles is empty/);
    expect(() => defineAgent({ ...echoAgent, name: "Bad Name" })).toThrow(/name/);
    expect(() => defineAgent({ ...echoAgent, policy: { limits: { steps: 0, questionsPerHour: 1, maxTokens: 1 } } })).toThrow(/steps/);
    expect(defineAgent({ ...echoAgent, schedules: undefined }).schedules).toEqual({ enabled: false, tools: [] });
  });

  it("derives a JSON schema from zod and validates input", () => {
    const tool = defineTool({
      name: "t",
      description: "d",
      input: z.object({ a: z.number().int(), b: z.string().optional() }),
      effect: "read",
      run: async (_ctx, input) => input.a,
    });
    expect(tool.inputSchema).toMatchObject({ type: "object", properties: { a: { type: "integer" } }, required: ["a"] });
    expect(tool.parse({ a: 1.5 }).ok).toBe(false);
    expect(tool.parse({ a: 1 })).toEqual({ ok: true, value: { a: 1 } });
  });
});
