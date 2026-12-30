# ADR 1: Durable runs and persisted sessions

- Status: proposed (part 1 implemented on `durable-runs`, not merged)
- Date: 2026-12-30

## Context

A run lives in one queue consumer. The queue never retried (`max_retries: 0`, because a job delivered again would start over and repeat its tools), so when the consumer died the question was lost and the asker heard nothing. Follow-ups in a thread see only earlier questions and answers, not tool results.

## Decision

### Runs (part 1)

- **Save every step.** Model answers and tool results are saved to `agent_run_events`. A run that starts again reads them and continues after the last one.
- **The queue retries.** A job is acked only when it has ended, so the queue delivers a dead consumer's job again (`max_retries: 3`). The consumer that gets it continues from the saved steps.
- **No timeout per job, yet.** The runtime does not watch for dead consumers itself: no job timeout, no renewal, no recovery in `tick()`.
- **No check for two consumers on one job.** A job runs twice at once only if the queue delivers it again while its first consumer is still alive. That is assumed not to happen, or to be harmless.
- **A cut-off tool runs again.** Tools are assumed safe to repeat. A finished tool is not run again: its saved result is used.
- **Same id for every try of a call.** A tool can send `ctx.callId` to an outside service so that the service ignores a repeat.
- **Give up on the fourth delivery.** After 3 dead consumers the asker gets the usual failure message.
- **One run per conversation.** A later message in the same thread (or Zalo chat) waits for the earlier one. A job that nobody ended stops blocking its conversation after an hour.
- **Migrations may add columns.** A migration can run twice (no lock, no transaction, concurrent isolates), so each statement is `CREATE ... IF NOT EXISTS` or `ALTER TABLE ... ADD COLUMN`. SQLite has no `ADD COLUMN IF NOT EXISTS`, so the runner ignores the "duplicate column name" error for that statement only. This replaces the earlier "new tables, never `ALTER`" rule.
- **Run steps are deleted when the job ends.** Nothing reads them yet, and SQL results can hold production data.

### Later parts

2. Split a long run across several queue jobs.
3. Sessions: one stored transcript per thread. Old turns are summarised, long tool results are cut short, and an unused session is deleted after a set time.
4. Confirm continuation: a Confirm click resumes the model run with the tool's result.
5. Admin Runs page.
6. Bump the PM bot.

## Alternatives considered

| Option                                                                              | Why not                                                                                                                                          |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Temporal, Vercel Workflow, Cloudflare Workflows                                     | Needs an always-on server or ties the SDK to one host; the SDK runs on plain SQLite ports.                                                       |
| Timeout per job, renewed by the consumer, with `tick()` queueing stalled jobs again | Built first, then removed: the queue already does this, faster and with less code. Worth adding back only for a host whose queue does not retry. |
| Never re-run a cut-off tool, unless marked `retry: "safe"` | Built first, then removed: a setting on every tool for a rare case. |

## Consequences

- A run starts again as soon as the queue delivers its job again.
- This depends on the host's queue. On Cloudflare Queues, tested 2026-12-30 with a throwaway Worker (batch size 1, `max_retries: 3`, ack after the work): a consumer killed for its CPU limit, its memory limit or the 15-minute limit had its message delivered again, about 5 seconds after the CPU kill and at once after the other two; a consumer that died every time got four deliveries, then the message was dropped; a deploy did not kill a running consumer, which finished on the old version. On a host with no retries a dead consumer's job is lost, as before.
- With fewer than 3 retries configured, a job that keeps dying ends without telling the asker.
- The death count is per job, and does not start again when the run gets further.
- An answer part posted just before a crash can be posted twice.
- If the queue ever delivers a job again while its first consumer is alive, both answer and both run its tools.
- A write tool cut off by a restart can take effect twice (a second Gitea issue or comment, a second Confirm button). MCP tools do not get the call id.
- A run that gave up leaves no steps to inspect.
- `wrangler d1 migrations apply` fails on an `ADD COLUMN` the runtime has already applied, so it must run before the new code's first request. No migration adds a column yet.
- Not covered: Confirm clicks and the admin chat.

## Open questions

- Keep the steps of failed runs until `purge`?
- Add a timeout per job for hosts whose queue does not retry?
- How long an unused session is kept (suggested: 7 days), and how long a transcript may grow before old turns are summarised.
