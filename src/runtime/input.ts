import type { z } from "zod";
import { ScheduleError } from "./schedule-service.js";

/** Checks an API body; what is wrong goes back by field. */
export function parseInput<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const fields: Record<string, string> = {};
  for (const issue of result.error.issues) fields[issue.path.join(".") || "body"] ??= issue.message;
  throw new ScheduleError("invalid", "the request is not valid", fields);
}
