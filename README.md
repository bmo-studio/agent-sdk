# @bmo-studio/agent-sdk

A secure-by-default SDK for always-on chat agents. You describe one agent with `defineAgent`: its
prompt, who may talk to it, its tools and its limits. The runtime answers in chat through a plain
tool loop, behind guardrails the agent cannot turn off.

The core knows nothing about any one chat platform, model provider or hosting platform. Each comes in
through a small interface, and the package ships one implementation of each:

| Kind | Interface | Implemented | Import |
| --- | --- | --- | --- |
| Channel | `Channel` (inbound session or webhook + `ChatApi`) | Discord, over the gateway WebSocket; Zalo, by webhook | `@bmo-studio/agent-sdk/channels/discord`, `@bmo-studio/agent-sdk/channels/zalo` |
| Model | `ModelClient` | Claude, OpenAI | `@bmo-studio/agent-sdk/models/claude`, `@bmo-studio/agent-sdk/models/openai` |
| Host (runtime) | the nine ports in `ports.ts` | Cloudflare Workers | `@bmo-studio/agent-sdk/hosts/cloudflare` |

The core is `@bmo-studio/agent-sdk`; the test kit is `@bmo-studio/agent-sdk/testing`.

```
src/
  ports.ts            the nine ports a host implements
  admin/              the admin UI as served; its source is admin-ui/ at the root
  api/                the management REST API (prompt, memory, triggers, schedules, model, tools, MCP servers), over web-standard Request and Response
  runtime/            defineAgent, defineTool, Channel, the agent loop and its guardrails
  models/             ModelClient, switchableModel, modelFromConfig, models/claude and models/openai
  channels/           channels/discord and channels/zalo
  hosts/              hosts/cloudflare (and a pg SqlSource shared by hosts)
  evals/              defineEvals, the runner and the results the API serves
  toolkits/           sql-readonly, ga4-report, mcp-client
  store-sql/          one SQLite schema for limits, confirmations, schedules, admin settings, jobs and audit
  testing/            fake channel, scripted model, harness, scenario and eval runners
examples/echo/        a throwaway agent with worker.ts and wrangler.jsonc
```

## Define an agent

```ts
import { defineAgent, defineTool, ga4Report, sqlReadonly, z } from "@bmo-studio/agent-sdk";

const releaseNote = defineTool({
  name: "release_note",
  description: "Posts a release note to the changelog.",
  input: z.object({ title: z.string().max(120), body: z.string().max(4000) }),
  approval: "confirm", // runs only after the asker clicks Confirm; "auto" runs at once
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
  // Ids in the channel's own terms: the workspace (a Discord server, a Slack team), channels and roles.
  // Leave `roles` out (or empty) to let anyone who can post in the listed channels use the agent.
  access: {
    workspace: "123456789012345678",
    channels: ["234567890123456789"],
    roles: ["345678901234567890"],
  },
  tools: [
    sqlReadonly({ name: "query_app_db", source: "app", maxRows: 200, statementTimeoutMs: 10_000 }),
    ga4Report({ name: "analytics", property: "123456789", credentials: "GA4_SERVICE_ACCOUNT" }),
    releaseNote,
  ],
  policy: {
    limits: { steps: 8, questionsPerHour: 20, maxTokens: 200_000 },
  },
  schedules: {
    enabled: true,
    tools: ["query_app_db", "analytics"],
    timezone: "Asia/Ho_Chi_Minh",
    definitions: [
      {
        key: "weekly-signups",
        name: "Weekly sign-ups",
        cron: "0 9 * * 1", // Mondays 09:00 in `timezone`
        channel: "234567890123456789",
        prompt: "How many people signed up last week, and how does it compare with the week before?",
        tools: ["query_app_db"],
      },
    ],
  },
  audit: { retentionDays: 30 },
});
```

- `sqlReadonly` lets the model write SQL. It accepts one `SELECT`/`WITH`/`VALUES`/`TABLE` statement,
  runs it in a read-only transaction with a statement timeout, and reads it through a cursor capped at
  `maxRows + 1`, returning rows plus `truncated`. Hosts send every query with Postgres's extended
  protocol, which also refuses a second statement. Give the source a role that can only read what the
  agent may see.
- `ga4Report` calls the GA4 Data API `runReport`. It signs the service-account JWT (RS256) with Web
  Crypto, caches the token and asks only for `analytics.readonly`. `credentials` names a secret.

The tools of MCP servers are not listed in code: admins add the servers in the admin UI (see MCP servers).

## Host it

