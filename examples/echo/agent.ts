import { defineAgent, defineTool, z } from "../../src/index.js";

export const notes: { text: string; by: string }[] = [];

export const echo = defineTool({
  name: "echo",
  description: "Repeats the text back.",
  input: z.object({ text: z.string().max(2000) }),
  approval: "auto",
  run: async (_ctx, input) => ({ text: input.text }),
});

export const bigList = defineTool({
  name: "big_list",
  description: "Returns the numbers 1 to n as rows.",
  input: z.object({ n: z.number().int().min(1).max(100_000) }),
  approval: "auto",
  run: async (_ctx, input) => ({ rows: Array.from({ length: input.n }, (_, i) => ({ n: i + 1, label: `row ${i + 1}` })) }),
});

export const writeNote = defineTool({
  name: "write_note",
  description: "Saves a note.",
  input: z.object({ text: z.string().min(1).max(500) }),
  approval: "confirm",
  preview: (input) => `Save the note: ${input.text}`,
  run: async (ctx, input) => {
    notes.push({ text: input.text, by: ctx.asker.id });
    return { saved: notes.length };
  },
});

/** A throwaway agent for trying the SDK and its host. The ids are placeholders. */
export const echoAgent = defineAgent({
  name: "echo",
  prompt: "You are Echo, a test agent. Use the echo tool to repeat what you are asked to repeat.",
  access: {
    workspace: "100000000000000001",
    channels: ["100000000000000002"],
    roles: ["100000000000000003"],
  },
  tools: [echo, bigList, writeNote],
  policy: {
    limits: { steps: 6, questionsPerHour: 5, maxTokens: 50_000, resultRows: 50, resultBytes: 4096 },
  },
  schedules: { enabled: true, tools: ["echo", "big_list"] },
  audit: { retentionDays: 30 },
});
