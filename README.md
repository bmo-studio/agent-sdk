# @bmo-studio/agent-sdk

A secure-by-default SDK for always-on chat agents. You describe one agent with `defineAgent`; the
runtime answers staff on Discord with Claude, through a plain tool loop, behind guardrails the agent
cannot turn off. The first host is Cloudflare Workers.

```
src/
  ports.ts            the eight ports a host implements
  runtime/            defineAgent, defineTool, the agent loop and its guardrails
  model/              ModelClient, and Claude behind it
  channels/discord/   gateway protocol, REST helpers, message routing
  toolkits/           sql-readonly, ga4-report, mcp-client
  store-sql/          one SQLite schema (D1) for limits, confirmations, schedules, jobs and audit
  hosts/cloudflare/   createWorker: gateway Durable Object, queue consumer, cron, McpContainer
  testing/            fake Discord, scripted model, harness, scenario and eval runners
examples/echo/        a throwaway agent with worker.ts and wrangler.jsonc
```

Package exports: `@bmo-studio/agent-sdk` (core), `@bmo-studio/agent-sdk/cloudflare` (host) and
`@bmo-studio/agent-sdk/testing`.

## Define an agent

```ts
import { defineAgent, defineTool, ga4Report, mcpTools, sqlReadonly, z } from "@bmo-studio/agent-sdk";

const releaseNote = defineTool({
  name: "release_note",
  description: "Posts a release note to the changelog.",
  input: z.object({ title: z.string().max(120), body: z.string().max(4000) }),
  effect: "write", // runs only after the asker clicks Confirm
  preview: (input) => `Post release note "${input.title}"`,
  run: async (ctx, input) => {
    const token = ctx.secrets.require("CHANGELOG_TOKEN");
    // ...
    return { posted: true };
  },
});

export const agent = defineAgent({
  name: "product-manager",
  prompt: "You are the product manager's assistant. Answer from the data; say when you are unsure.",
  access: {
    guild: "123456789012345678",
    channels: ["234567890123456789"],
    roles: ["345678901234567890"],
  },
  tools: [
    sqlReadonly({ name: "query_app_db", source: "app", maxRows: 200, statementTimeoutMs: 10_000 }),
    ga4Report({ name: "analytics", property: "123456789", credentials: "GA4_SERVICE_ACCOUNT" }),
    mcpTools({
      service: "gitea",
      allow: ["list_repo_issues", "get_issue_by_index", "create_issue"],
      read: ["list_repo_issues", "get_issue_by_index"],
    }),
    releaseNote,
  ],
  policy: {
    scrub: { patterns: [{ label: "student id", pattern: /\bHS\d{6}\b/ }] },
    limits: { steps: 8, questionsPerHour: 20, maxTokens: 200_000 },
  },
  schedules: { enabled: true, tools: ["query_app_db", "analytics"] },
  audit: { retentionDays: 30 },
});
```

- `sqlReadonly` lets the model write SQL. It accepts one `SELECT`/`WITH`/`VALUES`/`TABLE` statement,
  runs it in a read-only transaction with a statement timeout, and reads it through a cursor capped at
  `maxRows + 1`, returning rows plus `truncated`. The host sends every query with Postgres's extended
  protocol, which also refuses a second statement. Give the source a role that can only read what the
  agent may see.
- `ga4Report` calls the GA4 Data API `runReport`. It signs the service-account JWT (RS256) with Web
  Crypto, caches the token and asks only for `analytics.readonly`. `credentials` names a secret.
- `mcpTools` is a Streamable HTTP MCP client over the Services port. It calls `tools/list`, exposes only
  the `allow` list with the server's own schemas, and sends every allowed tool not listed under `read` through Confirm/Cancel. Server annotations such as `readOnlyHint` are not trusted.

## Host it on Cloudflare

