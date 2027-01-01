# Fleet: one coordinator, several worker processes

Status: **design, version 1**. Contract between the parts of Session 2. Code that differs from this file is wrong, or this file is changed first.

Words: a **coordinator** is the process that owns the queue and every decision. A **worker process** runs requests. A **place** is room for one running request inside a worker process.
A **backend** is what really computes: a synthetic timer, or one model server. Several worker processes may share one backend. That is not the same as several models, and several processes on one
computer are not several computers.

## 1. Shape

```mermaid
flowchart LR
  C[Client] -- HTTP, server-sent events --> G[gateway.js + queue.js<br/>which request is next?]
  G -- run job --> F[fleet/fleet.js<br/>which worker runs it?]
  F -- write before act --> S[(fleet/store.js<br/>SQLite, one owner)]
  F <-- internal protocol, port 8788 --> W1[worker process 1]
  F <--> W2[worker process 2]
  W2 --> M[llama-server]
  L[fleet/launcher.mjs<br/>demo supervisor] -. starts, stops .-> G & W1 & W2
```

Single-process mode (`node serve.js`) stays exactly as it was and remains the default. Fleet mode is explicit: `node serve.js --fleet`.

The fleet sits behind the existing worker interface (`run(job, ctx)`), so all rules, streaming, limits and pages keep working. `queue.js` gets five small extensions, each ignored when the worker does not offer it:

1. **Elastic size.** `worker.elastic === true`, `worker.capacity()` and `worker.onCapacity(fn)`: the number of slots follows the fleet, 0 included. Slots are then only permits. Breakers belong to worker processes, so the queue's own are off.
2. **Placement.** `worker.blocked(job) -> null | reason`. A picked job that no worker with a free place can run is **parked**, and the rule is asked for the next one. Parked jobs are tried first, oldest pick first, whenever capacity changes.
   Reasons: `no_worker`, `no_worker_for_model`, `workers_for_model_busy`, `backend_full`. They are shown as the reason for waiting. Parked jobs count as waiting for every limit.
3. **Assignment.** `ctx.assigned({worker, incarnation, attempt, why})`: shown on the job and in the `dispatch` story.
4. **Journal.** `journal.accepted / started / outputStarted / requeued / final` are called synchronously **before** the matching effect is visible to anybody. If the journal throws on `accepted`, the submission is refused (503 `store_unavailable`). If it throws later, the job fails with `store_unavailable`; text is never sent first and recorded after.
5. **Restore.** `restore(records)` puts recovered jobs back with their id, order, priority, deadline and number of attempts.

Live policy comparisons (`/v1/experiments`, `/compare`) are refused in fleet mode with 409 `not_in_fleet_mode`: they need a fixed machine.

## 2. Who decides what

| State | Owner | Everybody else |
|---|---|---|
| Job state | coordinator, one process, one thread | workers only report on an attempt |
| Attempt validity | coordinator | a worker must prove that it holds the attempt by naming it |
| Whether an execution is really running | the worker process | the coordinator can only infer it |
| Free places | coordinator's count, never more than the last report | reports only lower or correct it |

## 3. Identity

- `workerId`: stable name chosen at start, `[a-z0-9-]{1,32}`.
- `incarnation`: random 128-bit hex string made by each process at start. A restarted process is a new incarnation.
- `session`: number given by the coordinator at registration, rising over its whole life and across restarts (stored). All later messages name it.
- `epoch`: number of the coordinator's life, stored and raised at every start.
- `attemptId`: `<jobId>.<epoch>.<n>`, n rising per job. This is the **fencing token**: only the current attempt of a job may change the job.

Registration rules. Same `workerId`, same `incarnation`: a reconnection, the old session is replaced. Same `workerId`, new `incarnation`: the older one is obsolete for ever. Its attempts are lost at once if the
new registration proves that the process is gone (`replaces` names the old incarnation and the worker is started by the launcher), otherwise when their lease ends. An obsolete session or incarnation gets 410 `obsolete` for everything and must stop its work.

## 4. Worker states

