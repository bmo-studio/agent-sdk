import { z } from "zod";
import type { Scheduler } from "../ports.js";
import type { AgentStore, AuditKind, PromptVersion } from "../store-sql/index.js";
import type { Agent } from "./define.js";
import { renderPrompt, unknownVariables, type EditablePrompt } from "./prompt.js";
import { ScheduleError } from "./schedule-service.js";

/** Leaves room for three-byte characters within the admin API's body limit. */
export const MAX_AGENT_PROMPT = 20_000;
const HISTORY_MAX = 50;

const promptInput = z
  .object({
    /** The new prompt; `null` goes back to the default from code. */
    text: z.string().trim().min(1).max(MAX_AGENT_PROMPT).nullable(),
    /** The version this edit started from, so that it cannot overwrite someone else's. */
    version: z.number().int().min(0),
  })
  .strict();

export type PromptInput = z.input<typeof promptInput>;

export interface PromptView {
  /** The prompt in use, with its `{{variables}}` not yet filled in. */
  text: string;
  /** 0 until the prompt is first changed. */
  version: number;
  isDefault: boolean;
  /** False when the agent's code fixes the prompt. */
  editable: boolean;
  defaultText: string;
  variables: { name: string; value: string }[];
  /** Variables the text uses that the code no longer provides; they reach the model as written. */
  unknownVariables: string[];
  updatedAt: string | null;
  updatedBy: string | null;
  maxLength: number;
}

export interface PromptVersionView {
  version: number;
  /** `null` for a return to the default. */
  text: string | null;
  createdAt: string;
  createdBy: string;
}

export interface PromptService {
  /** The prompt the model gets, with its variables filled in. */
  current(): Promise<string>;
  get(): Promise<PromptView>;
  update(input: unknown, actor: string): Promise<PromptView>;
  /** Saved versions, newest first. */
  history(): Promise<PromptVersionView[]>;
}

export interface PromptServiceDeps {
  agent: Agent;
  /** Serves this trigger's prompt instead of the system prompt. */
  trigger?: { key: string; prompt: string | EditablePrompt };
  store: AgentStore;
  clock: Scheduler;
  audit(kind: AuditKind, actorId: string | null, channelId: string | null, data: Record<string, unknown>): Promise<void>;
}

const iso = (ms: number) => new Date(ms).toISOString();

export function createPromptService({ agent, trigger, store, clock, audit }: PromptServiceDeps): PromptService {
  const { prompt } = trigger ?? agent;
  const editable = typeof prompt !== "string";
  const defaultText = (editable ? prompt.default : prompt).trim();
  const variables = editable ? (prompt.variables ?? {}) : {};

  const latest = async (): Promise<PromptVersion | undefined> => (editable ? store.latestPrompt(trigger?.key) : undefined);

  function view(saved: PromptVersion | undefined): PromptView {
    const text = saved?.text ?? defaultText;
    return {
      text,
      version: saved?.version ?? 0,
      isDefault: saved?.text == null,
      editable,
      defaultText,
      variables: Object.entries(variables).map(([name, value]) => ({ name, value })),
      unknownVariables: editable ? unknownVariables(text, variables) : [],
      updatedAt: saved ? iso(saved.createdAt) : null,
      updatedBy: saved?.createdBy ?? null,
      maxLength: MAX_AGENT_PROMPT,
    };
  }

  return {
    async current() {
      return editable ? renderPrompt((await latest())?.text ?? defaultText, variables) : defaultText;
    },
    async get() {
      await store.migrate();
      return view(await latest());
    },
    async update(input, actor) {
      if (!editable) throw new ScheduleError("conflict", "this prompt is fixed in the agent's code");
      const parsed = promptInput.safeParse(input);
      if (!parsed.success) {
        const fields = Object.fromEntries(parsed.error.issues.map((issue) => [issue.path.join(".") || "body", issue.message]));
        throw new ScheduleError("invalid", "the request is not valid", fields);
      }
      const { text, version } = parsed.data;
      const unknown = text === null ? [] : unknownVariables(text, variables);
      if (unknown.length) {
        throw new ScheduleError("invalid", "the request is not valid", { text: `unknown variables: ${unknown.map((name) => `{{${name}}}`).join(", ")}` });
      }
      await store.migrate();
      if (!(await store.savePrompt({ text, createdAt: clock.now(), createdBy: actor }, version, trigger?.key))) {
        throw new ScheduleError("conflict", "the prompt was changed after you opened it");
      }
      const saved = await latest();
      await audit("prompt_change", actor, null, { ...(trigger ? { triggerKey: trigger.key } : {}), version: saved?.version, change: text === null ? "default" : "edited", length: text?.length ?? defaultText.length });
      return view(saved);
    },
    async history() {
      await store.migrate();
      return (await store.prompts(HISTORY_MAX, trigger?.key)).map((saved) => ({
        version: saved.version,
        text: saved.text,
        createdAt: iso(saved.createdAt),
        createdBy: saved.createdBy,
      }));
    },
  };
}
