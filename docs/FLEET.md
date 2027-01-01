# Fleet: one coordinator, several worker processes

Status: **implemented and tested on one computer**. Contract version 2, after an independent review that found 15 faults in version 1 ([SESSION_02_DECISIONS.md](../SESSION_02_DECISIONS.md)). Contract between the parts of Session 2. Code that differs from this file is wrong, or this file is changed first.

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

1. **Elastic size.** `worker.elastic === true`, `worker.free()` and `worker.onCapacity(fn)`. `free()` is the number of requests that could start now: free places on `ready` workers, limited by each backend's budget. The queue starts jobs while `free() > 0`. Slots are bookkeeping, made on demand; idle extras go after every settle. Nothing is picked in advance (`chosen` stays empty). `onCapacity` is coalesced in a microtask and never re-enters `pump`. The queue's own breakers are off.
2. **Placement.** `worker.can(job) -> null | reason` and `scheduler.pop(now, can)`: the rule chooses among the jobs that can run now. The others stay in the queue untouched, and their `passed` does not change. Without `can` the behaviour is identical (property test). Reasons: `no_worker`, `no_worker_for_model`, `workers_for_model_busy`, `backend_full`, shown as the reason for waiting. `submit` counts a free place only if this job could use it, so `maxQueue` holds.
3. **Assignment.** `ctx.assigned({worker, incarnation, attempt, why})`: shown on the job as `assignment`, and in the event `assigned`.
4. **Journal.** Called synchronously **before** the matching effect is visible to anybody: `accepted` (job, key, body hash and job counter in one transaction), `assigned`, `outputStarted` (at the first piece of any kind, blank included), `requeued`, `final`, `reset` (one transaction for all). If `accepted` fails with a clean rollback, the submission gets 503 `store_unavailable`. **Any other failure of these calls, or zero changed rows, stops the coordinator** (a note in `history` may fail cleanly and is then missing): no more admission, dispatch, acknowledgement or final state; client streams end with `store_unavailable`; exit code 1. The store decides after the restart.
5. **Restore.** `restore(records)` puts recovered jobs back with id, order, priority, deadline and attempt counts. Arrival is now minus wall-clock age, never in the future. Restored jobs may exceed `maxQueue`.

Two counters per job: `n` rises at every start and is never reused (identity). `charged` alone is compared with the limit of attempts. In fleet mode `workers` in `/v1/config` is refused, and the scheduler gets fixed nominal `workers` and `rates` from the configuration, never live ones.
A fleet is all synthetic or all real (`kind`, fixed at start). A worker of the other kind gets 409 `wrong_kind`.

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
- `session`: random 128-bit hex string given by the coordinator at registration. All later messages name it. Random, so that nothing repeats if the database file is deleted.
- `epoch`: number of the coordinator's life, stored and raised at every start.
- `attemptId`: `<jobId>.<epoch>.<n>`. This is the **fencing token**: only the current attempt of a job may change the job, and only the incarnation that owns it may speak for it. Attempts belong to the incarnation, not to the session.

Registration rules:
- Same `workerId`, same `incarnation`: a reconnection, the old session is replaced and its attempts continue.
- Same `workerId`, other `incarnation`, and the old one still has a live lease: 409 `id_in_use`. The newcomer tries again every second, the old one is not touched. Exception: `replaces` names the old incarnation. Only the launcher passes it, after it has seen that child exit. Then the old attempts are lost at once.
- 410 `session_ended` on any call: if it names the worker's **present** session, the worker stops all work and registers again. Otherwise it ignores the answer.
- Before registering, a worker closes its command stream and ignores what is left in it.

## 4. Worker states

Coordinator's view: `ready`, `busy` (no free place), `draining`, `unhealthy` (reachable, but it or its backend is not ready, it has no open command stream, or its breaker is open), `suspect` (one or more heartbeats missing), `unreachable` (lease ended), `left` (deregistered).
The worker's own view adds `starting`, `registering`, `recovering` (reconnecting).

```
registering -> ready <-> busy
ready|busy -> draining -> left            ready|busy|draining -> suspect -> unreachable -> (new registration) ready
ready|busy <-> unhealthy                  suspect -> previous state, when a heartbeat arrives in time
```

The state is **computed** from last contact, lease, draining, health, command stream and free places, in this order of precedence: left, unreachable, suspect, draining, unhealthy, busy, ready. It is not stored. Breakers are keyed by `workerId` and survive a new registration. A draining worker stays registered; only the end of the process sends `leave`.