Coordinator's view: `ready`, `busy` (no free place), `draining`, `unhealthy` (reachable, but says that it or its backend is not ready, or its breaker is open), `suspect` (one or more heartbeats missing), `unreachable` (lease ended), `left` (deregistered).
The worker's own view adds `starting`, `registering`, `recovering` (reconnecting).

```
registering -> ready <-> busy
ready|busy -> draining -> left            ready|busy|draining -> suspect -> unreachable -> (new registration) ready
ready|busy <-> unhealthy                  suspect -> previous state, when a heartbeat arrives in time
```

`unreachable` and `left` are final for that session. Only `ready` workers with a free place get work. Any message of a live session counts as contact. Entries of `left` and `unreachable` workers are kept for display for 10 minutes, at most 50.

## 5. Time

Defaults: heartbeat every 1,000 ms, suspect after 2,500 ms without contact, **lease 6,000 ms**, worker self-stop after 5,000 ms. All configurable, checked at start: `heartbeat * 2 < suspect < selfStop < lease`.

- The coordinator ends a lease 6,000 ms after the last contact, by its own monotonic clock.
- A worker measures from the moment it **sent** the last heartbeat that was answered. After 5,000 ms without a newer answer it aborts all its work and discards the results. So it stops before the coordinator gives the work away, if both clocks run at about the same rate and the process gets processor time.
- A stopped process (SIGSTOP, sleep) breaks that assumption. Then two executions can overlap. Fencing still guarantees that only one result is accepted. On waking, a worker checks its own time before it does anything else.
- Timestamps of different processes are never subtracted. Workers report durations. All times shown for a job are on the coordinator's clock.
- If the coordinator itself was asleep (its timer comes back more than 2,000 ms late), it first grants every live session a fresh full lease, because silence says nothing about the workers then.

## 6. Internal protocol, version 1

Separate HTTP listener, 127.0.0.1 only, default port 8788. Every request carries `authorization: Bearer <token>` and `x-fleet-protocol: 1`. Token: 32 random bytes, from `FIRSTTOKEN_FLEET_TOKEN` or the file `.firsttoken/fleet-token` (mode 0600, made by the coordinator). Compared in constant time. Bodies are JSON, at most 256 KiB. Unknown fields and wrong types: 400. Wrong version: 426.
The worker opens every connection. It needs no port of its own, which is also what would work across machines.

| Call | Body | Answer |
|---|---|---|
| `POST /fleet/v1/register` | `{workerId, incarnation, replaces?, places, models: [id], kind: 'synthetic'\|'llama'\|'ollama', backend: {id, places}, rates?: {inputRate, outputRate}, ready, holding: [attemptId]}` | `{session, epoch, heartbeatMs, selfStopMs, leaseMs, stop: [attemptId]}`. `stop`: attempts it must abort |
| `GET /fleet/v1/commands?session=` | | endless lines of JSON: `{c, type: 'start', attempt, job}`, `{c, type: 'cancel', attempt}`, `{c, type: 'drain'}`, `{c, type: 'resume'}`, `{type: 'ping'}` every second. A second call for the same session replaces the first |
| `POST /fleet/v1/heartbeat` | `{session, n, ready, places, holding: [attemptId], draining, seen: c, stats}` | `{n, stop: [attemptId], ack: {attemptId: seq}}` |
| `POST /fleet/v1/events` | `{session, events: [{attempt, seq, type, ...}]}` up to 64 | `{ack: {attemptId: seq}, stale: [attemptId]}` |
| `POST /fleet/v1/leave` | `{session}` | `{}` |

Commands carry a rising number `c` per session. The worker answers a repeated `start` of an attempt it knows by doing nothing. Commands not confirmed by `seen` are sent again when the command stream reconnects. `start` is valid only if it arrives within `startWithinMs` measured by the worker from its last answered heartbeat, otherwise the worker rejects it.

Attempt events, `seq` from 1 without gaps: `accepted {}`, `rejected {reason}` (`full`, `draining`, `not_ready`, `model`), `headers`, `progress {processed, total}`, `text {text, tokens?}`, `usage {...}`, then exactly one of `done`, `failed {code, retryable}`, `cancelled`.

