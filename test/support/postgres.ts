import { execFileSync } from "node:child_process";
import pg from "pg";

export interface TestPostgres {
  url: string;
  stop(): void;
}

const IMAGE = process.env.AGENT_SDK_TEST_PG_IMAGE ?? "postgres:16-alpine";

/** Starts a throwaway Postgres in Docker, or returns a reason it cannot. */
export async function startPostgres(): Promise<TestPostgres | string> {
  if (process.env.AGENT_SDK_TEST_PG_URL) return { url: process.env.AGENT_SDK_TEST_PG_URL, stop: () => {} };
  try {
    execFileSync("docker", ["info"], { stdio: "ignore", timeout: 10_000 });
  } catch {
    return "Docker is not available; set AGENT_SDK_TEST_PG_URL to run the sqlReadonly tests against a Postgres";
  }
  const name = `agent-sdk-test-${process.pid}-${Date.now()}`;
  try {
    execFileSync("docker", ["run", "-d", "--rm", "--name", name, "-e", "POSTGRES_PASSWORD=test", "-p", "127.0.0.1::5432", IMAGE], { stdio: "ignore", timeout: 120_000 });
  } catch (error) {
    return `could not start ${IMAGE} in Docker: ${String(error)}`;
  }
  const stop = () => {
    try {
      execFileSync("docker", ["rm", "-f", name], { stdio: "ignore" });
    } catch {
      // already gone
    }
  };
  const port = execFileSync("docker", ["port", name, "5432/tcp"]).toString().trim().split(":").pop();
  const url = `postgres://postgres:test@127.0.0.1:${port}/postgres`;
  for (let attempt = 0; attempt < 60; attempt++) {
    const client = new pg.Client({ connectionString: url });
    try {
      await client.connect();
      await client.query("select 1");
      await client.end();
      return { url, stop };
    } catch {
      await client.end().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  stop();
  return "Postgres in Docker did not become ready";
}