`unreachable` and `left` are final for that session. Only `ready` workers with a free place get work. Any message of a live session counts as contact. Entries of `left` and `unreachable` workers are kept for display for 10 minutes, at most 50.

## 5. Time

Defaults: heartbeat every 1,000 ms, suspect after 2,500 ms without contact, **lease 6,000 ms**, worker self-stop after 5,000 ms. All configurable, checked at start: `heartbeat * 2 < suspect < selfStop < lease`.

- The coordinator ends a lease 6,000 ms after the last contact, by its own monotonic clock.
- A worker measures from the moment it **sent** the last heartbeat that was answered. After 5,000 ms without a newer answer it aborts all its work and discards the results. So it stops before the coordinator gives the work away, if both clocks run at about the same rate and the process gets processor time.
- A stopped process (SIGSTOP, sleep) breaks that assumption. Then two executions can overlap. Fencing still guarantees that only one result is accepted. On waking, a worker checks its own time before it does anything else. After a self-stop it always registers again. A sleep of the laptop longer than 5 s costs all running attempts, because Node's monotonic clock goes on during sleep (checked on this Mac on 2 January 2027: it had counted 176,639 s since the start, the clock that stops in sleep 86,759 s).
- Timestamps of different processes are never subtracted. Workers report durations. All times shown for a job are on the coordinator's clock.
- If the coordinator itself was asleep (its timer comes back more than 2,000 ms late), it first grants every live session a fresh full lease, because silence says nothing about the workers then.
- Queue settings in fleet mode: `stopGraceMs` = lease + 3,000; `timeoutMs` must be larger than the lease.

## 6. Internal protocol, version 1

Separate HTTP listener, 127.0.0.1 only, default port 8788. Every request carries `authorization: Bearer <token>` and `x-fleet-protocol: 1`. Token: 32 random bytes, from `FIRSTTOKEN_FLEET_TOKEN` or the file `.firsttoken/fleet-token` (mode 0600, made by the coordinator). Compared in constant time. Bodies are JSON, at most 256 KiB. Unknown fields and wrong types: 400. Wrong version: 426.
The worker opens every connection. It needs no port of its own, which is also what would work across machines.

| Call | Body | Answer |
|---|---|---|
| `POST /fleet/v1/register` | `{workerId, incarnation, replaces?, places, models: [id], kind: 'synthetic'\|'llama'\|'ollama', backend: {id, places}, rates?: {inputRate, outputRate}, ready, holding: [attemptId], stopped?: [attemptId]}` | `{session, epoch, heartbeatMs, selfStopMs, leaseMs, stop: [attemptId]}`. `stop`: attempts it must abort |
| `GET /fleet/v1/commands?session=&seen=` | | endless lines of JSON: `{c, type: 'start', attempt, job}`, `{c, type: 'cancel', attempt}`, `{c, type: 'drain'}`, `{c, type: 'resume'}`, `{type: 'ping'}` every second. A second call for the same session replaces the first |
| `POST /fleet/v1/heartbeat` | `{session, n, ready, places, holding: [attemptId], draining, seen: c, stats: {active, done, failed, inputRate, outputRate, rssMB}}` | `{n, stop: [attemptId], ack: {attemptId: seq}}` |
| `POST /fleet/v1/events` | `{session, events: [{attempt, seq, type, ...}]}` up to 64 | `{ack: {attemptId: seq}, stale: [attemptId]}` |
| `POST /fleet/v1/leave` | `{session}` | `{}` |

Commands carry a rising number `c` per session. A worker ignores every `c` up to the highest it has read in this session. When a stream opens, only starts of current attempts and open cancels above `seen` are sent again. A worker reopens the stream after 2,500 ms without a line.
`start` carries `job: {id, inputTokens, prompt?, model, maxTokens, planKey, generation, predictedOutput, timeoutMs}`. A start that is neither accepted nor rejected within 3,000 ms of the coordinator's clock is lost and not charged, and a `cancel` follows; the job goes back to the queue at once, but the place stays taken until the worker has read past the start and `holding` omits the attempt, or its lease ends. So for a moment two runs of this job can exist. The late one cannot change it. An attempt that `holding` lists counts as confirmed. A cancel for an unknown attempt is answered with `cancelled`.

**`holding`** lists every attempt that is running, stopping or has unacknowledged events. Heartbeats with an `n` not above the last are ignored. A current attempt that is missing from `holding` is lost at once if its start command is `<= seen`; at registration it is lost whatever `seen` says. After a self-stop a worker registers again and names in `stopped` what it has given up but what has not ended yet: that is lost at once (`stopped_itself`), and its place is free when `holding` omits it.
A worker has at most one heartbeat and one events request in flight, each with a time limit of 2 s. 400, 413 and 426 mean a defect: the worker prints it and exits. Batches are at most 128 KiB, one text event at most 32 KiB. A run that has not settled 5 s after its abort makes the worker report `ready: false`.

