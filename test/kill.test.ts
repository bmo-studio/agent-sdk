import { describe, it } from "vitest";
import { MAX_INTERRUPTIONS } from "../src/index.js";
import { createHarness } from "../src/testing/index.js";
import { killAgent, killLog, killModel } from "./support/kill/agent.js";
import { killScenarios, type KillDriver } from "./support/kill/scenarios.js";
import { mortalStore } from "./support/mortal-store.js";

/**
 * The Node driver: the in-memory harness is the host. A kill closes the store to the dying consumer, and the
 * driver plays the queue, handing the job over again up to MAX_INTERRUPTIONS times.
 */
async function nodeDriver(): Promise<KillDriver> {
  const mortal = mortalStore();
  const log = killLog(mortal.sql);
  const agent = killAgent({
    log,
    kill: async () => {
      mortal.kill();
      throw new Error("the consumer died");
    },
  });
  const harness = await createHarness({ agent, model: killModel, store: mortal.store });
  await harness.start();
  const deliver = async (handle: () => Promise<unknown>) => {
    await log.delivery();
    return handle().then(
      () => true,
      () => false,
    );
  };
  return {
    async ask(text) {
      let acked = await deliver(() => harness.say(text, { as: harness.staff }));
      for (let retry = 0; !acked && retry < MAX_INTERRUPTIONS; retry++) {
        mortal.revive();
        acked = await deliver(() => harness.redeliver());
      }
      mortal.revive();
      return log.state(harness.repliesAfter().map((message) => message.content ?? ""));
    },
    close: async () => {},
  };
}

describe("a consumer killed in the middle of a run, on the Node harness", () => {
  for (const scenario of killScenarios) it(scenario.name, async () => scenario.run(await nodeDriver()));
});
