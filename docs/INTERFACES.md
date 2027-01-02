# Module contracts

Every module below is built against this file. If the code and this file disagree, that is a bug in one of them.

## Ground rules

- Node 22.18, **zero npm dependencies**. All times are milliseconds. All sizes are tokens.
- `scheduler/`, `sim/` and `ml/runtime.mjs` are plain ES modules with no Node imports, so the *same file* runs in the
  live gateway, the offline research harness and the browser. CommonJS files load them with `require('./scheduler/index.mjs')`.
- `engine.js`, `data/code.csv`, `models.json` and `results/benchmark.json` are frozen reference inputs. Never edit them.
- The scheduler never sees a request's true output length. Only the simulator's server model and the worker do.
- Helper code used by tests lives in `testing/`, not `test/` (Node runs every file under `test/` as a test).

## 1. Ticket: what a scheduler may know about a waiting request

```js
{ id, arrival,                // arrival on the same clock as `now`
  inputTokens,                // known on arrival
  predictedOutput,            // estimator output, tokens. Missing -> policy uses ctx.defaultOutput
  predictedLow, predictedHigh,// optional prediction interval
  deadline,                   // optional, absolute ms, for first token
  priority,                   // optional integer, 0 = most urgent, default 1
  tenant, weight,             // optional, for fair queuing. default 'default', 1
  passed }                    // times a later arrival was served first. Maintained by the scheduler, not the caller
```

## 2. Scheduler (`scheduler/index.mjs`)

```js
export const POLICIES            // {id: PolicyDef}
export function listPolicies()   // PolicyDef[] without functions, JSON-safe
export function createScheduler(policyId, params, ctx) // throws on unknown id or bad params

PolicyDef = { id, label, family, summary, goodWhen, badWhen,
  requires: {prediction, deadline, tenant, preemption},   // booleans
  params: {name: {default, min, max, step, label}} }

Scheduler = {
  push(ticket, now), pop(now) -> ticket | null, remove(id) -> ticket | null,
  peek(now) -> id | null,                    // no state change
  onComplete(ticket, now, {outputTokens} | {usedMs}), // after a request finished | worker time it held if it did not
  shouldPreempt(running, now) -> id | null,  // only when requires.preemption. running: [{ticket, remainingPredicted}], in output tokens
  explain(now) -> {policy, rule, chosen, order: [{id, score, passed, waited, reason}]}, // no state change
  size, tickets() }                          // tickets(): copies, arrival order

ctx = {inputRate, outputRate, workers, defaultOutput}
```

Policy ids: `fifo`, `short`, `simple` (capped shortest prompt, param `cap`), `sjf` (predicted service time), `guarded`
(sjf + cap), `srpt` (preemptive, simulation only), `aging`, `priority`, `edf`, `wfq`, `robust` (uses the prediction
interval), `adaptive`. The first three must choose exactly what `engine.take` chooses.

A policy with `requires.preemption` is refused by the live gateway: neither the mock worker nor the adapters for Ollama and llama.cpp can pause and
resume a running generation.

## 3. Simulator (`sim/index.mjs`)

```js
simulate({requests, policy: {id, params}, server, admission, faults, seed}) -> {results, metrics, timeline, decisions}

Request = {id, arrival, input, output, predicted, low, high, deadline, priority, tenant, weight, cancelAt}
server  = {model: 'slot',  workers, inputRate, outputRate, target}        // one request per worker, as engine.js
        | {model: 'batch', workers, maxBatch, kvTokens, prefillRate, stepBaseMs, stepPerSeqMs, target}
admission = {maxQueue, maxWaitMs, shedLate}                                // all optional
faults  = [{worker, at, until}]                                           // worker down between two instants
Result  = {id, state: 'done'|'failed'|'cancelled'|'rejected'|'timeout', worker, input, output, arrival, start, first,
  finish, wait, ttft, tpot, total, passed, tenant, priority, deadline, metDeadline, preemptions, retries}

summarize(results, {target, server}) -> metrics
metrics = {n, done, failed, cancelled, rejected, timeout, onTime, onTimeRate, ttft: {p50,p95,p99,mean}, wait: {...},
  total: {...}, tpot: {...}, longTtftP95, throughputRps, tokensPerSec, utilization, deadlineRate, maxPassed, maxWait,
  starved, jain, slowdown: {p50,p95,p99,mean}, makespan}

generate({kind, seed, count, rate, ...}) -> Request[]   // sim/workloads.mjs, seeded, plus fromTrace(rows, options)
pairedBootstrap(a, b, {seed, iterations, statistic}) -> {estimate, low, high}   // sim/stats.mjs
```

`slot` with `fifo`, `short` or `simple` must reproduce `engine.replay` exactly on the Azure trace.

## 4. Worker (`mock-worker.js`, `ollama-worker.js`, `llama-worker.js`)

