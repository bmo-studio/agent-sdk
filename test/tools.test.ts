import { beforeEach, describe, expect, it } from "vitest";
import { echoAgent, notes } from "../examples/echo/agent.js";
import { createAdminApi, defineAgent, defineTool, MAX_TOOL_DESCRIPTION, z, type AdminApi, type SqlStore, type Toolkit, type ToolView } from "../src/index.js";
import { callTool, createHarness, lastToolResult, nodeSqliteStore, reply, scriptedModel, type Harness, type ScriptedModel } from "../src/testing/index.js";

const TOKEN = "t".repeat(40);
const channel = echoAgent.access.channels[0]!;
const agent = defineAgent({
  ...echoAgent,
  schedules: {
    enabled: true,
    tools: ["echo", "big_list", "write_note"],
    definitions: [
      { key: "one", name: "One tool", cron: "0 9 * * 1", channel, prompt: "ping", tools: ["echo"] },
      { key: "two", name: "Two tools", cron: "0 9 * * 1", channel, prompt: "ping", tools: ["echo", "big_list"] },
    ],
  },
});
const CODE = { enabled: null, approval: null, description: null };

let h: Harness;
let model: ScriptedModel;
let api: AdminApi;
let store: SqlStore;

async function setup(definition = agent, on: SqlStore = nodeSqliteStore()) {
  store = on;
  model = scriptedModel();
  h = await createHarness({ agent: definition, model, store });
  await h.start();
  await h.tick();
  api = createAdminApi(h.runtime, { token: TOKEN });
}

