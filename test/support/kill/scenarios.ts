/**
 * What must hold on every host when a consumer is killed in the middle of a run. A host proves it by passing
 * these with its own driver: test/kill.test.ts drives the Node harness, test/local-run drives `wrangler dev`.
 */
import { expect } from "vitest";
import { MAX_INTERRUPTIONS } from "../../../src/index.js";
import type { KillState } from "./agent.js";

export interface KillDriver {
  /** Asks the kill agent a question as a staff member, and resolves once the host's queue has nothing more to deliver for it. */
  ask(text: string): Promise<KillState>;
  close(): Promise<void>;
}

export interface KillScenario {
  name: string;
  run(driver: KillDriver): Promise<void>;
}

const NOTHING_LEFT = { holds: 0, runs: 0, steps: 0 };

export const killScenarios: KillScenario[] = [
  {
    name: "a run killed once is delivered again and finishes",
    async run(driver) {
      const state = await driver.ask("go");
      expect(state.deliveries).toBe(2);
      // The finished tool is not run again; the one that was cut off is, with the same call id.
      expect(state.calls.map((call) => call.tool)).toEqual(["count", "crash", "crash"]);
      expect(state.calls[1]!.callId).toBe(state.calls[2]!.callId);
      expect(state.replies).toEqual(["Both tools have run."]);
      expect(state.jobs).toEqual(["done"]);
      expect(state.left).toEqual(NOTHING_LEFT);
    },
  },
  {
    name: "a run killed on every delivery is given up, and the asker is told",
    async run(driver) {
      const state = await driver.ask("always");
      expect(state.deliveries).toBe(MAX_INTERRUPTIONS + 1);
      expect(state.calls.map((call) => call.tool)).toEqual(["count", ...Array.from({ length: MAX_INTERRUPTIONS }, () => "crash")]);
      expect(new Set(state.calls.slice(1).map((call) => call.callId)).size).toBe(1);
      expect(state.replies).toEqual(["Something went wrong while answering; please try again."]);
      expect(state.jobs).toEqual(["failed"]);
      expect(state.left).toEqual(NOTHING_LEFT);
    },
  },
];
