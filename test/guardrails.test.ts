import { describe, expect, it } from "vitest";
import { echoAgent } from "../examples/echo/agent.js";
import { chunks, defineAgent, defineTool, renderResult, z } from "../src/index.js";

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
    expect(() => defineAgent({ ...echoAgent, access: { ...echoAgent.access, channels: [] } })).toThrow(/channels is empty/);
    expect(() => defineAgent({ ...echoAgent, access: { ...echoAgent.access, roles: ["bad id!"] } })).toThrow(/not an id/);
    const { roles: _roles, ...open } = echoAgent.access;
    expect(defineAgent({ ...echoAgent, access: open }).access.roles).toEqual([]);
    expect(() => defineAgent({ ...echoAgent, name: "Bad Name" })).toThrow(/name/);
    expect(() => defineAgent({ ...echoAgent, policy: { limits: { steps: 0, questionsPerHour: 1, maxTokens: 1 } } })).toThrow(/steps/);
    expect(defineAgent({ ...echoAgent, schedules: undefined }).schedules).toEqual({ enabled: false, tools: [] });
  });

  it("derives a JSON schema from zod and validates input", () => {
    const tool = defineTool({
      name: "t",
      description: "d",
      input: z.object({ a: z.number().int(), b: z.string().optional() }),
      approval: "auto",
      run: async (_ctx, input) => input.a,
    });
    expect(tool.inputSchema).toMatchObject({ type: "object", properties: { a: { type: "integer" } }, required: ["a"] });
    expect(tool.parse({ a: 1.5 }).ok).toBe(false);
    expect(tool.parse({ a: 1 })).toEqual({ ok: true, value: { a: 1 } });
  });
});