```ts
// worker.ts
import { createWorker, McpContainer } from "@bmo-studio/agent-sdk/cloudflare";
import { agent } from "./agent";

const worker = createWorker(agent, {
  claude: { model: "claude-opus-5-5", effort: "medium" },
  bindings: {
    sources: { app: "APP_DB" },          // SqlSource name -> Hyperdrive binding
    services: { gitea: "GITEA_MCP" },    // Services name -> Container (or service) binding
    secrets: ["GA4_SERVICE_ACCOUNT", "CHANGELOG_TOKEN"], // the only secrets tools can read
  },
});

export class Gateway extends worker.Gateway {}

export class GiteaMcp extends McpContainer<{ GITEA_ACCESS_TOKEN: string; GITEA_HOST: string }> {
  override allowedHosts = ["gitea.example.com"];
  override entrypoint = ["/app/gitea-mcp", "-t", "http", "--port", "8080"];
  constructor(ctx: ConstructorParameters<typeof McpContainer>[0], env: { GITEA_ACCESS_TOKEN: string; GITEA_HOST: string }) {
    super(ctx, env);
    this.envVars = { GITEA_ACCESS_TOKEN: env.GITEA_ACCESS_TOKEN, GITEA_HOST: env.GITEA_HOST };
  }
}

export default { fetch: worker.fetch, queue: worker.queue, scheduled: worker.scheduled };
```

```jsonc
// wrangler.jsonc
{
  "name": "product-manager-bot",
  "main": "worker.ts",
  "compatibility_date": "2026-12-01",
  "compatibility_flags": ["nodejs_compat"],
  "d1_databases": [{ "binding": "DB", "database_name": "pm-bot", "database_id": "<id>", "migrations_dir": "node_modules/@bmo-studio/agent-sdk/migrations" }],
  "queues": {
    "producers": [{ "binding": "JOBS", "queue": "pm-bot-jobs" }],
    "consumers": [{ "queue": "pm-bot-jobs", "max_batch_size": 1, "max_retries": 0 }]
  },
  "durable_objects": {
    "bindings": [
      { "name": "GATEWAY", "class_name": "Gateway" },
      { "name": "GITEA_MCP", "class_name": "GiteaMcp" }
    ]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Gateway", "GiteaMcp"] }],
  "hyperdrive": [{ "binding": "APP_DB", "id": "<hyperdrive-id>" }],
  "containers": [{ "class_name": "GiteaMcp", "image": "docker.gitea.com/gitea-mcp-server:latest", "max_instances": 1 }],
  "triggers": { "crons": ["* * * * *"] }
}
```

Secrets (`wrangler secret put`): `DISCORD_BOT_TOKEN`, `ANTHROPIC_API_KEY`, and those listed in
`bindings.secrets` or used by a container. Binding names can be changed through `bindings`.
`examples/echo/wrangler.jsonc` is the annotated version.

How the pieces fit:

- **Gateway Durable Object** opens the outbound WebSocket (`fetch` with `Upgrade: websocket`, then
  `accept()`), keeps session id and sequence in its storage for resume, and drives heartbeat, hello
  timeout and reconnect backoff from one alarm. It filters events and enqueues jobs; it never runs the
  agent loop. An outbound socket cannot hibernate, so this object stays awake.
- **Queue consumer** runs the agent loop for each job. Jobs are deduplicated in D1, so a redelivered
  message is answered once; `max_retries` is 0 because an answer is not idempotent.
- **Cron** (every minute) keeps the gateway connected, starts due schedules, expires confirmations and
  purges audit rows older than `retentionDays`.
- **D1** holds the store (`wrangler d1 migrations apply`, and the runtime also applies the schema on
  first use). **Hyperdrive** connections are opened with `pg`.
- The Worker's own `fetch` answers only `/health`. Button clicks arrive over the gateway as
  `INTERACTION_CREATE`, so leave the application's Interactions Endpoint URL empty.

Discord setup: turn on the Message Content intent (Bot > Privileged Gateway Intents) and give the bot
View Channel, Send Messages, Create Public Threads, Send Messages in Threads and Read Message History
in the listed channels.