Attempt events, `seq` from 1 without gaps: `accepted {}`, `rejected {reason}` (`full`, `draining`, `not_ready`, `model`), `headers`, `progress {processed, total}`, `text {text, tokens?}`, `usage {...}`, then exactly one of `done`, `failed {code, retryable}`, `cancelled`.

- The worker keeps unacknowledged events, at most 256 KiB per attempt. If that fills up it aborts the attempt with `failed output_backlog`. It keeps the last event of a finished attempt until it is acknowledged or its session is obsolete.
- The coordinator applies event `seq = last + 1`, ignores smaller ones and acknowledges again, and refuses gaps (the worker resends from `ack + 1`). So a repeated message changes nothing, and text reaches the client once and in order.
- The answer to `events` is sent only after the queue has settled and the journal has stored every event in it.
- An event for an attempt that is not current is counted (`stale`), changes nothing, and is acknowledged so that the worker forgets it.

Client streams (`/v1/jobs/:id/stream`) keep their existing replay from memory, numbered from 0, from the beginning. A client that reconnects drops numbers it has (`web/app/lib/answers.mjs` does). After a coordinator restart nothing can be replayed: text is never stored.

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

Not charged against the limit: `rejected`, `leave` before `accepted`, and an unconfirmed start. Everything else is charged, attempts lost in a restart included. Uncharged losses use the same backoff, count towards the worker's breaker, and there are at most 20 starts per job. The cause of the last loss is kept in `lastError`. "Avoids the same worker" applies only if another one has a free place now.
While the coordinator drains, a job that loses its attempt stays queued in the store.

**Cancelling.** The job is cancelled for its client at once and for ever. The place is free only when the worker confirms, or when its lease ends. Whichever of `cancel` and `done` the coordinator handles first wins; the other is stale.

**Shared backends.** The coordinator counts running attempts per `backend.id` and never starts more than the smallest `backend.places` any live member states. An attempt on an unreachable worker may still be computing, so on a shared backend it keeps its place until the lease has ended **plus** 2,000 ms. A frozen worker's request can hold the model server even longer; the excess then waits inside llama-server.

## 8. What is stored, and what is not

`fleet/store.js`, SQLite through `node:sqlite`, file `.firsttoken/fleet.sqlite`, one connection with an exclusive lock for the life of the coordinator: a second coordinator on the same file refuses to start. Order at start: `locking_mode=EXCLUSIVE`, then WAL, then raise the epoch, then open the listeners. The file is never opened with `fs` in that process. WAL, `synchronous=FULL`, `secure_delete=ON`.

Tables: `meta(epoch, next_job)`, `jobs`, `attempts`, `keys` (idempotency), `history` (bounded event log, no text). Times are wall-clock milliseconds, used only for display, deadlines and order after a restart.

State changes of a job are compare-and-set inside a transaction: `UPDATE ... WHERE id = ? AND state IN (...) AND attempt = ?`. Zero changed rows is a bug or a stale actor and is reported, never ignored.

Every job has a `recipe`, which says whether its input can be made again:

| Recipe | When | After a coordinator restart |
|---|---|---|
| `generated` | size-only jobs: sizes, plan key and id are stored, there is no private prompt; filler is made from the id | continues |
| `private` (default for every job with a prompt) | the prompt is **not** stored | failed `resubmit_required` |

Generated text is never stored. Idempotency: a hash of key and body, kept 24 hours, points to the job. After a restart the same key finds the same job, whatever became of it. Job rows live at least as long as their key, and `GET /v1/jobs/:id` falls back to the store when memory has forgotten the job.
Storing prompts on request (`durable: true`) is designed but left out of this version.

**Restart.** Epoch goes up. Every attempt of an earlier epoch is lost. Jobs are then treated by the table in section 7 and by their recipe. Workers that reconnect with `holding` are told to stop those attempts. The coordinator does not take over running attempts.
A restored job that had an attempt waits until the incarnation that held it has registered and no longer holds it, or until one lease after the start. Attempts that a worker still reports occupy its places and the backend's. Streams of jobs that are already final answer with their `end` at once.

**Clean stop.** Nothing is cancelled: unfinished jobs stay open in the store and follow the restart rules. `/v1/reset` is different: it cancels, and stores that. Order: the coordinator drains, then the workers stop, then the model server. Workers started by the launcher ignore Ctrl-C and wait for the launcher.