async function call(method: string, path: string, body?: unknown) {
  const response = await api(
    new Request(`https://agent.test/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, "x-agent-actor": "Lan" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- response bodies are checked by assertions
  return { status: response!.status, body: (await response!.json()) as any };
}

const put = (name: string, settings: object, version = 0) => call("PUT", `/tools/${name}`, { ...CODE, version, ...settings });
const tool = async (name: string): Promise<ToolView> => (await call("GET", "/tools")).body.tools.find((t: ToolView) => t.name === name);

/** The tools the model is offered for one question. */
async function offered() {
  model.push(reply("ok"));
  await h.say("hi", { as: h.user(`u${Math.random()}`, h.staff.roles) });
  return model.requests.at(-1)!.tools;
}
const names = async () => (await offered()).map((t) => t.name);

async function run(id: string) {
  h.clock.advance(1000);
  await call("POST", `/schedules/${id}/run`);
  await h.drain();
  return (await call("GET", `/schedules/${id}/runs`)).body.runs[0];
}

beforeEach(async () => {
  notes.length = 0;
  await setup();
});

describe("tool settings", () => {
  it("lists the tools in code, what they are used by and the SDK's own", async () => {
    const { body } = await call("GET", "/tools");
    expect(body.tools.map((t: ToolView) => [t.name, t.enabled, t.approval, t.builtIn])).toEqual([
      ["echo", true, "auto", false],
      ["big_list", true, "auto", false],
      ["write_note", true, "confirm", false],
      ["schedule_create", true, "confirm", true],
      ["schedule_list", true, "auto", true],
      ["schedule_cancel", true, "confirm", true],
    ]);
    expect(body).toMatchObject({ unused: [], errors: [], maxDescription: MAX_TOOL_DESCRIPTION });
    expect(body.tools[0]).toMatchObject({ version: 0, saved: CODE, usedBy: { schedules: [{ id: "code:one" }, { id: "code:two" }], prompt: true } });
    // "big_list" is not in the prompt, and "echo" there is a whole word.
    expect(body.tools[1].usedBy.prompt).toBe(false);
  });

  it("turns a tool off and on from the next question, and audits who did it", async () => {
    expect(await names()).toContain("echo");
    expect((await put("echo", { enabled: false })).status).toBe(200);
    expect(await names()).not.toContain("echo");
    expect(await tool("echo")).toMatchObject({ enabled: false, version: 1, updatedBy: "Lan" });
    await put("echo", { enabled: true }, 1);
    expect(await names()).toContain("echo");
    const rows = (await h.audit()).filter((row) => row.kind === "tool_change");
    expect(rows).toMatchObject([
      { actorId: "Lan", data: { tool: "echo", version: 1, changed: ["enabled"], enabled: false, approval: "code" } },
      { actorId: "Lan", data: { tool: "echo", version: 2, changed: ["enabled"], enabled: true } },
    ]);
  });

  it("reaches a runtime in another isolate that has its tools loaded", async () => {
    const first = h;
    const firstModel = model;
    await setup(agent, store);
    await put("echo", { enabled: false });
    firstModel.push(reply("ok"));
    await first.say("hi", { as: first.staff });
    expect(firstModel.requests.at(-1)!.tools.map((t) => t.name)).not.toContain("echo");
  });

  it("gives the model a changed description until it goes back to the code", async () => {
    await put("echo", { description: "  Says it again. " });
    expect((await offered()).find((t) => t.name === "echo")!.description).toBe("Says it again.");
    expect(await tool("echo")).toMatchObject({ description: "Says it again.", codeDescription: "Repeats the text back." });
    await put("echo", { description: "Repeats the text back." }, 1);
    expect((await tool("echo")).saved).toEqual(CODE);
    expect((await call("GET", "/tools/echo/history")).body.versions).toMatchObject([
      { version: 2, ...CODE },
      { version: 1, description: "Says it again.", createdBy: "Lan" },
    ]);
  });

  it("adds Confirm to a tool that runs at once in code", async () => {
    await put("echo", { approval: "confirm" });
    model.push(callTool("echo", { text: "x" }), reply("Please confirm."));
    const question = await h.say("echo x", { as: h.staff });
    expect(model.requests.at(-2)!.system).toContain("do not run when you call them: echo");
    expect(lastToolResult(model.requests.at(-1))).toMatch(/^Not run yet/);
    expect(h.repliesAfter(question).some((m) => m.content?.includes("confirm within"))).toBe(true);
  });

  it("never removes Confirm that the code requires", async () => {
    const refused = await put("write_note", { approval: "auto" });
    expect(refused).toMatchObject({ status: 422, body: { error: { fields: { approval: expect.stringContaining("requires Confirm") } } } });
    // Neither does a row that got into the store some other way.
    await store.run("INSERT INTO agent_tool_settings VALUES (?, 'write_note', 1, 1, 'auto', NULL, 1, 'x')", [agent.name]);
    expect(await tool("write_note")).toMatchObject({ approval: "confirm", codeApproval: "confirm" });
    model.push(callTool("write_note", { text: "x" }), reply("Please confirm."));
    await h.say("note x", { as: h.staff });
    expect(notes).toEqual([]);
  });

  it("keeps an added Confirm when only the description changes, and a code change to confirm wins", async () => {
    await put("echo", { approval: "confirm" });
    await put("echo", { approval: "confirm", description: "New." }, 1);
    expect(await tool("echo")).toMatchObject({ approval: "confirm", description: "New." });
    const stricter = { ...agent.tools[0]!, approval: "confirm" } as (typeof agent.tools)[number];
    await put("echo", { approval: "auto" }, 2);
    await setup(defineAgent({ ...agent, tools: [stricter, ...agent.tools.slice(1)] }), store);
    expect(await tool("echo")).toMatchObject({ approval: "confirm" });
  });

  it("refuses an edit that started from an older version", async () => {
    await put("echo", { enabled: false });
    expect(await put("echo", { description: "Two" })).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
    expect(await tool("echo")).toMatchObject({ enabled: false, version: 1, saved: { description: null } });
  });

  it.each([
    ["an empty description", { description: " " }, "description"],
    ["a description over the limit", { description: "x".repeat(MAX_TOOL_DESCRIPTION + 1) }, "description"],
    ["a wrong approval", { approval: "never" }, "approval"],
    ["an unknown field", { settings: { rows: 5 } }, "body"],
    ["no version", { version: undefined }, "version"],
  ])("refuses %s", async (_, settings, field) => {
    const { status, body } = await put("echo", settings);
    expect(status).toBe(422);
    expect(body.error.fields).toHaveProperty(field);
  });

  it("answers for a tool that does not exist and a wrong method", async () => {
    expect((await put("nope", { enabled: false })).status).toBe(404);
    expect((await call("POST", "/tools/echo", {})).status).toBe(405);
    expect((await call("GET", "/tools/echo/nope")).status).toBe(404);
  });
});

describe("a tool that is turned off", () => {
  it("no longer runs from a Confirm posted before", async () => {
    model.push(callTool("write_note", { text: "x" }), reply("Please confirm."));
    const question = await h.say("note x", { as: h.staff });
    const preview = h.repliesAfter(question).find((m) => m.content?.includes("Save the note"))!;
    await put("write_note", { enabled: false });
    await h.click(preview.id, "Confirm", h.staff);
    expect(notes).toEqual([]);
    expect(h.repliesAfter(preview).at(-1)!.content).toContain("the tool was turned off");
  });

  it("stays usable by the answer that is already running", async () => {
    model.push(async () => {
      await put("echo", { enabled: false });
      return callTool("echo", { text: "still here" });
    }, reply("ok"));
    await h.say("echo", { as: h.staff });
    expect(lastToolResult(model.requests.at(-1))).toContain("still here");
    expect(await names()).not.toContain("echo");
  });

  it("is left out of scheduled runs, and a run with no tool left is refused", async () => {
    await put("echo", { enabled: false });
    model.push(reply("ran"));
    expect(await run("code:two")).toMatchObject({ status: "posted" });
    expect(model.requests.at(-1)!.tools.map((t) => t.name)).toEqual(["big_list"]);

    expect(await run("code:one")).toMatchObject({ status: "refused", detail: "it has no tool it can use: echo is turned off" });
    expect(model.requests).toHaveLength(1);
    await put("echo", { approval: "confirm" }, 1);
    expect(await run("code:one")).toMatchObject({ status: "refused", detail: "it has no tool it can use: echo needs Confirm" });
  });

  it("is not offered to new schedules, but a schedule that has it can still be edited", async () => {
    const body = { name: "Mine", channelId: channel, prompt: "x", tools: ["echo", "big_list"], cron: "0 9 * * 1" };
    const { id } = (await call("POST", "/schedules", body)).body;
    await put("echo", { enabled: false });
    expect((await call("GET", "/agent")).body.schedules.tools.map((t: ToolView) => t.name)).toEqual(["big_list"]);
    expect((await call("POST", "/schedules", body)).body.error.fields.tools).toContain("echo");
    expect((await call("PATCH", `/schedules/${id}`, { name: "Renamed" })).status).toBe(200);

    const create = (await offered()).find((t) => t.name === "schedule_create")!;
    expect(create.description).toContain("these tools: big_list, write_note.");
    expect(JSON.stringify(create.inputSchema)).not.toContain('"echo"');
  });

  it("cannot get into a schedule whose Confirm was posted before", async () => {
    model.push(callTool("schedule_create", { prompt: "x", everyHours: 1, tools: ["echo"] }), reply("Please confirm."));
    const question = await h.say("every hour", { as: h.staff });
    await put("echo", { enabled: false });
    const preview = h.repliesAfter(question).find((m) => m.content?.includes("Every 1h"))!;
    await h.click(preview.id, "Confirm", h.staff);
    expect(h.repliesAfter(preview).at(-1)!.content).toContain("not usable by a schedule any more: echo");
    expect((await call("GET", "/schedules")).body.schedules).toHaveLength(2);
  });

  it("leaves the agent answering when every tool is off, with no schedule_create", async () => {
    for (const name of ["echo", "big_list", "write_note"]) await put(name, { enabled: false });
    expect(await names()).toEqual(["schedule_list", "schedule_cancel"]);
    await put("schedule_list", { enabled: false });
    expect(await names()).toEqual(["schedule_cancel"]);
  });
});

describe("settings and toolkits", () => {
  const extra = defineTool({ name: "extra", description: "Extra.", input: z.object({}), approval: "auto", run: async () => "ok" });
  let down = false;
  const kit: Toolkit = {
    kind: "toolkit",
    name: "kit",
    async load() {
      if (down) throw new Error("kit is down");
      return [extra];
    },
  };
  beforeEach(async () => {
    down = false;
    await setup(defineAgent({ ...agent, tools: [...agent.tools, kit] }));
  });

  it("lists settings whose tool is gone, and removes them on request", async () => {
    await put("extra", { enabled: false });
    expect(await tool("extra")).toMatchObject({ toolkit: "kit", enabled: false });
    await setup(agent, store);
    const { body } = await call("GET", "/tools");
    expect(body.unused).toMatchObject([{ name: "extra", enabled: false, version: 1, updatedBy: "Lan" }]);
    expect((await put("extra", { enabled: false }, 1)).status).toBe(404);
    expect((await put("extra", {}, 1)).body.unused).toEqual([]);
  });

  it("reports a toolkit that did not load, and keeps the settings of its tools", async () => {
    await put("extra", { enabled: false });
    down = true;
    await setup(h.agent, store);
    const { body } = await call("GET", "/tools");
    expect(body.errors).toEqual([{ toolkit: "kit", error: "Error: kit is down" }]);
    expect(body.unused).toMatchObject([{ name: "extra" }]);
    expect((await put("extra", {}, 1)).status).toBe(409);
    down = false;
    expect(await tool("extra")).toMatchObject({ enabled: false });
  });
});