- The worker keeps unacknowledged events, at most 256 KiB per attempt. If that fills up it aborts the attempt with `failed output_backlog`. It keeps the last event of a finished attempt until it is acknowledged or its session is obsolete.
- The coordinator applies event `seq = last + 1`, ignores smaller ones and acknowledges again, and refuses gaps (the worker resends from `ack + 1`). So a repeated message changes nothing, and text reaches the client once and in order.
- An event for an attempt that is not current is counted (`stale`), changes nothing, and is acknowledged so that the worker forgets it.

Client streams (`/v1/jobs/:id/stream`) keep their existing replay from memory, so a client that reconnects gets each piece once. After a coordinator restart nothing can be replayed: text is never stored.

## 7. Life of an attempt

```
assigned -> accepted -> producing -> done | failed | cancelled
assigned|accepted|producing -> lost (lease ended, worker replaced, rejected, or coordinator restarted)
```

What happens to the **job** when its attempt is lost or fails in a way that a repeat could help:

| Had any text been accepted by the coordinator? | Attempts left? | Job |
|---|---|---|
| No | yes | back to the queue, with exponential backoff and jitter, at the place its arrival time gives it. The next attempt avoids the same worker if another one can do it |
| No | no | failed `attempts_exhausted` (dead letter: kept with its history, listed by `GET /v1/fleet/dead`) |
| Yes | either | failed `interrupted_after_output`. Never started again by itself: the person has already read part of an answer, and a second run could say something else |

`outputStarted` is stored before the first piece of text is passed on. So after a crash the store may say "text was shown" when it was not (a job is then failed although it could have been repeated), but never the other way round.

A rejection or a worker that leaves before accepting does not use up one of the job's attempts, but there are at most 20 of them per job.

**Cancelling.** The job is cancelled for its client at once and for ever. The place is free only when the worker confirms, or when its lease ends. Whichever of `cancel` and `done` the coordinator handles first wins; the other is stale.

**Shared backends.** The coordinator counts running attempts per `backend.id` and never starts more than the smallest `backend.places` any live member states. An attempt on an unreachable worker may still be computing, so on a shared backend it keeps its place until the lease has ended **plus** 2,000 ms.

## 8. What is stored, and what is not

`fleet/store.js`, SQLite through `node:sqlite`, file `.firsttoken/fleet.sqlite`, one connection with an exclusive lock for the life of the coordinator: a second coordinator on the same file refuses to start. WAL, `synchronous=FULL`, `secure_delete=ON`.

Tables: `meta(epoch, next_session, next_job)`, `jobs`, `attempts`, `keys` (idempotency), `history` (bounded event log, no text). Times are wall-clock milliseconds, used only for display, deadlines and order after a restart.

State changes of a job are compare-and-set inside a transaction: `UPDATE ... WHERE id = ? AND state IN (...) AND attempt = ?`. Zero changed rows is a bug or a stale actor and is reported, never ignored.

Every job has a `recipe`, which says whether its input can be made again:

| Recipe | When | After a coordinator restart |
|---|---|---|
| `synthetic` | size-only jobs for synthetic workers: sizes and plan key are stored, there is no prompt | continues |
| `private` (default for every job with a prompt) | the prompt is **not** stored | failed `resubmit_required` |
| `stored` | only if the request says `durable: true` and the coordinator runs with `FIRSTTOKEN_FLEET_STORE_PROMPTS=on`. The prompt is stored until the job ends, then overwritten | continues |

Generated text is never stored. Idempotency: a hash of key and body, kept 24 hours, points to the job. After a restart the same key finds the same job, whatever became of it.

**Restart.** Epoch goes up. Every attempt of an earlier epoch is lost. Jobs are then treated by the table in section 7 and by their recipe. Workers that reconnect with `holding` are told to stop those attempts. The coordinator does not take over running attempts.

## 9. Guarantees, and what they rest on