## 9. Guarantees, and what they rest on

| # | Guarantee | Holds if |
|---|---|---|
| 1 | One authoritative state per accepted job. Final states never change | one coordinator per database file (enforced by the lock) |
| 2 | At most one attempt's result is accepted | always, by fencing |
| 3 | Execution is **at least once** for jobs without visible text, up to the limit of attempts. It is **not** exactly once | a worker may have finished without being able to say so |
| 4 | Nothing is shown twice or out of order within one client stream, and an answer is never silently restarted after text was shown | the client drops numbers it already has; after a coordinator restart the stream ends with an error |
| 5 | Two executions of one job do not overlap, also across a coordinator restart | both clocks run at about the same rate, no process is frozen, and the start was confirmed within 3 s. Otherwise overlap is possible and harmless to the result, but costs work |
| 6 | No worker gets more than its places, no backend more than its places | workers tell the truth about themselves, and none is frozen: see shared backends. After a coordinator restart a shared backend can get more, until the old workers have registered again (at most one lease) |
| 7 | A job does not stay assigned for ever | the coordinator runs. At the latest: lease end, or the job's own time limit |
| 8 | The same idempotency key never makes a second job within 24 hours | the database file survives |
| 9 | An accepted job survives a crash of the coordinator process | only with recipe `generated`. Power failure is not claimed: on macOS, SQLite asks the drive to empty its own cache only with `fullfsync`, which is off. It would cost 4.0 ms instead of 0.04 ms per write, measured here |

## 10. Choosing a worker

`fleet/router.js`, pure functions: `choose(strategy, candidates, job, memory) -> {worker, why}`. Candidates are already filtered by state, model, free place, backend budget, breaker, and "not the worker that just lost this job" if there is another.
A candidate shows `{workerId, places, active, rates, observed: {inputRate, outputRate} | null, outstandingWorkMs, lastAssigned}`. `outstandingWorkMs` uses predicted answer lengths, never real ones.

`round_robin`, `weighted_round_robin` (smooth, by places), `least_outstanding` (active / places), `least_work` (earliest expected finish of this job, default), `power_of_two` (two random candidates by seeded generator, the less loaded one). Ties go to the worker that was used longest ago.

The queue binds late: a request is given to a process only when that process has a free place. So routing decides something only when several places are free, and it cannot repair a bad order. This is stated wherever routing results are shown.

`why` is a short structured reason: `{strategy, considered, excluded: {reason: n}, values: {workerId: number}}`.

## 11. Overload

Admission stays in `queue.js` (`maxQueue`, `dropLate`, 429 with `retry-after`). New in fleet mode: `maxQueuePerTenant` (off by default), `retry-after` computed from the waiting work and the configured nominal speed and number of places (1 to 60 s), and backoff with full jitter. Storms are bounded by the limit of attempts, the backoff and the breaker per worker.
A model that no worker has stated in the last 10 minutes is refused at submission with 400 `unknown_model`, if any worker is live. In fleet mode the coordinator has no tokenizer: sizes of prompts are estimates and labelled as such.
A request that runs out of its time counts as a failure of its worker, as in one process. The failure lab is refused (403 `local_only`) unless the server listens on this computer alone.
With no live worker, requests are accepted until the queue is full, and `/v1/ready` says 503 `no_worker`.

## 12. Files and interfaces

CommonJS for `.js`, modules for `.mjs`. No dependencies. Every clock, random source and timer is injected.

