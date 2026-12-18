# Queue & Scheduler Design (Postgres)

2026-12-14 · Naveen Gupta · Companion to `platform-tech-decisions.md`

The database is the queue. This doc covers the Postgres adapter. The SQLite adapter shares the same logic and differs only in how it claims jobs and wakes workers.

## Principles

- **At-least-once delivery.** Exactly-once effects come from the task journal (a step that's already committed is skipped) and from intent and result records on side effects.
- **Transactional enqueue.** A task's state change and its next job commit in the same transaction.
- **Hot table, cold history.** The `jobs` table holds only pending and running work. Finished jobs are deleted, and their outcome lives in the task journal.

## Tables

**`jobs`** (small and hot)

| Field | Purpose |
| --- | --- |
| id | ULID |
| tenant_id, agent_id, task_id | Ownership and fairness |
| lane | `llm`, `sandbox`, `connector` or `system` |
| kind | `step`, `wake`, `cron`, `retry` or `maintenance` |
| priority | Higher runs first |
| run_at | When it becomes eligible (epoch ms) |
| attempts, max_attempts | Retry control |
| lease_owner, lease_until | Who holds it, and until when |
| dedupe_key | Unique while active, so duplicate wakes collapse |
| payload | Small reference data only, never content |

Index: a partial index on (lane, priority, run_at) for jobs without a lease. A unique dedupe_key among active jobs.

**`scheduled_jobs`:** a job set up in a chat (migration 0015). It holds the rule (cron or one time), an optional pinned zone, next_run_at, the missed-run policy, the latest run, and the scope cap from whoever set it up.

**`dead_jobs`:** jobs that used up their retries. To be partitioned by month on Postgres once volume calls for it (a plain table in v1).

**`rate_buckets`:** shared token buckets, keyed by tenant, LLM provider or connector.

## Lifecycle

1. **Enqueue:** insert in the same transaction as the task change, then NOTIFY the lane.
2. **Claim:** select a batch of eligible jobs in the lane with `FOR UPDATE SKIP LOCKED`, ordered by priority and then run_at. Set the lease, increment attempts.
3. **Heartbeat:** extend the lease every third of its length while running.
4. **Complete:** delete the job and write the outcome to the task journal, in one transaction.
5. **Fail:**
   - Retryable errors (429, 5xx, timeouts): set the new run_at with exponential backoff plus jitter, honouring any Retry-After header, and release the lease.
   - Non-retryable errors, or attempts exhausted: move the job to `dead_jobs` and escalate the task to its owner.
6. **Stall:** an expired lease makes the job claimable again, so crashed workers recover automatically.

## Wake-ups

- Workers LISTEN per lane, and inserts NOTIFY the lane. Each engine node keeps one direct listener connection, because LISTEN doesn't work through PgBouncer in transaction mode.
- For future jobs, the scheduler sleeps until the earliest run_at, capped at about 1 s, as a polling fallback.
- **Waiting tasks:** a deadline becomes a `wake` job at that time. A signal such as an approval inserts an immediate `wake` with dedupe_key `wake:<task_id>`, so duplicate wakes collapse into one.

## Cron

*Un-deferred for scheduled jobs (decided 2026-12-17). Playbooks stay deferred.*

- **No scheduler loop.** Each active job has one `cron` job in the queue, with `run_at` set to its next run and the dedupe key `schedule:<id>`. Workers claim it like any other job. Handling it starts the run and enqueues the next one in the same transaction, so each run fires exactly once. Pausing, editing or deleting a job moves or removes its queue job in the transaction that changes it.
- **Missed runs:** run once on catch-up, never once per missed tick. A run more than two minutes late is marked late. A job set to skip missed runs posts a skipped run instead.
- **Overlap:** a run due while the previous one is still going is skipped and noted in the chat.
- **Retries:** a failed run is tried up to three times in all, a minute apart, through `retry` jobs. A try that already acted outside tippi (a recorded side effect) is not repeated, since a new try is a new task with new idempotency keys.
- **Time zones:** a job without a pinned zone follows the Mac's zone. When the zone changes, next runs are worked out again; a run already due keeps its time and fires late.

## Fairness and limits

- **Lanes:** each lane has its own worker pool and concurrency, so slow sandbox boots never block LLM steps.
- **Per-tenant caps:** a limit on concurrent leases per tenant. Claiming happens in two steps (choose eligible tenants, then claim their oldest jobs), so one noisy tenant can't starve the rest.
- **Shared rate limits:** token buckets in `rate_buckets` for LLM providers and connectors, shared across nodes.

## Operations

- **Vacuum:** aggressive autovacuum settings on `jobs`. Because finished jobs are deleted, the table stays small.
- **Metrics:**
  - queue depth by lane and tenant
  - age of the oldest ready job
  - time from enqueue to claim
  - retry rate
  - dead-job count

  These are exposed as SQL views and on a page in the admin UI.
- **Connections:** claims and completions go through the pooler. Listeners connect directly.

## Scale path

1. One Postgres instance (v1).
2. Partition `jobs` by lane.
3. Move the queue to its own Postgres instance.
4. Swap the adapter for a dedicated queue only if measurements demand it.

## Lane defaults (v1)

| Lane | Lease | Max attempts | Concurrency per node |
| --- | --- | --- | --- |
| `llm` | 60 s | 5 | 32 |
| `sandbox` | 5 min | 3 | 2 |
| `connector` | 60 s | 5 | 8 |
| `system` | 60 s | 3 | 2 |

The `llm` lane is wide because a CLI agent's run keeps its slot while a tool call waits for the user's approval, which can take hours. The limit is a safety cap, not a tuning knob.

All of a task's run jobs share the dedupe key `task:<id>`, so one task runs one step at a time. A wake for a task that already has a pending job moves that job earlier rather than being dropped. Signals lock the task row before waking it, and the runner re-checks the wait condition under the same lock before parking a task, so a signal is never lost.

Locally the engine is the only process on its database, so on start it releases every lease left by a crash instead of waiting for them to expire.

## Open

- **Whether `system` jobs** (cleanup, switchover, snapshots) need their own priority tiers.