## Guardrails

Always on; nothing in `defineAgent` turns them off.

| Guardrail | What it does |
| --- | --- |
| Access | Before any model call, a message is ignored unless the guild, the channel (or a thread under it) and one of the member's roles are listed. Refusals are audited. Button clicks need the guild and a role, and only the original asker can confirm. |
| Limits | `steps` model calls and `maxTokens` tokens (input and output) per question; `questionsPerHour` per asker. |
| Result size | Every tool result is cut to `resultRows` (200) rows and `resultBytes` (16 KiB) before the model sees it, with a note saying what was cut. |
| Scrubber | Every reply is scrubbed: emails, international and local phone numbers, long hex ids, UUIDs, signed URLs and lat/long pairs, plus the agent's `scrub.patterns`. |
| Mentions | Every Discord send and edit carries `allowed_mentions: { parse: [] }`, and `@everyone`/`@here` are defused in the text too. |
| Writes | A tool with `effect: "write"` (and every allowed MCP tool not listed under `read`) posts a preview with Confirm and Cancel and runs only when the asker clicks Confirm within `confirmMinutes` (15). Pending confirmations are stored with their expiry. |
| Schedules | Off by default. When on, `schedule_create` (itself a confirmed write) makes schedules that use only `schedules.tools`, run at most hourly, expire after 30 days and count against the creator's hourly limit. Scheduled runs get no schedule tools. |
| Audit | A row for every message, tool call (with arguments), refusal, confirmation and reply, purged after `retentionDays`. |
| Model input | Only the prompt, the thread (up to 50 messages, the replied-to message, up to 4 images) and tool results. Secrets, ids and configuration stay out of the context. |

## Ports

`src/ports.ts` defines `ChatConnection`, `JobQueue`, `SqlStore`, `Scheduler`, `SqlSource`, `Services`,
`Secrets` and `Tracer` (optional; `noopTracer` by default). A host builds one typed config object
(`hostConfig` on Cloudflare); nothing else reads the environment. Code outside `src/hosts/` uses only
web-standard APIs, `pg` (through the `SqlSource` port) and the model SDK: `tsconfig.core.json` has no
Node or Workers types, so a stray `node:` or `cloudflare:` import fails `npm run typecheck`, and ESLint
rejects it too. A Node host can be added later as another implementation of the same ports.

The model sits behind `ModelClient` (`claude()` is the Claude implementation: `claude-opus-5-5`,
adaptive thinking, effort `medium`, prompt caching on the system prompt and tools, streaming, and
server-side refusal fallbacks with `fallbacks: "default"`; pass `fallbacks: false` to turn them off).
An OpenAI client would implement the same interface.

## Testing

```ts
import { callTool, createHarness, nodeSqliteStore, reply, scriptedModel } from "@bmo-studio/agent-sdk/testing";

const model = scriptedModel(callTool("query_app_db", { sql: "select 1" }), reply("One."));
const h = await createHarness({ agent, model, store: nodeSqliteStore(), sql: mySource });
await h.start();
const question = await h.say("how many?", { as: h.staff });
expect(h.repliesAfter(question)[0]?.content).toBe("One.");
```

The harness runs messages through the real gateway, router, job, runtime and store against a fake
Discord gateway and REST API, with a clock the test moves (`h.tick(ms)` runs the cron). `runScenarios`
runs named scenarios on fresh harnesses; `runEvals` is a skeleton for grading answers from a real model.

```
npm run build        # dist/ and migrations/
npm run typecheck    # portable core, Node side, Workers side
npm run lint
npm test             # Node tests, then the host tests inside workerd (@cloudflare/vitest-plugin)
```

The `sqlReadonly` tests start a throwaway `postgres:16-alpine` in Docker, or use
`AGENT_SDK_TEST_PG_URL`; without either they are skipped with a message.