| File | Interface |
|---|---|
| `fleet/protocol.js` | `VERSION, LIMITS, TIMES, CODES`, `checkTimes(t)`, `attemptId(job, epoch, n)`, `parseAttempt(s)`, `check.register/heartbeat/events/leave/command(body) -> clean body or throws {status, code, message}` |
| `fleet/router.js` | `STRATEGIES`, `createRouter({strategy, seed}) -> {choose(candidates, job) -> {worker, why}, strategy, set(strategy)}` |
| `fleet/registry.js` | `createRegistry({clock, times, breaker}) ->` `register(msg) -> {session, lost: [attempt], stop: [attempt]}`, `heartbeat(msg) -> {stop, lost}`, `contact(session)`, `stream(session, open)`, `leave(session) -> {lost}`, `expire() -> {lost: [{attempt, why}], changed: [{workerId, from, to}]}`, `nextDeadline()`, `resumeAfterPause()`, `assign(workerId, attempt, {workMs, c})`, `accepted(attempt)`, `settle(attempt, outcome)`, `candidates(job, {avoid}) -> [..]`, `why(job) -> null or reason`, `free()`, `list() -> display rows`, `owner(attempt)`, `drain(workerId, on)` |
| `fleet/store.js` | `openFleetStore(file, {clock: wallClock}) -> {epoch, accepted(j, key), assigned(j, a), outputStarted(j, a), requeued(j, why), final(j, state, code), reset(ids), recover() -> {queued: [], ended: []}, job(id), dead(limit), key(hash), history(after, limit), note(event), close()}`. Every method is one transaction. Failures throw `{code: 'store_unavailable', clean: boolean}` |
| `fleet/fleet.js` | `createFleet({store, registry, router, protocol options, port, token, clock}) -> ` worker interface `{kind: 'fleet', mock, elastic: true, rates, free, can, onCapacity, run(job, ctx)}` and `{listen, close, snapshot, drain, resume, setRouting, onEvent}` |
| `fleet/agent.js` | `createAgent({url, token, workerId, incarnation, replaces, places, models, backend, kind, adapter, clock, times}) -> {start, drain, stop, isolate(ms), state}` |
| `fleet/worker.mjs` | command line: `--kind synthetic --id w1 --places 2 --speed 1 --fail 0 --models a,b`, `--kind llama --url http://127.0.0.1:PORT` |
| `fleet/launcher.mjs` | starts coordinator and demo workers, kills only its own children, one command per demonstration |
| `queue.js`, `scheduler/`, `serve.js`, `runtime/api-v1.js`, `runtime/metrics.js` | the extensions of section 1, routes, metrics |
| `web/app/views/fleet.mjs` (`#/fleet`), `web/app/views/failures.mjs` with `web/app/components/fleet-lab.mjs` (`#/failures/fleet`) | pages |
| `fleet/coordinator.js` | puts store, registry, router and fleet together for `gateway.js`, and speaks to the launcher |

`run(job, ctx)` of the fleet settles only when the place is really free by the rules above, like every worker here. Its error carries `{code, retryable, charged, lostWorker}`.

HTTP for pages: `GET /v1/fleet` -> `{mode: 'fleet'|'single', kind, routing, strategies, epoch, times, launcher: boolean, workers: [{workerId, incarnation (first 8), state, reason, kind, places, active, models, backend, speed: {inputRate, outputRate}|null, done, failed, lost, lastContactMs, since, startedJobs: [{id, attempt, sinceMs}], breaker}], backends: [{id, places, active, held}], counters: {...}, recovery: {restored, resubmit, interrupted, at}}`.
`POST /v1/fleet/routing {strategy}`, `GET /v1/fleet/dead`, `GET /v1/fleet/history?after=`, `POST /v1/fleet/lab {action, workerId, ...}`. Events on `/v1/events`: `assigned {id, attempt, worker, why}`, `attempt_lost {id, attempt, worker, why, next: 'requeued'|'failed', because}`, `fleet_worker {worker, from, to, reason}`, `stale {attempt, worker, message}`, `coordinator_paused {ms}`, `recovered {id, as}`.

Orphans: the launcher starts children with an IPC channel. A child ends itself when that channel closes, even if the launcher was killed.
Lab actions (`POST /v1/fleet/lab {action, workerId, ...}`: `add`, `kill`, `restart`, `isolate`, `freeze`, `slow`, `drain`, `resume`, `restart-coordinator`) go from the coordinator to the launcher over IPC. Without a launcher they answer 409 `no_launcher`. They name a worker id, never a process id.

## 13. Messages between the launcher and its children (IPC, not the network)

| Direction | Message |
|---|---|
| worker to launcher | `{type: 'hello', workerId, incarnation}` once, before registering |
| launcher to worker | `{type: 'isolate', ms}`, `{type: 'slow', factor}` (1 is normal) |
| coordinator to launcher | `{type: 'ready', port, fleetPort}` once, `{type: 'lab', n, action, workerId, ...args}` |
| launcher to coordinator | `{type: 'lab', n, ok, code?, message?, result?}` |

A worker started by the launcher gets `FIRSTTOKEN_FLEET_URL` (`http://127.0.0.1:PORT`) and `FIRSTTOKEN_FLEET_TOKEN` in its environment and, after a restart, `--replaces INCARNATION`.
`drain` and `resume` need no launcher: the coordinator does them itself. `kill`, `restart`, `add`, `isolate {ms}`, `freeze {ms}`, `slow {factor}` and `restart-coordinator` go to the launcher.
A lab action with a wrong worker id answers 404 `unknown_worker`, one that does not fit the worker's state 409 `not_possible`.
