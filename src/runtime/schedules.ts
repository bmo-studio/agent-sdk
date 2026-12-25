import { z } from "zod";
import type { AgentStore } from "../store-sql/index.js";
import { defineTool, type Tool } from "./define.js";
import { randomId } from "./text.js";

export const SCHEDULE_TTL_MS = 30 * 24 * 3600_000;
export const MIN_SCHEDULE_HOURS = 1;
export const MAX_SCHEDULES_PER_CREATOR = 10;
export const SCHEDULE_TOOL_NAMES = new Set(["schedule_create", "schedule_list", "schedule_cancel"]);

/**
 * The built-in tools that manage schedules. They are never offered to a scheduled run. `allowed` is what a run
 * can use now; without any, no schedule can be made.
 */
export function scheduleTools(store: AgentStore, allowed: string[]): Tool[] {
  const create = (toolNames: z.ZodType<string>) =>
    defineTool({
      name: "schedule_create",
      description: `Creates a recurring run of a prompt, at most hourly, that ends after 30 days. It may use only these tools: ${allowed.join(", ")}. The asker must confirm it.`,
      input: z.object({
        prompt: z.string().min(1).max(2000).describe("What to do on each run, written as a question to answer."),
        everyHours: z.number().int().min(MIN_SCHEDULE_HOURS).max(24 * 7).describe("Hours between runs."),
        tools: z.array(toolNames).min(1).describe("The tools a run may use."),
      }),
      approval: "confirm",
      preview: (input) => `Every ${input.everyHours}h for 30 days, using ${input.tools.join(", ")}: ${input.prompt}`,
      async run(ctx, input) {
        if ((await store.schedulesBy(ctx.asker.id)).length >= MAX_SCHEDULES_PER_CREATOR) {
          return { error: `you already have ${MAX_SCHEDULES_PER_CREATOR} schedules; cancel one first` };
        }
        const gone = input.tools.filter((name) => !allowed.includes(name));
        if (gone.length) return { error: `not usable by a schedule any more: ${gone.join(", ")}` };
        const now = ctx.clock.now();
        const id = randomId();
        await store.createSchedule({
          id,
          name: input.prompt.slice(0, 100),
          source: "chat",
          creatorId: ctx.asker.id,
          creatorName: ctx.asker.name,
          channelId: ctx.channelId,
          homeChannelId: ctx.homeChannelId ?? ctx.channelId,
          prompt: input.prompt,
          tools: [...new Set(input.tools)],
          everyMinutes: input.everyHours * 60,
          nextRunAt: now + input.everyHours * 3600_000,
          expiresAt: now + SCHEDULE_TTL_MS,
          createdAt: now,
          createdBy: ctx.asker.id,
        });
        return { created: id, firstRunAt: new Date(now + input.everyHours * 3600_000).toISOString() };
      },
    });
  return [
    ...(allowed.length ? [create(z.enum(allowed as [string, ...string[]]))] : []),
    defineTool({
      name: "schedule_list",
      description: "Lists the asker's schedules.",
      input: z.object({}),
      approval: "auto",
      async run(ctx) {
        const schedules = await store.schedulesBy(ctx.asker.id);
        return schedules.map((s) => ({
          id: s.id,
          prompt: s.prompt,
          everyHours: s.everyMinutes / 60,
          tools: s.tools,
          nextRunAt: new Date(s.nextRunAt).toISOString(),
          expiresAt: new Date(s.expiresAt).toISOString(),
        }));
      },
    }),
    defineTool({
      name: "schedule_cancel",
      description: "Cancels one of the asker's schedules.",
      input: z.object({ id: z.string().min(1).max(64) }),
      approval: "confirm",
      preview: (input) => `Cancel schedule ${input.id}`,
      async run(ctx, input) {
        return (await store.deleteSchedule(input.id, ctx.asker.id)) ? { cancelled: input.id } : { error: "no such schedule of yours" };
      },
    }),
  ];
}