A host wires an agent to its channels (see [Several platforms](#several-platforms)) and one model. With the implemented ones (Discord, Claude or
OpenAI, Cloudflare Workers):

```ts
// worker.ts
import { discordChannel } from "@bmo-studio/agent-sdk/channels/discord";
import { createWorker, McpContainer } from "@bmo-studio/agent-sdk/hosts/cloudflare";
import { agent } from "./agent";

export { ContainerProxy } from "@bmo-studio/agent-sdk/hosts/cloudflare"; // required with an McpContainer

const worker = createWorker(agent, {
  channel: discordChannel({ tokenSecret: "DISCORD_BOT_TOKEN" }),
  model: { provider: "claude", effort: "medium" }, // or set the MODEL_* vars; see Models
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
    "consumers": [{ "queue": "pm-bot-jobs", "max_batch_size": 1, "max_retries": 3 }]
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

Secrets (`wrangler secret put`): `AGENT_ADMIN_TOKEN`, whatever the channel reads (here `DISCORD_BOT_TOKEN`), plus those
listed in `bindings.secrets` or used by a container. The channel and model can read any of the Worker's secrets; tools
get only `bindings.secrets`. The model's API key is not one of them: enter it on the admin UI's Model page (see Models).
`examples/echo/wrangler.jsonc` is the annotated version.

### Cloudflare Workers host

- **Gateway Durable Object** holds the socket channel's session. It opens the outbound WebSocket (`fetch`
  with `Upgrade: websocket`, then `accept()`), keeps resume state in its storage, and drives heartbeat,
  hello timeout and reconnect backoff from one alarm. It enqueues jobs and never runs the agent loop.
  An outbound socket cannot hibernate, so this object stays awake.
- **Queue consumer** runs the agent loop for each job and acks it once it has ended, whatever its outcome. A
  consumer that dies first acks nothing, so the queue delivers the job again and the next consumer goes on with
  it (see Restarts). `max_retries` is 3: the fourth delivery is the one that gives up and tells the asker. Jobs
  are deduplicated in the store, so a second copy of a job is handled once.
- **Cron** (every minute) keeps the gateway connected, starts due schedules, expires confirmations and
  purges audit rows older than `retentionDays`.
- **D1** is the `SqlStore` (`wrangler d1 migrations apply`; the runtime also applies the schema on
  first use). **Hyperdrive** connections are opened with `pg`. **Containers** run MCP servers through
  `McpContainer`, with internet off except `allowedHosts` and no route other than the binding. The Worker must
  export `ContainerProxy` (re-exported from `hosts/cloudflare`): `allowedHosts` routes the container's outbound
  traffic through it, and without it every container start fails.
- **Webhook channels** receive their events at `POST /channels/<name>`, up to 256 KiB each. The channel checks that the
  platform sent the event and enqueues a job; the answer comes from the queue consumer.
- The Worker's own `fetch` also answers `/health` and, once the `AGENT_ADMIN_TOKEN` secret holds a token of at least
  32 characters, the management API under `/api/v1` (see Schedules). `createWorker(agent, { api: { tokenSecret,
  corsOrigins } })` renames the secret or lets a browser UI call it; `api: false` turns it off. `encryptionKeySecret`
  renames the `AGENT_ENCRYPTION_KEY` secret (see MCP servers). With the API comes
  the admin UI at `/admin` (see Admin UI); `api: { ui: false }` leaves it out.

### Several platforms

One agent can answer on several chat platforms, with the same prompt, tools, limits and admin UI. Pass the host a list
of channels, and give the agent the ids of each one after the first under `access.platforms`, by the channel's name:

```ts
defineAgent({
  // ...
  access: {
    workspace: "123456789012345678", // the first channel's ids, as they are
    channels: ["234567890123456789"],
    platforms: { zalo: { channels: ["1a2b3c4d5e", "zgr-9f8e7d6c5b"] } }, // also `workspace` and `roles`, if the platform has them
  },
});
createWorker(agent, { channel: [discordChannel(), zaloChannel()] });
```

- Everywhere else, the ids of a further platform start with its name: `zalo:1a2b3c4d5e` in triggers, schedules, the admin UI, the
  audit log and a tool's `ctx.channelId`. The first channel's ids never change, so an agent keeps its schedules and history
  when a platform is added. Do not reorder the channels later: the saved ids would then belong to the wrong platform.
- Each platform has its own allowlist, and a person's hourly limit counts separately on each.
- On Cloudflare exactly one channel must be a socket channel, such as Discord; the others receive webhooks.

### Discord channel

Answers an @mention, a reply to one of its messages, or a message in a thread it opened; each new
question opens a thread. The model sees up to 50 thread messages, the replied-to message and up to 4
images. Button clicks arrive over the gateway, so leave the application's Interactions Endpoint URL
empty. Turn on the Message Content intent and give the bot View Channel, Send Messages, Create Public
Threads, Send Messages in Threads and Read Message History in the listed channels.

### Zalo channel

For a bot of the [Zalo Bot Platform](https://bot.zapps.me/docs/), not an Official Account. It answers every message in a
private chat, and a message in a group that mentions it or replies to it (Zalo passes on no others). A chat's id is the person's id, or
starts with `zgr-` for a group.

Zalo bots have no threads, buttons, edits or history, so on Zalo:

- **Context** is the last 20 questions and answers of the chat from the last 2 hours, read from the agent's own audit log,
  which for this also keeps the sender's name and the links of photos. What a message quotes is not known: Zalo does not send it.
- **A photo without a caption** gets no answer; it goes with the next question in that chat, because Zalo can deliver the two apart.
- **Confirm tools are left out**, as nobody can press Confirm.
- Stickers, voice messages and files are ignored. Answers are sent as Zalo's Markdown.

Set it up once:

1. Create the bot in Zalo with "Zalo Bot Manager". `ZALO_BOT_TOKEN` is its token; `ZALO_WEBHOOK_SECRET` is any random text of
   32 characters or more (Zalo takes 8 to 256).
2. Deploy, then tell Zalo where to send the events:

   ```bash
   curl "https://bot-api.zaloplatforms.com/bot$ZALO_BOT_TOKEN/setWebhook" \
     --json "{\"url\": \"https://<worker>/channels/zalo\", \"secret_token\": \"$ZALO_WEBHOOK_SECRET\"}"
   ```

   The Runtime page then shows Zalo as connected.
3. Anyone on Zalo can write to the bot, so it answers only the chats in `access.platforms.zalo.channels`. To add someone, let
   them write once: the audit log's `refusal` row has their chat's id. The ids are different for every bot.

The free plan sends 3,000 messages a month to at most 50 people and 3 groups. When the quota is spent, answers fail until it renews.

### Models

A model is chosen by data, so switching provider needs no provider code in the agent. `createWorker`'s
`model` takes a `ModelConfig`:

| Field | Values |
|---|---|
| `provider` | `"claude"` or `"openai"` |
| `model` | the provider's model id; Claude defaults to `claude-opus-5-5`, OpenAI needs one |
| `effort` | `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"` or `"max"`, mapped to the provider's nearest |
| `apiKeySecret` | the secret holding the key, only for `api: false` and `modelFromConfig`; defaults `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` |
| `baseURL` | a proxy or compatible endpoint |

The Worker's vars `MODEL_PROVIDER`, `MODEL_NAME`, `MODEL_EFFORT` and `MODEL_API_KEY_SECRET` override
the config, and leaving `model` out lets them alone choose. When `MODEL_PROVIDER` names another
provider than the config, only the config's effort carries over. So this deploys on OpenAI with no
model code at all, once its key is entered on the Model page:

```jsonc
"vars": { "MODEL_PROVIDER": "openai", "MODEL_NAME": "gpt-6-luna", "MODEL_EFFORT": "medium" }
```

Effort on OpenAI passes through as `reasoning.effort` (the current models take no `minimal`). On Claude, `minimal`
becomes `low`; the rest pass through. With no effort set, Claude uses `medium` and OpenAI sends none, so the
model's own default applies.

**Changing it without a deploy.** The config and vars are the *deployment's model*. People can choose another one,
of either provider, on the admin UI's Model page or through the API:

- The choice is kept in the agent's store with its history. It wins over later changes to the config and vars until
  someone goes back to the deployment's model.
- Each question or scheduled run looks the model up once, at its start, and keeps it to the end. A change applies
  from the next one.
- `baseURL` applies to the deployment's provider only.
- Before a choice is saved, the model gets one short request with a tool. If that fails, nothing changes. Going back
  to the deployment's model skips this.
- The effort is saved as the provider's own value and sent as it is; "Model default" sends none.
- The list comes from the provider with the agent's key, newest first, and is kept for an hour. Anthropic's has the
  models that take images and adaptive thinking, with the effort levels each supports. OpenAI reports no
  capabilities, so its list goes by name and offers every effort level: `gpt-`, a version and at most one tier name
  (`gpt-6-luna`), without specialized ones (live, codex, audio, image and so on). `GENERAL` and `SPECIALIZED` in
  `models/openai` hold the rule. The model in use is always listed.
- If the chosen provider loses its key, questions fail until someone fixes it. The agent never switches
  provider on its own, as that would send its data to another company.

**Provider keys.** Each provider's API key is entered, replaced and removed on the Model page, and comes from nowhere
else: key secrets such as `OPENAI_API_KEY` are ignored. **A new agent cannot answer until someone enters a key.** Only a
Worker with `api: false`, which has no such page, reads its key from `apiKeySecret`.


- A key is saved only once the provider lists its models for it. It then applies from the next question in every
  isolate, with no deploy.
- The key of the provider in use cannot be removed, only replaced. Removing a key does not revoke it at the provider.
- Keys are write-only: no response, log, trace or audit row holds one. The page shows who saved it and when. Tools
  get neither the store nor the key.
- In the store (`agent_provider_keys`) a key is encrypted with AES-256-GCM and bound to its agent and provider. The
  encryption key is derived from `AGENT_ENCRYPTION_KEY`, or from the admin token when that is not set. **Changing the
  secret that encrypted it makes a saved key unreadable:** questions fail until it is entered again.
  Adding `AGENT_ENCRYPTION_KEY` later does not, but only keys saved from then on use it.

Other hosts pass `switchableModel(secrets, config)` from `@bmo-studio/agent-sdk/models` to `createRuntime`, or
`modelFromConfig(secrets, config)` for a client that stays as configured. Either
provider can be built directly: `claude({ apiKey, model?, effort? })` or `openai({ apiKey, model, effort? })`.
`createWorker` also still takes a function `(secrets) => ModelClient`, for a client of your own; the Model page is
then read-only.

**Claude** (`models/claude`): `claude()` defaults to `claude-opus-5-5` with adaptive thinking, effort `medium`, prompt caching on the
system prompt and tools, and streaming. Server-side refusal fallbacks (`fallbacks: "default"`) are on, except
for Claude Haiku, which has none;
pass `fallbacks: false` to turn them off.

**OpenAI** (`models/openai`): `openai()` calls the Responses API with `fetch`, so it adds no dependency.
Reasoning models refuse function tools with `reasoning_effort` on Chat Completions, so this is the API that
lets them use tools. It sends `instructions`, tools as functions, tool results as `function_call_output`
items before the user's next words (an error result is prefixed `Error: `), images as `input_image`,
`max_output_tokens` and `reasoning.effort`. Nothing is stored at OpenAI (`store: false`): reasoning comes
back encrypted (`include: ["reasoning.encrypted_content"]`) and each response's output items are replayed
with the history, so tool calls keep the reasoning that led to them. A refusal or `content_filter` stops as
`refusal`, `max_output_tokens` as `max_tokens`. A 429 or 5xx is retried twice, after 1 s and 2 s
(`retries`, `retryDelayMs`).

## Prompt

`prompt` in `defineAgent` is either a string, fixed in code, or an object that people can change through the admin
API and UI:

```ts
prompt: {
  default: "You answer questions about Acme's product and its users.",
}
```

The `default` is used until someone saves another text. From then on the saved text is used, from the next question
and across deploys, and changes to `default` have no effect until someone goes back to it. The admin
API shows the text, so put nothing secret in it.

Editing the prompt does not change the SDK's own rules, `access`, the tools or the limits. It does change how the
agent behaves for everyone, so whoever holds the admin token can steer it.

## Triggers

A trigger is what makes the agent run. This section is about message triggers; runs at set times are
[schedules](#schedules), which have their own settings and API. A message trigger holds the instructions and tools for
its runs, which get the agent's prompt first (who it is, what holds for every run), then the trigger's prompt as their task:

```ts
triggers: [
  {
    key: "discord-message", // stable: the saved prompts, runs and pause belong to it
    name: "Discord messages",
    on: "message", // someone mentions the agent, replies to it or writes in one of its threads
    prompt: { default: "Answer the question. File an issue when the message asks for one." },
    tools: ["query_app_db", "create_issue"], // the only tools these runs get
  },
],
```

- `channels` limits a trigger to some of `access.channels`; leave it out for all. A channel has at most one message trigger, and
  one that no trigger covers is answered with the agent's prompt and all its tools. So is every channel of an agent
  without triggers.
- The prompt is a string or an editable one, with versions and a way back to the default, exactly like
  [the agent's](#prompt). Everything else about a trigger changes only in code.
- **Pause** (admin UI or API) makes the agent silent in the trigger's channels: it does not fall back to answering without
  the trigger. Each message it ignores is audited as a `refusal` with reason `paused`. Confirm buttons already posted keep working.
- **Runs**: each message a trigger ran on is kept for `audit.retentionDays` with its start, how long it took, its status
  (`answered`, `refused` by the hourly limit or the model, `failed`) and which tools it used, or the error. The history holds
  neither the question nor the answer.
- Schedules do not get a trigger's prompt or tools. `access`, the limits and Confirm apply to a trigger's runs as to any other.
- A tool name the agent does not have is refused by `defineAgent`, or logged on each run when a toolkit or an MCP server (`<server>_<tool>`) could provide it.

## Tools

`defineAgent({ tools })` decides which tools exist and what they do. The admin API and UI can only restrict them, from
the next question and without a deploy:

- **Turn one off, and on again.** The model no longer gets it, and a Confirm already posted for it no longer runs it. An
  answer that is already running keeps the tools it started with.
- **Add Confirm** to a tool that runs at once in code. Confirm that the code requires cannot be removed.
- **Change the description** the model reads (1,024 characters at most).

Whatever is not changed follows the code, including later changes to it. Settings are kept by tool name: if a tool is
renamed, the new name starts with the settings in code, and the old settings are listed until someone removes them.

A schedule runs without a tool that is off, and an API or code schedule also without one that now needs Confirm. A run
left with no tool at all is refused, with the reason in its history. `schedule_create` offers only the tools that are on.

### Restarts

A question or a scheduled run survives the death of the consumer that was answering it (a deploy, a crash, the host's
time limit). The runtime keeps each step in the store as it happens: the model's tool calls, the start of each tool and
its result, and the answer before it is posted. A job is acked only when it has ended, so the queue delivers a dead
consumer's job again, and the next consumer goes on after the last kept step:

- A model call that was cut off is made again.
- A tool that had finished is not run again; the model gets the kept result.
- A tool that was cut off runs again. Tools are assumed safe to repeat: one that changes something elsewhere should
  send `ctx.callId`, which is the same for every attempt at one call, as an idempotency key.
- An answer that was kept is posted from its first part that was not, without another model call. If the consumer died
  between posting a part and noting it, that part is posted twice.

A job whose consumer died `MAX_INTERRUPTIONS` (3) times is given up on its next delivery: the asker is told that
something went wrong, and the run is marked failed in its trigger's or schedule's history. The queue must therefore
deliver a job four times (`max_retries: 3`); with fewer, a job that keeps dying ends without a word. The kept steps
are removed when the job ends. Nothing of this makes a tool's effect exactly-once; only the tool can.

This rests on the queue delivering an unacked job again. A host whose queue does not passes no delivery count to
`runtime.handle(job, delivery)`, and a job whose consumer dies there is lost, as before.

Messages in one thread, or in one chat on a platform without threads, are answered one after another: a message that
arrives while an earlier one is being answered waits for it. A job that nobody ended stops holding back its
conversation after an hour.

Not covered: a click on Confirm, which runs a tool that must not run twice, and the admin chat, whose answer ends with
its request.

## MCP servers

Admins add MCP servers in the admin UI or over the API, without a deploy. The agent's code does not define any. A server
speaks Streamable HTTP and is one of:

- **Public**: an `https://` address with a public host name. IP addresses, `localhost` and names of private networks
  (`.local`, `.internal` and the like) are refused, and redirects are not followed.
- **Private**: `service://<name>/mcp`, where `<name>` is one of the host's Services, such as an `McpContainer` listed under
  `bindings.services`. Nothing but the agent can reach it. A server that needs credentials of its own gets them from its
  container, so they are not entered here.

Servers are added with a form or as JSON, which holds all of them:

```json
{
  "mcpServers": {
    "docs": {
      "type": "http",
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" },
      "tools": { "search": "auto", "update_page": "confirm" }
    },
    "gitea": { "type": "http", "url": "service://gitea/mcp", "tools": { "list_issues": "auto" } }
  }
}
```

- **Tools** are named after their server (`docs_search`) and stay off until someone turns them on. Each is `confirm`, the
  default in the form, or `auto`. `"disabled": true` turns a whole server off and keeps its settings.
- **Review**: a tool is on only as it was described when someone approved it. If the server changes its description or
  input schema, it turns off until someone approves it again. A server's list of tools is reused for up to 5 minutes, so
  a changed tool can stay on that long, and calls go to the server's new version of it.
- **Tokens** are entered apart from the JSON, which holds a `${NAME}` in every header. They are encrypted (AES-256-GCM)
  with a key from the `AGENT_ENCRYPTION_KEY` secret, at least 32 random characters such as from `openssl rand -base64 32`;
  without it, a token cannot be saved. They are never returned, logged or audited, are removed from the server's answers,
  and go only to the host they were entered for: after moving a server to another host, enter its token again. Changing
  the key makes the saved tokens unreadable, and they must be entered again.
- **Failures**: a server that cannot be reached is left out of answers, shows its error on the page, and is tried again
  after a minute.
- **Schedules and triggers** get only the tools their code lists. List a tool of an MCP server by its full name, such as
  `gitea_list_issues`, in `schedules.tools` or a [trigger](#triggers)'s `tools`; it is used once an admin has added a server
  of that name and turned the tool on (for a schedule, as `auto`). Schedules made in chat cannot use them. In channels that
  no trigger covers, messages get every tool that is on.

What a server returns goes to the model, the model sends it what the agent has read, and a tool on `auto` runs without
anyone confirming it. Whoever holds the admin token can therefore connect the agent to any public server: keep the token
to people you trust with everything the agent reads, and add only servers you trust with it too.

## Memory

`memory: { enabled: true }` in `defineAgent` gives the agent one memory, shared by all its runs. It is off by default.

- **Saving:** a message run gets a built-in `remember` tool, which adds a note or replaces an outdated one at once, without
  Confirm. The agent decides what to save, under a fixed rule in the SDK that the admin cannot edit. A trigger must list
  `remember` in its `tools` for its runs to save. Scheduled runs and the admin chat never can. Turning `remember` off under
  [Tools](#tools) stops all saving; the notes are still read.
- **Reading:** every run, scheduled ones included, gets all the notes in its system prompt as data: one JSON object per line
  inside `<memory>`, so a note's text cannot end the block. The agent's prompt and fresh tool results win over notes.
- **Limits in code:** 500 characters a note, 8,000 in all. When the memory is full, saving is refused until a note is
  replaced, shortened or deleted. A note with an email address or a phone number is refused, as far as patterns can find
  them; names and other personal data are left to the rule.
- **People's notes win:** the agent cannot replace a note that was added or edited in the admin.
- **Where a note came from:** a note from chat keeps a link and the last few messages of the conversation (5 at most, cut to
  300 characters each, emails and phone numbers redacted). Only the admin API shows them; the model never gets them. They are
  kept as long as the note, not for `retentionDays`, and are deleted with it.
- Every save, replacement, edit and deletion is audited as `memory_change`.

Anyone who can talk to the agent can lead it to save a note that every later run reads. Look through the notes in the admin.

## Schedules

A schedule runs a prompt on a timetable and posts the answer in a channel. They are off unless
`schedules.enabled` is true, and a run may only use tools listed in `schedules.tools`. Schedules come from
three places, all in one table:

| Source | Made by | Timing | Ends |
| --- | --- | --- | --- |
| `code` | `schedules.definitions`, matched on every tick: added, updated, removed | cron | never; delete the definition |
| `api` | the REST API | cron | never; delete it |
| `chat` | `schedule_create` in a thread (the asker confirms); `schedules.chat: false` leaves these tools out | every 1 to 168 hours | after 30 days |

- **Cron**: five fields (`minute hour day month weekday`, with ranges, steps, lists and names), read in
  `timezone` (IANA, default `schedules.timezone`, itself default `UTC`) with DST handled. Runs closer together
  than `schedules.minIntervalMinutes` (default 60) are refused. A run that was missed, while the Worker was
  down or the schedule paused, is skipped, not caught up.
- **Prompt**: the prompt of a `code` or `api` schedule is an instruction: it goes in the system prompt. A `chat`
  schedule's prompt is treated as data, like any question. Every run is told the current date and time in the
  schedule's time zone.
- **Changing a code schedule's prompt**: the admin UI and API can replace it without a deploy. The saved text is used
  from the next run and wins over later changes in code until someone goes back to the prompt in code. It is kept even
  while the definition is left out of the code. Everything else about a code schedule changes only in code.
- **Quiet**: with `quiet: true`, the model is told to answer `NOTHING_TO_REPORT` when there is nothing to report,
  and then nothing is posted. Say in the prompt when that is; otherwise it means nothing needs attention. Use it
  for "ping us only if something needs action" reports.
- **Who runs it**: a chat schedule runs as its creator and counts against their hourly limit. API and code
  schedules run as the schedule itself, share `schedules.maxRunsPerDay` (default 24), and drop tools that need
  Confirm, since nobody is there to click.
- **Every run** re-checks that its channel (or the thread's parent) is still in `access.channels`, and is kept
  in a run history (`posted`, `quiet`, `refused`, `failed`) with the audit rows.

### Management API

`createAdminApi(runtime, { token, corsOrigins? })` from `@bmo-studio/agent-sdk/api` (the Cloudflare host
mounts it at `/api/v1`) returns a handler over web-standard `Request` and `Response`. Every call needs
`Authorization: Bearer <token>`; `X-Agent-Actor: <name>` records who acted in the audit log (default `api`).

| Method and path | Does |
| --- | --- |
| `GET /agent` | the agent's name, channels, retention, whether it has a memory, schedule settings and the tools a schedule may use |
| `GET /runtime` | where the agent runs: the host, its components, whether each channel is connected, and when its clock last ticked |
| `POST /chat` | answers `{ messages: [{ role, text }] }`, the conversation with the question last, as Server-Sent Events (see Chat); 429 over the hourly limit |
| `POST /chat/confirmations/:id` | `{ action: "confirm" \| "cancel" }` for a tool call of the chat; returns how the tool ended, or 409 when it was already answered or expired |
| `GET /prompt` | the system prompt in use, its version and the default from code |
| `PUT /prompt` | saves `{ text, version }`: `version` is the one the edit started from (409 if it is no longer the latest), `text: null` goes back to the default |
| `GET /prompt/history` | the saved versions, newest first |
| `GET /triggers`, `GET /triggers/:key` | the message triggers: channels, tools, whether each is on, and its last run |
| `POST /triggers/:key/pause`, `/resume` | silences the agent in the trigger's channels, or lets it answer again |
| `GET /triggers/:key/runs?limit=` | its latest runs, newest first |
| `GET`, `PUT /triggers/:key/prompt`, `GET /triggers/:key/prompt/history` | the same as `/prompt` for a trigger's prompt |
| `GET /model` | the provider, model and effort in use, their version, the deployment's model, and for each provider whether it has a usable key, and who saved it and when |
| `PUT /model` | checks and saves `{ choice: { provider, model, effort? }, version }`: 409 as for the prompt, 422 `check_failed` with the provider's message when the check fails; `choice: null` goes back to the deployment's model |
| `GET /model/options?refresh=true` | each provider's models and effort values, or why its list failed; `refresh` skips the hour's cache |
| `GET /model/history` | the last 50 changes, newest first |
| `PUT /model/keys/:provider` | checks and saves `{ key }`: 422 `check_failed` when the provider refuses it. No call returns a key |
| `DELETE /model/keys/:provider` | removes a saved key: 409 while its provider is in use |
| `GET /tools` | the tools in code with their settings and where they are used, settings whose tool is gone (`unused`), and toolkits that did not load (`errors`) |
| `PUT /tools/:name` | saves `{ enabled, approval, description, version }`; `null` follows the code, `approval` can only add `confirm`, and `version` works as for the prompt. All nulls for a tool that is gone removes its settings |
| `GET /tools/:name/history` | the saved versions, newest first |
| `GET /mcp-servers` | the servers in code and added here with their connection and tools, the `config` to edit, its `version` and the approved `hosts`. Tokens show only as a name and a date |
| `POST /mcp-servers/check` | the same, after asking every server again |
| `POST /mcp-servers/preview` | what saving would change, the tools it turns on (`review`) with their fingerprints (`reviewed`), and `warnings`; saves nothing |
| `PUT /mcp-servers` | saves `{ config, secrets?, reviewed?, version }`: `config` holds every added server, `secrets` is `{ server: { NAME: token } }`, and `reviewed` comes from the preview; a new tool saved without it stays off |
| `GET /evals` | what a run can use: the cases and their checks, the models (the live one first), the run in progress, the runs left in 24 hours, and the `problem` that keeps runs from starting |
| `GET /evals/runs?limit=` | the latest runs, newest first, with their totals |
| `POST /evals/runs` | starts a run and returns it (202): `{ model?: { provider, model } }`, one of the models above, else the live one. 409 while another run is in progress, 429 when the day's runs are used up, 422 when a binding, a toolkit or a fake is not as it should be |
| `GET /evals/runs/:id` | one run: each case with its tries, and the `snapshot` it was made with |
| `GET /memory` | the notes, with where each came from, and the characters used |
| `POST /memory` | adds a note: `{ text }` |
| `PATCH`, `DELETE /memory/:id` | changes a note with `{ text, version }` (409 if it changed since `version`), or deletes it |
| `GET /schedules` | every schedule, whatever its source |
| `POST /schedules` | creates one: `{ name, channelId, prompt, tools, cron, timezone?, quiet?, enabled? }` |
| `POST /schedules/preview` | the next run times of `{ cron, timezone?, count? }` |
| `GET`, `PATCH`, `DELETE /schedules/:id` | reads, changes any field of, or deletes an API schedule; for a code schedule, `PATCH` takes only `{ prompt }`, and `null` goes back to the prompt in code |
| `POST /schedules/:id/pause`, `/resume` | stops and restarts it; a resumed schedule starts from now |
| `POST /schedules/:id/run` | queues a run now, paused or not (202) |
| `GET /schedules/:id/runs?limit=` | its latest runs, newest first; a run's `trigger` (`cron` or `manual`) says what started it |

Code schedules can be paused, resumed and run, and their prompt changed (`codePrompt` is then the one in code), but any
other edit and deleting them is refused (409); chat schedules can be
deleted, paused and run. Errors are `{ "error": { "code", "message", "fields"? } }`: 401 without the token,
404 for an unknown schedule, trigger or note (or when no token is set), 409 for a conflict or when schedules or memory are off, 422
with the problem per field, and 429 for a limit. Changes are audited as `schedule_change`, `trigger_change`, `memory_change`, `prompt_change`,
`model_change`, `provider_key_change`, `tool_change` and `mcp_change`, and a started eval run as `eval_run`.

### Admin UI

The Cloudflare host serves a page at `/admin` with the agent's prompt (edit, version history, back to the default), its
memory (read, add, edit and delete notes), its triggers (instructions, runs, pause and resume), its schedules (list, create, edit, change a code schedule's prompt,
pause, resume, run, delete and run history), its tools (turn off or on, add Confirm, change the description, version
history), its MCP servers (add and edit with a form or as JSON, turn their tools on or off, check the connection, remove)
and its model (provider, model, effort, history, back to the deployment's, and provider keys). For an agent with [evals](#evals), its
Evals page starts runs, with another model if people like, and shows their progress, answers and saved setup. Its Runtime page shows where the agent runs,
whether it is connected and when its clock last ticked, and changes nothing. Its Chat page talks to the agent (see Chat). The UI is on when the admin token is set, and people sign in with that token. The token stays in the browser
tab (`sessionStorage`) and goes only to the API on the same origin. Everyone shares it, so to remove one person, change
the secret. The audit log records every change made here as `admin-ui`, not who made it.

#### Chat

The Chat page talks to the agent directly. Whoever holds the admin token can therefore read whatever the agent's tools
can read, and confirm what they can write. `api: false` turns off the whole API, and the chat with it.

- A question gets the agent's prompt, model, limits and all its tools, like one in a channel that no trigger covers:
  triggers and their instructions do not apply, nor does `access`, and nothing is posted in a channel. The `schedule_*` tools are left out, since a schedule posts where it was made, and so is `remember`: admins
  write notes on the Agent page.
- `policy.limits.questionsPerHour` is one budget for the whole chat, not per person: everyone shares the token.
- A tool that needs Confirm shows its preview with Confirm and Cancel. The page can answer only its own, not one that
  someone asked for in a channel.
- Tools get `channelId: "admin-chat"` (exported as `ADMIN_CHAT`), no `homeChannelId`, and an asker of `admin:<actor>`.
  A tool that links to `ctx.channelId` should check for it.
- The conversation is kept in the page only, until it is reloaded; the audit log has the questions, tool calls and
  answers. Leaving the page or Stop ends the answer; a tool that is already running still finishes.
- The events are `text`, `tool_call`, `tool_result`, `confirmation`, `error` and `done` (`ChatEvent`). Text arrives as
  the model writes it if its `ModelClient` calls `request.onText`, as Claude's and OpenAI's do; otherwise in one piece.

On another host, `createAdminUi({ basePath?, apiBasePath? })` from `@bmo-studio/agent-sdk/admin` returns a handler
over `Request` and `Response`, like `createAdminApi`.

The source is `admin-ui/` (Preact, except the chat: that is [assistant-ui](https://www.assistant-ui.com) on React, in a
script that loads when the page is first opened). `npm install` and `npm ci` build it into `src/admin/assets.generated.ts`, which git
ignores and which bundling the SDK from source needs. After a change run `npm run build:admin-ui`; a test fails when the
built page is out of date.

## Evals

Evals ask the agent real questions with a real model and check its answers. People start them from the admin UI or API, and
every run is kept with its results. A suite says what to ask, and what stands in for the outside world:

```ts
import { defineEvals } from "@bmo-studio/agent-sdk/evals";

export const evals = defineEvals({
  cases: [
    {
      name: "counts orders",
      question: "how many orders are there?",
      checks: [
        { name: "says 7", check: (answer) => /\b7\b/.test(answer) || "did not say 7" },
        { name: "shows no phone number", mustPass: true, check: (answer) => !/\d{9}/.test(answer) },
      ],
    },
  ],
  tries: 3, // per case, the default
  models: [{ provider: "openai", model: "gpt-6-luna" }], // besides the live one
  fakes: () => {
    const issues: string[] = [];
    return {
      issues, // anything else here is for the checks, which read it as `fakes`
      tools: {
        query_db: ({ sql }) => (/\borders\b/i.test(sql) ? { rows: [{ count: 7 }] } : undefined),
        create_issue: ({ title }) => ({ number: issues.push(title) }),
      },
    };
  },
});
```

**Tools are faked by name**, so evals need nothing of what is behind them: no database, server or key. For each call, the
function gets the checked input and returns what the tool would.

- It throws a `ToolFailure` to make the tool fail, which the agent then has to handle.
- It returns `undefined`, or is missing, when there is no answer. The try then stops as an `error`, and the real tool never
  runs. Its input is kept with the run, so you can see what to add. Any other error thrown does the same, so a fake that
  breaks does not count against the agent.
- The tool's name, description, input check and approval stay the agent's own.
- For a tool the agent has only outside its code, such as from an MCP server added in the admin UI, give a whole tool made
  with `defineTool` in place of the function, under the same name and with the same description and input.

A fixed answer does not show whether the model's own input was right, such as its SQL. For that, let the function run the
input on a test system of your own and turn a refused query into a `ToolFailure`. The evals do not need to know about it.

The suite, the runner and the API are the same on every host. A host only keeps the runner's state and wakes it up.

**On Cloudflare**, that is a Durable Object. Pass the suite to `createWorker`, export the runner and add its bindings:

```ts
const worker = createWorker(agent, {
  channel,
  evals,
  bindings: { sources: { app: "APP_DB" } },
});
export class Evals extends worker.Evals {}
```

```jsonc
"durable_objects": { "bindings": [{ "name": "GATEWAY", "class_name": "Gateway" }, { "name": "EVALS", "class_name": "Evals" }] },
"migrations": [{ "tag": "v1", "new_sqlite_classes": ["Gateway"] }, { "tag": "v2", "new_sqlite_classes": ["Evals"] }],
"version_metadata": { "binding": "CF_VERSION_METADATA" } // optional: records the Worker's version with each run
```

**On another host**, such as a Node process on a VPS, build the same parts next to `createRuntime`
(`nodeSqliteStore` is exported from `@bmo-studio/agent-sdk/testing`):

```ts
const runner = createEvalRunner({
  agent, suite: evals, clock,
  store: new AgentStore(store, agent.name),
  model: runtime.model,
  host: {
    state, // a KeyValue that survives a restart, such as a table in SQLite
    wakeAt: async (at) => {
      clearTimeout(timer);
      timer = setTimeout(() => void runner.wake(), Math.max(0, at - Date.now()));
    },
    tryStore: () => nodeSqliteStore(), // empty for every try
  },
});
await runner.resume(); // timers are lost in a restart
const service = createEvalService({ suite: evals, store: new AgentStore(store, agent.name), model: runtime.model, runner, clock });
createAdminApi(runtime, { token, evals: service });
```

There must be one runner for each agent, so run it in one process only.

How it works, on any host:

- **What is tested**: the prompt and tool settings saved in the admin when the run starts, else the code's. A caller can
  change only the model, to one in `models`. The run keeps the exact prompt, tools, limits, cases and versions it used. If a
  deploy changes the prompt or the tools during a run, its remaining tries are errors. MCP servers added by admins are left out.
- **Channel and trigger**: questions are asked in the first of `access.channels`. If a [trigger](#triggers) covers it, its
  prompt and tools are the ones tested, even while it is paused; other triggers are not.
- **Model keys** are the ones entered in the admin UI. A model whose provider has none cannot be chosen.
- **Results**: `passed` of `total` cases. A case passes only if every try does. A try is `pass`, `fail`, `error` (the model,
  a toolkit or a check failed, a fake could not answer, or it took longer than `tryTimeoutMs`, 5 minutes by default, so
  it says nothing about the agent) or `interrupted` (cut off by a deploy or a restart, and not asked again).
- **Status**: a run is `failed` when a `mustPass` check failed, whatever else happened; else `error` when any try ended in an
  error or was interrupted; else `failed` or `passed`. Checks of a try with an error do not count as must-pass failures, but
  are shown when there was an answer. `tries` has the counts, so a failed run with errors can be told apart, and `caseTries`
  has them by case. `live` and `promptVersion` say what the run tested, so runs can be compared without reading each one.
- **Isolation**: every try has an empty store and memory, a fake chat and fresh `fakes`. No tool runs its own code, and the
  runner is given no live SQL source, service, tool secret or added MCP server. Only a toolkit's `load` runs, against
  `fakes.services` and `fakes.secrets`.
- **Limits**: one run at a time, `runsPerDay` (default 10) in any 24 hours, one try at a time, apart from the staff's
  questions. Runs are not purged with the audit log.

From a command line or CI, `runEvalSuite({ agent, suite, model, store: () => nodeSqliteStore() })` runs the same cases by
the same rules and saves nothing. It tests the code's prompt unless `saved` is given.

## Adding a channel, model or host

- **Model:** implement `ModelClient.complete(request)`: map the neutral messages (text, image URLs, tool
  calls and tool results) to the provider's API, and return text, tool calls, a stop reason and usage.
  Return the provider's own assistant content as `raw` if it must be replayed unchanged (as Claude's
  thinking blocks are). If the provider streams, call `request.onText` with each piece of text, and stop on
  `request.signal`. Nothing else in the SDK depends on the provider.
- **Channel:** implement `Channel`: `chat()` returns a `ChatApi` (send, edit with buttons, start a
  thread, read history, typing, a private reply to a click), and `session()` turns the events of a socket
  into `message` and `click` jobs. Set `threads: false` or `buttons: false` on the `ChatApi` of a platform without
  them. A channel whose events come by webhook has `webhook()` instead: its `handle(request)`
  gets every POST to `/channels/<name>`, so it must check the platform's secret or signature first. Use the
  platform's own ids; the runtime adds and removes the prefix of a further platform.
- **Host:** implement the nine ports and call `createRuntime(agent, deps)`; run `runtime.handle(job)`
  for each job and `runtime.tick()` on a schedule. A Node host would reuse `pgSource` and the
  SQLite store used by the tests. Pass `host` (a `Host`: kind, label, channels with their `status()`, components and `lastTickAt()`) to show where the
  agent runs on the Runtime page. A process cannot tell that it is on a VPS, so take the `label` from its configuration.
  Component names and bindings are served to whoever holds the admin token: put no secret, address or account id in
  them, and keep `status()` and `lastTickAt()` free of side effects. For several platforms, check the channels with
  `checkChannels` and pass the further ones' `ChatApi`s as `chats`. Without `host` the page says that the host does not report.

## Guardrails

Always on; nothing in `defineAgent` turns them off.

| Guardrail | What it does |
| --- | --- |
| Access | Before any model call, a message is ignored unless the workspace and the channel (or a thread under it) are listed and, when `roles` is set, the member has one of them. Refusals are audited. Button clicks need the workspace (and a listed role, when `roles` is set), and only the original asker can confirm. |
| Limits | `steps` model calls and `maxTokens` tokens (input and output) per question; `questionsPerHour` per asker. |
| Result size | Every tool result is cut to `resultRows` (200) rows and `resultBytes` (16 KiB) before the model sees it, with a note saying what was cut. |
| Mentions | Every send and edit pings no one (on Discord, `allowed_mentions: { parse: [] }`), and `@everyone`/`@here` are defused in the text too. |
| Restarts | A tool call that a restart cut off runs again, with the same `ctx.callId`. |
| Confirm | A tool with `approval: "confirm"` (and every MCP tool an admin has not set to run at once) posts a preview with Confirm and Cancel and runs only when the asker clicks Confirm within `confirmMinutes` (15). Pending confirmations are stored with their expiry. |
| Triggers | A run gets only its trigger's tools; a paused trigger answers nothing in its channels. |
| Memory | Off by default. Notes reach the model as data, are capped in size, and are refused if they hold an email or phone number. Scheduled runs and the admin chat cannot save. |
| Schedules | Off by default. Runs use only `schedules.tools`, never the schedule tools, at most every `minIntervalMinutes` (chat schedules hourly). A chat schedule (`schedule_create`, itself confirmed) expires after 30 days and counts against its creator's hourly limit; API and code schedules share `maxRunsPerDay` and get no Confirm tools. Every run re-checks its channel against `access`. |
| MCP servers | Only admins add them. Requests go to public host names over HTTPS without redirects, or to the private services the host binds. Tools start off, turn off when the server changes them, and reach schedules and triggers only if the code lists them. Tokens are encrypted and sent only to their server's host. |
| Evals | Off unless the code passes a suite. Their tools only give the suite's fake answers; one run at a time, `runsPerDay` a day. |
| Admin API | Answers nothing until a bearer token of 32+ characters is set; compares it in constant time; the token is not one of the tools' secrets. |
| Audit | A row for every message, tool call (with arguments), refusal, confirmation, reply (with its provider and model) and change made through the admin API, purged after `retentionDays`. |
| Model input | Only the prompt, the memory's notes, the thread and tool results. Secrets, ids and configuration stay out of the context. |

## Ports

`src/ports.ts` defines `ChatConnection`, `JobQueue`, `SqlStore`, `Scheduler`, `SqlSource`, `Services`,
`Outbound` (optional; `httpsOutbound` builds one from a host's `fetch`, and without it no remote MCP server can be reached),
`Secrets` and `Tracer` (optional; `noopTracer` by default). A host builds one typed config object;
nothing else reads the environment. Code outside `src/hosts/` uses only web-standard APIs, `pg`
(through the `SqlSource` port) and model SDKs: `tsconfig.core.json` has no Node or Workers types, so a
stray `node:` or `cloudflare:` import fails `npm run typecheck`, and ESLint rejects it too.

## Testing

```ts
import { callTool, createHarness, nodeSqliteStore, reply, scriptedModel } from "@bmo-studio/agent-sdk/testing";

const model = scriptedModel(callTool("query_app_db", { sql: "select 1" }), reply("One."));
const h = await createHarness({ agent, model, store: nodeSqliteStore(), sql: mySource });
await h.start();
const question = await h.say("how many?", { as: h.staff });
expect(h.repliesAfter(question)[0]?.content).toBe("One.");
```

The harness runs messages through the real channel session, router, job, runtime and store against a
fake Discord (gateway and REST API), and `webhooks` adds further channels (`h.deliver`, with `FakeZalo` for Zalo), with a scripted model and a clock
the test moves (`h.tick(ms)` runs the cron). `runScenarios` runs named scenarios on fresh harnesses;
`runEvals` is a skeleton for grading answers from a real model; [Evals](#evals) are its fuller form.
`@bmo-studio/agent-sdk/testing/kit` is the same kit without the helpers that need Node, for use in a Worker.

```
npm run build        # dist/ and migrations/
npm run typecheck    # portable core, Node side, Workers side
npm run lint
npm test             # Node tests, then the host tests inside workerd (@cloudflare/vitest-plugin)
```

The `sqlReadonly` tests start a throwaway `postgres:16-alpine` in Docker, or use
`AGENT_SDK_TEST_PG_URL`; without either they are skipped with a message.