```js
worker = {mock: boolean, modelId, run(job, ctx) -> Promise}
job = {id, inputTokens, prompt, model, maxTokens, planKey, generation: {temperature, seed, stop}}   // prompt only for non-mock workers. planKey: stable workload key
ctx = {signal, upstream(), text(chunk), usage({promptTokens, cachedTokens, outputTokens, loadMs, promptEvalMs, evalMs, finishReason}),
  headers(), progress({processed, total}), tokens(count)}   // optional calls: the answer's headers arrived, prompt tokens read so far, answer tokens so far
```

`run` settles only when the work has really stopped. A slot is reused after it settles, never merely because abort was requested. For llama.cpp the adapter closes the connection and then asks the server (`/metrics`) until it works on no more requests than are being answered, for at most 30 seconds. This matters while a prompt is read: the server reads it to the end, up to 3.7 s in our measurement, although nobody listens any more. While it writes, it stops after about 20 ms. A server without `/metrics` cannot be asked. Then the slot counts as free once the connection is closed.

A worker that knows its speed offers `rates: {inputRate, outputRate}` in tokens per second. The queue passes it to the scheduler as `ctx`.
A worker that does not know it leaves `rates` undefined, and the scheduler's defaults apply.

Optional parts of a worker for a real model: `kind` ('ollama' is assumed when missing), `health()`, `listModels()`, `info {id, file, slots, contextPerSlot, build}`,
`maxParallel` (the queue refuses more workers than that, because the rest would wait inside the model server where no rule applies),
`countTokens(prompt)` (exact size, chat template included) and `roomFor(maxTokens)` (longest prompt that still fits).
`runtime/upstream.js` holds what both model adapters share: one connection per request, streamed lines, timeouts, and settling only once the connection is closed.
`runtime/llama-server.js` starts and stops an installed `llama-server`. Neither ever downloads anything.

## 5. HTTP API v1 (`gateway.js`). Loopback only by default. The unversioned routes keep working unchanged.

| Route | Purpose |
|---|---|
| `GET /v1/health`, `GET /v1/ready` | liveness `{ok, uptimeMs, version}`; readiness `{ready, reasons}` with 200 or 503 |
| `GET /v1/policies` | `{policies: [PolicyDef + {live, liveReason}]}` |
| `GET /v1/state` | snapshot, below |
| `GET /v1/events` | server-sent events: `snapshot` first, then every event below |
| `POST /v1/jobs` | `{prompt \| inputTokens, priority, tenant, deadlineMs, maxTokens, model, temperature, seed, stop}`; 400 `prompt_too_long` if prompt and answer limit do not fit the model's context; header `Idempotency-Key` optional; 202 Job. The same key and body return the same job with `idempotency-replayed: true`; the same key with another body is 409. Keys last 10 minutes, at most 1,000 |
| `GET /v1/jobs/:id`, `DELETE /v1/jobs/:id` | Job; cancel |
| `GET /v1/jobs/:id/stream` | server-sent events `text {i, text}`, `usage {...}`, `end {state}`. Text is held in memory only, never stored |
| `GET /v1/explain` | `Scheduler.explain` for the live queue |
| `POST /v1/config` | `{policy, params, workers, maxQueue, timeoutMs, dropLate}`; 409 unless idle. `dropLate: true` refuses a request with a deadline that can no longer be met: state `failed`, error `too_late` |
| `POST /v1/reset`, `POST /v1/demo/burst` | burst body `{policy, params, scenario, dropLate}`; scenario `mixed` (default), `long-first`, `tenants`, `deadlines` |
| `POST /v1/faults` | mock only: `{kind: 'crash'\|'slow'\|'hang', count}` affects the next `count` dispatches |
| `POST /v1/experiments` | `{policies, seed, count, params, metric, label}`; runs live comparison, stores it, returns Experiment; 409 while live work or another comparison is running |
| `GET /v1/experiments`, `GET\|DELETE /v1/experiments/:id` | list `{experiments}`; one; delete |
| `POST /v1/experiments/:id/replay`, `GET /v1/experiments/:id/export?format=json\|csv` | re-run with the same settings, returns Experiment plus `replay: {of, sameBurst, orderMatches: {policy: bool}, deterministicMatch}`; download |
| `GET /v1/models` | `{mode: 'mock'\|'ollama'\|'llama', selected, available: [{name, sizeBytes}], reason}`; with llama.cpp also `file, slots, contextPerSlot, build, defaults, promptCache, rates` |
| `GET /v1/registry` | contents of `mlops/registry.json`, or `{available: false}` |
| `GET /v1/prediction` | the optional model that reads the prompt: its registry, the one in use or `null`, and its counters. See [PREDICTION.md](PREDICTION.md) |
| `GET /v1/research`, `GET /v1/research/:name` | `{reports: [name]}` from `research/results/*.json`; one file |
| `GET /metrics` | Prometheus text format, prefix `firsttoken_` |
| `GET /app/`, `GET /lib/{scheduler,sim,advisor}/`, `GET /lib/ml/runtime.mjs` | the web application, and the modules it shares with the server |

