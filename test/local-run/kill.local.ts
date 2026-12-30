/**
 * The Cloudflare driver of the kill scenarios: starts worker.ts under `wrangler dev`, where a real local queue
 * does the redelivery, asks over HTTP and reads the state back. Not part of `npm test`: `npm run test:local-run`.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it } from "vitest";
import type { KillState } from "../support/kill/agent.js";
import { killScenarios, type KillDriver } from "../support/kill/scenarios.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const PORT = Number(process.env.PORT ?? 8795);
const URL_BASE = `http://localhost:${PORT}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(what: string, seconds: number, check: () => Promise<T | undefined>): Promise<T> {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(500)) {
    const found = await check().catch(() => undefined);
    if (found !== undefined) return found;
  }
  throw new Error(`${what} did not happen within ${seconds} s`);
}

let running: { wrangler: ChildProcess; data: string } | undefined;

async function stop() {
  if (!running) return;
  const { wrangler, data } = running;
  running = undefined;
  // Wrangler stops its runtime processes itself when asked to end.
  const ended = new Promise((resolve) => wrangler.once("exit", resolve));
  wrangler.kill("SIGTERM");
  await ended;
  await rm(data, { recursive: true, force: true });
}

async function wranglerDriver(): Promise<KillDriver> {
  const data = await mkdtemp(join(tmpdir(), "agent-sdk-local-run-"));
  const wrangler = spawn(join(here, "../../node_modules/.bin/wrangler"), ["dev", "--local", "--port", String(PORT), "--persist-to", data], {
    cwd: here,
    env: { ...process.env, WRANGLER_HIDE_BANNER: "true" },
    stdio: "ignore",
  });
  running = { wrangler, data };
  await until("wrangler dev starting", 60, async () => (await fetch(`${URL_BASE}/test/state`)).status);
  return {
    async ask(text) {
      const asked = await fetch(`${URL_BASE}/test/ask?text=${encodeURIComponent(text)}`);
      if (!asked.ok) throw new Error(`asking failed: ${asked.status}`);
      // A job that is still running or waiting for its next delivery is `claimed`.
      return until("the job ending", 90, async () => {
        const response = await fetch(`${URL_BASE}/test/state`);
        if (!response.ok) return undefined;
        const state = (await response.json()) as KillState;
        return state.jobs.length > 0 && state.jobs.every((status) => status !== "claimed") ? state : undefined;
      });
    },
    close: stop,
  };
}

afterEach(stop);

describe("a consumer killed in the middle of a run, on wrangler dev", () => {
  for (const scenario of killScenarios) it(scenario.name, async () => scenario.run(await wranglerDriver()));
});
