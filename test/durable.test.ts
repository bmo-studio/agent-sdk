import { beforeEach, describe, expect, it } from "vitest";
import { echoAgent } from "../examples/echo/agent.js";
import { defineAgent, defineTool, z, MAX_INTERRUPTIONS, type ScheduleDefinition, type SqlStore } from "../src/index.js";
import { callTool, createHarness, lastToolResult, nodeSqliteStore, reply, scriptedModel, type Harness, type ScriptedModel } from "../src/testing/index.js";

const CHANNEL = echoAgent.access.channels[0]!;
const SORRY = "Something went wrong while answering; please try again.";

/** A store that can stop taking calls, as a consumer that died would leave it. */
function mortalStore() {
  const sql = nodeSqliteStore();
  let dies: (statement: string) => boolean = () => false;
  let dead = false;
  const guard = (statement: string) => {
    if (dead || dies(statement)) {
      dead = true;
      throw new Error("the consumer died");
    }
  };
  const store: SqlStore = {
    run: async (statement, params) => (guard(statement), sql.run(statement, params)),
    all: async (statement, params) => (guard(statement), sql.all(statement, params)),
    exec: async (statement) => (guard(statement), sql.exec(statement)),
  };
  return {
    store,
    sql,
    kill: () => void (dead = true),
    /** The consumer dies at the first statement that matches. */
    killAt: (match: (statement: string) => boolean) => void (dies = match),
    revive() {
      dead = false;
      dies = () => false;
    },
  };
}

let ran: Record<string, string[]>;
const counted = (name: string) =>
  defineTool({
    name,
    description: `Counts a call of ${name}.`,
    input: z.object({ die: z.boolean().default(false) }),
    approval: "auto",
    run: async (ctx, input) => {
      (ran[name] ??= []).push(ctx.callId);
      // Only the first attempt dies.
      if (input.die && ran[name]!.length === 1) {
        mortal.kill();
        throw new Error("the consumer died");
      }
      return { calls: ran[name]!.length };
    },
  });

const weekly: ScheduleDefinition = { key: "weekly", name: "Weekly", cron: "0 9 * * 1", channel: CHANNEL, prompt: "Report.", tools: ["read"] };
const agent = defineAgent({
  ...echoAgent,
  tools: [counted("write"), counted("read")],
  schedules: { enabled: true, tools: ["read"], timezone: "UTC", definitions: [weekly] },
});

let mortal: ReturnType<typeof mortalStore>;
let model: ScriptedModel;
let h: Harness;

/** A step at which the consumer dies. */
const dies = () => {
  mortal.kill();
  throw new Error("the consumer died");
};

/** The queue delivers the dead consumer's job again, to a working consumer. */
async function recover() {
  mortal.revive();
  await h.redeliver();
}

const count = async (table: string) => Number((await mortal.sql.all<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))[0]!.n);
const answers = () => h.repliesAfter().map((message) => message.content);

beforeEach(async () => {
  ran = {};
  mortal = mortalStore();
  model = scriptedModel();
  h = await createHarness({ agent, model, store: mortal.store });
  await h.start();
});