| # | Guarantee | Holds if |
|---|---|---|
| 1 | One authoritative state per accepted job. Final states never change | one coordinator per database file (enforced by the lock) |
| 2 | At most one attempt's result is accepted | always, by fencing |
| 3 | Execution is **at least once** for jobs without visible text, up to the limit of attempts. It is **not** exactly once | a worker may have finished without being able to say so |
| 4 | Nothing is shown twice or out of order within one client stream, and an answer is never silently restarted after text was shown | coordinator memory is intact; after its restart the stream ends with an error |
| 5 | Two executions of one job do not overlap | both clocks run at about the same rate and no process is frozen. Otherwise overlap is possible and harmless to the result, but costs work |
| 6 | No worker gets more than its places, no backend more than its places | workers tell the truth about themselves; attempts of unreachable workers are counted until lease + margin |
| 7 | A job does not stay assigned for ever | the coordinator runs. At the latest: lease end, or the job's own time limit |
| 8 | The same idempotency key never makes a second job within 24 hours | the database file survives |
| 9 | An accepted job survives a crash of the coordinator process | only with recipe `synthetic` or `stored`. A power failure is covered as far as the disk honours FULL synchronous writes |

## 10. Choosing a worker

`fleet/router.js`, pure functions: `choose(strategy, candidates, job, memory) -> {worker, why}`. Candidates are already filtered by state, model, free place, backend budget, breaker, and "not the worker that just lost this job" if there is another.
A candidate shows `{workerId, places, active, rates, observed: {inputRate, outputRate} | null, outstandingWorkMs, lastAssigned}`. `outstandingWorkMs` uses predicted answer lengths, never real ones.

`round_robin`, `weighted_round_robin` (smooth, by places), `least_outstanding` (active / places), `least_work` (earliest expected finish of this job, default), `power_of_two` (two random candidates by seeded generator, the less loaded one). Ties go to the worker that was used longest ago.

The queue binds late: a request is given to a process only when that process has a free place. So routing decides something only when several places are free, and it cannot repair a bad order. This is stated wherever routing results are shown.

`why` is a short structured reason: `{strategy, considered, excluded: {reason: n}, values: {workerId: number}}`.

## 11. Overload

Admission stays in `queue.js` (`maxQueue`, `dropLate`, 429 with `retry-after`). New in fleet mode: `maxQueuePerTenant` (default: half of `maxQueue`), `retry-after` computed from the waiting work and the fleet's speed (1 to 60 s), backoff with full jitter, and a budget for repeats: repeats may be at most 20% of recent starts plus 10. Beyond it a job that lost its worker fails with `retry_budget_exhausted`.
With no live worker, requests are accepted until the queue is full, and `/v1/ready` says 503 `no_worker`.

## 12. Files and owners

| File | Part |
|---|---|
| `fleet/protocol.js` | version, limits, validation of every message, attempt ids. Pure |
| `fleet/router.js` | section 10. Pure |
| `fleet/registry.js` | sessions, states, leases, breakers, backend budgets. Pure with an injected clock; no timers, no input or output |
| `fleet/store.js` | section 8 |
| `fleet/fleet.js` | the worker interface for the queue, the internal HTTP listener, commands, events, timers |
| `fleet/agent.js` | the worker process's side: register, heartbeat, commands, outbox, self-stop |
| `fleet/worker.mjs` | command line of a worker process: `--kind synthetic --id w1 --places 2 --speed 1 --fail 0 --models a,b`, `--kind llama --url` |
| `fleet/launcher.mjs` | starts coordinator and demo workers, kills only its own children, one command for the demonstrations |
| `queue.js`, `serve.js`, `runtime/api-v1.js`, `runtime/metrics.js` | the extensions of section 1, routes, metrics |
| `web/app/views/fleet.mjs`, `web/app/views/lab.mjs` | pages |

Orphans: the launcher starts children with an IPC channel. A child ends itself when that channel closes, even if the launcher was killed.
Lab actions (`POST /v1/fleet/lab {action, workerId, ...}`: `add`, `kill`, `restart`, `isolate`, `freeze`, `slow`, `drain`, `resume`, `restart-coordinator`) go from the coordinator to the launcher over IPC. Without a launcher they answer 409 `no_launcher`. They name a worker id, never a process id.