Errors are always `{error: code, message, requestId}`. Every response carries `x-request-id`.
A body with a field that a v1 route does not know is refused with 400, so a misspelt option is never ignored in silence.

```js
Job = {id, state, mock, inputTokens, sizeSource, tenant, priority, deadlineMs, model, bypassed, startOrder, worker,
  arrivedAt, dispatchedAt, waitMs, firstPacketMs, firstTextMs, totalMs, tpotMs, outputTokens, visibleChunks, attempts,
  metFirstTokenGoal, error, lifecycle: [{state, t}],
  phase,      // finer than state, and only what was observed: null | 'sent' (nothing back yet) | 'reading' (the model server reports progress) | 'writing'
  progress,   // {processed, total} prompt tokens, in the steps the model server reports, or null
  timing,     // ms after arrivedAt: received (<= 0: the request reached the gateway), decided (the rule picked it), dispatched, headers, reading, generated
              // (the model server said it was done), released (the worker was free again). A cancelled job: released - totalMs = how long the worker took to let go
  engine}     // the model server's own numbers: {promptTokens, cachedTokens, outputTokens, promptEvalMs, evalMs, finishReason: 'stop' | 'length'}, or null
sizeSource: 'declared' | 'estimate_chars_div_4' | 'tokenizer' (counted by the model's own tokenizer)
state: queued -> running -> streaming -> done | failed | cancelled   (queued -> cancelled is legal; retry returns to queued; queued -> failed only with dropLate, error too_late)

Snapshot = {mode, mock, modelId, config: {policy, policyLabel, params, cap, workers, maxQueue, timeoutMs}, now, lastSeq,
  nextId, queued: [Job], running: [Job], jobs: [Job], workers: [{id, state, jobId, busyMs, completed, failed, stuck, breaker}], summary,
  held, draining, totals: {submitted, done, failed, cancelled}, estimator: {id, source: 'registry'|'fallback', reason}}
totals counts every job since the last reset. summary covers the jobs still listed: all open ones and the last 200 that ended.
worker.id is a name, 'w1', 'w2' and so on, never a number. worker.state: idle | busy | stopping | open        // open: circuit breaker is refusing work

events are flat: {seq, type, t, ...fields}. `id` is the job, `worker` a worker id. web/app/lib/events.mjs puts each into words.
  arrival, dispatch {id, waitMs, bypassed, worker, attempt}, progress {id, processed, total}, first_text {id, firstTextMs}, completion, cancellation {id, wasRunning},
  job_error {id, error}, retry {id, attempt, delayMs, error}, fault {id, worker, kind}, config, reset {config},
  worker {worker, state: idle|open|stopping, reason, stuck?}; with worker: null, state held|released: all workers lent to a comparison

Experiment = {id, label, createdAt, parentId, mock, modelId, estimator, seed, count, burst, metric, policies, params: {policy: {}},
  jobs: [{label, inputTokens, tenant, priority, deadlineMs, results: {policy: {startOrder, waitMs, firstTextMs, ...}}, winners, losers}],
  summary: {policy: {}}, note}
```

## 6. Estimator artifacts (`ml/artifacts/<id>/`)

`model.json` is executable by `ml/runtime.mjs`: `loadModel(json).predict(features) -> {p50, low, high}`.
`manifest.json`:

```json
{"id": "gbdt-v2", "kind": "gbdt", "task": "output_tokens", "featureVersion": "f2",
 "dataset": {"name": "azure-code-2023", "sha256": "...", "rows": 8819, "split": {"train": [0, 5291], "val": [5291, 7055], "test": [7055, 8819]}},
 "training": {"seed": 71, "params": {}, "library": "scikit-learn 1.7.0", "command": "..."},
 "metrics": {"val": {"mae": 0, "spearman": 0, "coverage80": 0}, "test": {}},
 "sha256": {"model.json": "..."}}
```

## 7. Registry (`mlops/registry.json`)

```json
{"version": 1, "champion": "constant-v1", "previous": null,
 "models": [{"id": "...", "kind": "...", "status": "champion|candidate|rejected|retired", "manifest": "ml/artifacts/.../manifest.json",
   "metrics": {"valMae": 0, "valSpearman": 0}, "decision": {"at": "ISO", "verdict": "promoted|rejected", "reasons": [], "scheduling": {}}}],
 "events": [{"at": "ISO", "type": "registered|evaluated|promoted|rejected|rollback", "model": "...", "note": "..."}]}
```