describe("a run whose consumer dies", () => {
  it("goes on after the last kept step, without running a finished tool again", async () => {
    model.push(callTool("write", {}), dies, reply("written once"));
    await expect(h.say("write it", { as: h.staff })).rejects.toThrow("died");
    expect(answers()).toEqual([]);

    await recover();
    expect(ran.write).toHaveLength(1);
    expect(lastToolResult(model.requests.at(-1))).toContain('"calls":1');
    expect(answers()).toEqual(["written once"]);
    expect((await h.audit()).filter((row) => row.kind === "message")).toHaveLength(1);
    for (const table of ["agent_job_holds", "agent_runs", "agent_run_events"]) expect(await count(table)).toBe(0);
  });

  it("runs a tool that was cut off again, with the same call id", async () => {
    model.push(callTool("write", { die: true }), reply("written"));
    await expect(h.say("write it", { as: h.staff })).rejects.toThrow("died");

    await recover();
    expect(ran.write).toHaveLength(2);
    expect(ran.write![0]).toBe(ran.write![1]);
    expect(lastToolResult(model.requests.at(-1))).toContain('"calls":2');
    expect(answers()).toEqual(["written"]);
  });

  it("posts a kept answer without asking the model again", async () => {
    model.push(reply("the answer"));
    mortal.killAt((statement) => statement.includes("INSERT INTO agent_audit") && model.requests.length === 1 && h.repliesAfter().length === 1);
    await expect(h.say("hello", { as: h.staff })).rejects.toThrow("died");
    expect(answers()).toEqual(["the answer"]);

    await recover();
    expect(model.requests).toHaveLength(1);
    expect(answers()).toEqual(["the answer"]);
    expect((await h.audit()).filter((row) => row.kind === "reply")).toHaveLength(1);
  });

  it("is picked up when its consumer died before the job was claimed", async () => {
    model.push(reply("the answer"));
    mortal.killAt((statement) => statement.includes("INTO agent_jobs "));
    await expect(h.say("hello", { as: h.staff })).rejects.toThrow("died");
    expect(model.requests).toHaveLength(0);

    await recover();
    expect(answers()).toEqual(["the answer"]);
    expect(await count("agent_job_holds")).toBe(0);
  });

  it("is not started by a second copy of its job while it is being answered", async () => {
    model.push(async () => {
      await h.runtime.handle(h.jobs.at(-1)!);
      return reply("the answer");
    });
    await h.say("hello", { as: h.staff });
    expect(model.requests).toHaveLength(1);
    expect(answers()).toEqual(["the answer"]);
    await h.runtime.handle(h.jobs.at(-1)!);
    expect(answers()).toEqual(["the answer"]);
    expect(await count("agent_job_holds")).toBe(0);
  });

  it("gives up once its consumers have died too often, and says so", async () => {
    model.push(...Array.from({ length: MAX_INTERRUPTIONS }, () => dies));
    await expect(h.say("hello", { as: h.staff })).rejects.toThrow("died");
    for (let i = 1; i < MAX_INTERRUPTIONS; i++) {
      mortal.revive();
      await expect(h.redeliver()).rejects.toThrow("died");
    }
    expect(answers()).toEqual([]);

    await recover();
    expect(model.requests).toHaveLength(MAX_INTERRUPTIONS);
    expect(answers()).toEqual([SORRY]);
    expect(await count("agent_job_holds")).toBe(0);
    await h.redeliver();
    expect(answers()).toEqual([SORRY]);
  });

  it("finishes a scheduled run and records it once", async () => {
    h.clock.set(Date.UTC(2026, 0, 5, 9) - 60_000);
    await h.tick();
    model.push(callTool("read", {}), dies, reply("the report"));
    await expect(h.tick(60_000)).rejects.toThrow("died");

    await recover();
    expect(ran.read).toHaveLength(1);
    expect(answers()).toEqual(["the report"]);
    const runs = await h.runtime.schedules.runs("code:weekly");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: "posted" });
  });
});

describe("messages of one conversation", () => {
  it("are answered one after another", async () => {
    model.push(reply("first thread answer"));
    await h.say("open a thread", { as: h.staff });
    const thread = h.repliesAfter().at(-1)!.channel_id;
    expect(thread).not.toBe(CHANNEL);

    const order: string[] = [];
    model.push(
      async () => {
        order.push("a starts");
        // The second message arrives while the first is being answered.
        await h.say("second", { as: h.staff, channel: thread });
        order.push("a ends");
        return reply("answer a");
      },
      () => {
        order.push("b");
        return reply("answer b");
      },
    );
    await h.say("first", { as: h.staff, channel: thread });
    expect(order).toEqual(["a starts", "a ends", "b"]);
    expect(answers().slice(-2)).toEqual(["answer a", "answer b"]);
    expect(h.log.some((line) => line.includes("waits for an earlier message"))).toBe(true);
    expect(await count("agent_job_holds")).toBe(0);
  });

  it("go on with the next one when the first is given up", async () => {
    model.push(reply("first thread answer"));
    await h.say("open a thread", { as: h.staff });
    const thread = h.repliesAfter().at(-1)!.channel_id;

    model.push(async () => {
      await h.say("second", { as: h.staff, channel: thread });
      return dies();
    });
    await expect(h.say("first", { as: h.staff, channel: thread })).rejects.toThrow("died");
    model.push(...Array.from({ length: MAX_INTERRUPTIONS - 1 }, () => dies));
    for (let i = 1; i < MAX_INTERRUPTIONS; i++) {
      mortal.revive();
      await expect(h.redeliver()).rejects.toThrow("died");
    }
    model.push(reply("answer b"));
    await recover();
    expect(answers().slice(-2)).toEqual([SORRY, "answer b"]);
  });

  it("go on with the next one when the first one's consumer died just after it ended", async () => {
    model.push(reply("first thread answer"));
    await h.say("open a thread", { as: h.staff });
    const thread = h.repliesAfter().at(-1)!.channel_id;

    model.push(async () => {
      await h.say("second", { as: h.staff, channel: thread });
      mortal.killAt((statement) => statement.includes("UPDATE agent_jobs SET status"));
      return reply("answer a");
    }, reply("answer b"));
    await expect(h.say("first", { as: h.staff, channel: thread })).rejects.toThrow("died");
    expect(answers().at(-1)).toBe("answer a");

    await recover();
    expect(answers().slice(-2)).toEqual(["answer a", "answer b"]);
    expect(await count("agent_job_holds")).toBe(0);
  });
});
