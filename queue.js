'use strict';
// Local job queue and dispatcher. The scheduler (scheduler/index.mjs, the same file the simulator and the browser use)
// decides who is next; worker slots (runtime/slots.js) decide when somebody can start. The scheduler sees only what is
// known on arrival, never the worker's planned output. All times are monotonic milliseconds.
const E = require('./engine');
const {POLICIES: DEFS, createScheduler} = require('./scheduler/index.mjs');
const {HttpError, int} = require('./runtime/errors');
const {isFinal, transition} = require('./runtime/lifecycle');
const {createBreaker} = require('./runtime/breaker');
const {createSlots} = require('./runtime/slots');

const LIMITS = {maxInputTokens: 1e6, maxQueue: 1000, maxWorkers: 8, maxCap: 1000, maxTimeoutMs: 600000, maxPriority: 9,
  maxOutputTokens: 4096, maxRetries: 5};
const MAX_STARTS = 20; // of one job, charged or not (docs/FLEET.md section 7)
const DEFAULT_OUTPUT = 13; // median output length of the training split; used when there is no prediction
const OLD_LABELS = {fifo: 'Arrival order', short: 'Shortest prompt', simple: 'Capped shortest prompt'};

// Why a policy cannot run live, or null when it can.
const liveReason = id => DEFS[id]?.requires.preemption ? `${DEFS[id].label} needs to pause a running request and resume it later. ` +
  'Neither the mock worker nor the adapters for Ollama and llama.cpp can do that, so it runs in the simulator only.' : null;
const POLICIES = Object.fromEntries(Object.values(DEFS).filter(d => !liveReason(d.id)).map(d => [d.id, OLD_LABELS[d.id] ?? d.label]));

function checkPolicy(id) {
  if (typeof id !== 'string' || !Object.hasOwn(DEFS, id)) throw new HttpError(400, 'invalid_policy', 'policy must be one of ' + Object.keys(POLICIES).join(', '));
  if (liveReason(id)) throw new HttpError(400, 'policy_not_live', liveReason(id));
  return id;
}
const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const hasCap = policy => Object.hasOwn(DEFS[policy].params, 'cap');
// rates: how fast the worker reads and writes, in tokens per second, when it knows. Rules that weigh reading a prompt
// against writing an answer depend on it, and so do the times shown to people.
const rateOf = (rates, k) => Number.isFinite(rates?.[k]) && rates[k] > 0 ? rates[k] : E.defaults[k];
function buildScheduler({policy, params, workers}, rates) {
  try { return createScheduler(policy, params, {inputRate: rateOf(rates, 'inputRate'), outputRate: rateOf(rates, 'outputRate'), workers, defaultOutput: DEFAULT_OUTPUT}); }
  catch (e) { throw new HttpError(400, 'invalid_params', e.message); }
}

// `cap` is the older name for params.cap. It is kept in step so that both APIs describe the same setting.
function validateConfig(c) {
  const out = {policy: 'fifo', cap: 3, maxQueue: 64, workers: 1, timeoutMs: 30000, maxEvents: 500, maxDone: 200, maxRetries: 0,
    retryBaseMs: 200, stopGraceMs: 5000, breakerThreshold: 0, breakerCooldownMs: 5000, dropLate: false, maxQueuePerTenant: 0, minTimeoutMs: 1, ...c};
  checkPolicy(out.policy);
  if (out.params !== undefined && !plain(out.params)) throw new HttpError(400, 'invalid_params', 'params must be an object');
  out.params = {...out.params};
  if (hasCap(out.policy)) out.cap = out.params.cap = out.params.cap ?? out.cap;
  int(out.cap, 'cap', 0, LIMITS.maxCap);
  int(out.maxQueue, 'maxQueue', 0, LIMITS.maxQueue);
  int(out.workers, 'workers', 1, LIMITS.maxWorkers);
  int(out.minTimeoutMs, 'minTimeoutMs', 1, LIMITS.maxTimeoutMs); // a fleet needs more than its lease
  int(out.timeoutMs, 'timeoutMs', out.minTimeoutMs, LIMITS.maxTimeoutMs);
  int(out.maxQueuePerTenant, 'maxQueuePerTenant', 0, LIMITS.maxQueue); // 0: no limit of its own
  int(out.maxEvents, 'maxEvents', 1, 100000);
  int(out.maxDone, 'maxDone', 1, 100000);
  int(out.maxRetries, 'maxRetries', 0, LIMITS.maxRetries);
  int(out.retryBaseMs, 'retryBaseMs', 1, 60000);
  int(out.stopGraceMs, 'stopGraceMs', 1, LIMITS.maxTimeoutMs);
  int(out.breakerThreshold, 'breakerThreshold', 0, 1000); // 0: no breaker. The gateway turns it on
  int(out.breakerCooldownMs, 'breakerCooldownMs', 1, LIMITS.maxTimeoutMs);
  if (typeof out.dropLate !== 'boolean') throw new HttpError(400, 'invalid_dropLate', 'dropLate must be true or false');
  out.params = buildScheduler(out).params ?? out.params; // defaults filled in, bad values refused
  return out;
}
// Settings that are not mentioned stay as they are, except that parameters belong to one policy.
function mergeConfig(current, patch) {
  if (patch.params !== undefined && !plain(patch.params)) throw new HttpError(400, 'invalid_params', 'params must be an object');
  const policy = checkPolicy(patch.policy !== undefined ? patch.policy : current.policy);
  const params = {...(policy === current.policy ? current.params : {}), ...patch.params};
  if (patch.cap !== undefined && patch.params?.cap === undefined && hasCap(policy)) params.cap = patch.cap;
  return validateConfig({...current, ...patch, policy, params});
}

const median = a => a.length ? a.slice().sort((x, y) => x - y)[Math.floor((a.length - 1) / 2)] : null;
// Optional settings for how the answer is generated. null: the worker's own default.
function checkGeneration({temperature = null, seed = null, stop = null}) {
  if (temperature !== null && !(typeof temperature === 'number' && temperature >= 0 && temperature <= 2)) throw new HttpError(400, 'invalid_temperature', 'temperature must be a number from 0 to 2');
  if (seed !== null) int(seed, 'seed', 0, 2 ** 31 - 1);
  if (stop !== null && !(Array.isArray(stop) && stop.length >= 1 && stop.length <= 4 && stop.every(s => typeof s === 'string' && s.length >= 1 && s.length <= 64)))
    throw new HttpError(400, 'invalid_stop', 'stop must be a list of 1 to 4 texts of up to 64 characters');
  return {temperature, seed, stop};
}
const SAFE_CODE = /^[\w.-]{1,40}$/;
const stopped = () => new HttpError(503, 'store_unavailable', 'jobs cannot be stored, so the coordinator is stopping');
// Why a waiting job cannot start, for people.
const WAITING = {no_worker: 'No worker is connected.', no_worker_for_model: 'No connected worker has this model.',
  workers_for_model_busy: 'Every worker that has this model is busy.', backend_full: 'The model server behind the free workers is full.',
  retry: 'Its last attempt failed. It waits a moment before the next one.',
  previous_attempt: 'The coordinator was restarted. The process that had this job may still be working on it.'};
// Failures that come from the request itself and say nothing about the health of the worker.
const REQUEST_FAULTS = new Set(['model_not_found', 'context_exceeded', 'no_prompt', 'invalid_model']);

// worker, job and ctx: docs/INTERFACES.md section 4. Extra options: slots (share a pool with another queue),
// estimator (runtime/estimator.js), observe(event), and output(type, id, data), which receives generated text.
// The queue itself never keeps any text.
//
// A fleet of worker processes (docs/FLEET.md section 1) is a worker with `elastic: true`. It also offers, and the queue uses:
//   free() -> requests that could start now    can(job) -> null | reason    onCapacity(fn): call fn whenever one of the two may have changed
//   optional: unknownModel(model) -> boolean    onHolding(fn): call fn(incarnation, [attemptId]) at every registration and heartbeat
// can() gets {id, model, inputTokens, maxTokens, predictedOutput, avoid}. run() must take the place before it returns its promise,
// because free() and can() are asked again at once. Its job also has attempt (the number n), avoid (the worker that had it last, or
// null), predictedOutput and timeoutMs. Its error is {code, retryable, charged, lostWorker: workerId | true | false}. Its ctx also has
//   assigned({worker, incarnation, attempt, why}): first of all, and before the start command is sent. false: the job is over, send nothing
//   settled: a promise. After run() has settled, wait for it before acknowledging anything to the worker process. It resolves when the
//     queue has dealt with the end of the attempt and stored it, whoever won, and is rejected if it could not be stored
// Any function of ctx throws store_unavailable when the journal has failed: then nothing may be acknowledged or sent.
//
// journal: fleet/store.js, only with an elastic worker. Every change is stored before anybody can see it. If that fails, the queue
// stands still for good and calls fatal(error, ids of unfinished jobs) once. random: for the backoff of a fleet.
function createQueue(opts = {}) {
  const {worker, now = () => performance.now(), slots: shared = null, estimator = null, output = null, observe = null, goalMs = E.defaults.target,
    journal = null, fatal = null, random = Math.random, ...rest} = opts;
  if (!worker || typeof worker.run !== 'function') throw new Error('worker.run required');
  const elastic = worker.elastic === true;
  if (journal && (!elastic || typeof fatal !== 'function')) throw new Error('a journal needs an elastic worker and fatal(error)');
  let cfg = validateConfig(rest);
  const isMock = worker.mock !== false; // only an explicit mock:false worker is treated as non-mock
  const origin = now();
  const clock = () => Math.round((now() - origin) * 1000) / 1000;
  const slots = shared ?? createSlots({size: elastic ? 0 : cfg.workers, clock, stopGraceMs: cfg.stopGraceMs});
  const breakers = new WeakMap(), listeners = new Set();
  const newScheduler = () => buildScheduler(cfg, worker.rates);
  let sched = newScheduler(), jobs = new Map(), running = new Set(), events = [];
  let seq = 0, nextId = (journal?.nextJob ?? 1) - 1, startCount = 0, planCount = 0;
  let ended = new Set();    // finished jobs that are still listed, in the order they ended
  let chosen = [];          // already picked by the scheduler, waiting for a slot that is still stopping
  let backoff = new Map();  // job -> timer, waiting to be retried
  let held = null, draining = false, closed = false, wake = null, dead = null, pumpDue = false;
  const totals = {submitted: 0, restored: 0, dispatched: 0, retried: 0, done: 0, failed: 0, cancelled: 0, stuck: 0, breakerTrips: 0};
  let atReset = {...totals};

  /* ---------- the journal: store first, then let it be seen ---------- */

  // After a failed write nobody knows what the next coordinator will find, so this one must not decide or say anything more.
  function die(error) {
    if (dead) return;
    dead = error ?? new Error('stopped');
    clearTimeout(wake);
    for (const t of backoff.values()) clearTimeout(t);
    for (const j of running) clearTimeout(j.timer);
    try { fatal?.(dead, [...jobs.values()].filter(j => !j.finished).map(j => j.id)); } catch { /* the caller's own affair */ }
  }
  function put(write) { // true when it is stored, or when nothing is being stored
    if (dead) return false;
    if (!journal) return true;
    try { write(); return true; } catch (e) { die(e); return false; }
  }
  // All that is ever stored of a job. No prompt, no stop texts, no answer.
  const row = j => ({id: j.id, n: j.n, recipe: j.recipe, inputTokens: j.inputTokens, sizeSource: j.sizeSource, tenant: j.tenant, priority: j.priority,
    weight: j.ticket.weight, deadlineMs: j.deadlineMs, model: j.model, maxTokens: j.maxTokens, planKey: j.planKey, temperature: j.generation.temperature,
    seed: j.generation.seed, starts: j.attempts, charged: j.charged, attempt: j.assignment?.attempt ?? null, worker: j.assignment?.worker ?? null,
    lastError: j.lastError, outcome: j.outcome, firstTextMs: j.firstTextMs, totalMs: j.totalMs, outputTokens: j.outputTokens});
  // The final state, once. finish() calls it too; whoever has an effect before finish() calls it first.
  function seal(j, state, error = null) {
    if (j.sealed) return !dead;
    if (journal) j.totalMs = clock() - j.arrivedAt;
    return j.sealed = put(() => journal.final(row(j), state, error));
  }

  function emit(type, data = {}) {
    if (dead) return null;
    const ev = {seq: ++seq, type, t: clock(), ...data};
    events.push(ev);
    if (events.length > cfg.maxEvents) events.splice(0, events.length - cfg.maxEvents);
    try { observe?.(ev); } catch { /* measuring must not stop the queue */ }
    for (const fn of [...listeners]) { try { fn(ev); } catch { listeners.delete(fn); } }
    return ev;
  }
  const send = (type, id, data) => { if (!dead) try { output?.(type, id, data); } catch { /* neither must streaming */ } };

  const advise = ask => { if (!estimator) return null; try { return ask(estimator); } catch { return null; } }; // a prediction is only advice

  /* ---------- what callers see ---------- */

  const metGoal = j => j.state === 'done' && j.firstTextMs !== null && j.firstTextMs <= goalMs;
  const inTime = j => j.firstTextMs !== null && j.firstTextMs <= j.deadlineMs;
  function inspectJob(j) {
    const gaps = (j.outputTokens ?? 0) - 1;
    return {id: j.id, state: j.state, mock: isMock, inputTokens: j.inputTokens, sizeSource: j.sizeSource, tenant: j.tenant,
      priority: j.priority, deadlineMs: j.deadlineMs, model: j.model, maxTokens: j.maxTokens, bypassed: j.ticket.passed,
      startOrder: j.startOrder, worker: j.worker, arrivedAt: j.arrivedAt, dispatchedAt: j.dispatchedAt, waitMs: j.waitMs,
      firstPacketMs: j.firstPacketMs, firstTextMs: j.firstTextMs, totalMs: j.totalMs,
      tpotMs: gaps > 0 && j.lastTextMs !== null ? (j.lastTextMs - j.firstTextMs) / gaps : null, outputTokens: j.outputTokens,
      predictedOutput: j.ticket.predictedOutput ?? null, predictedLow: j.ticket.predictedLow ?? null, predictedHigh: j.ticket.predictedHigh ?? null, ...(j.predictedBy ? {predictedBy: j.predictedBy} : {}),
      visibleChunks: j.visibleChunks, attempts: j.attempts, metFirstTokenGoal: metGoal(j),
      metDeadline: j.deadlineMs === null || !isFinal(j.state) ? null : inTime(j), fault: j.fault, error: j.error,
      phase: phaseOf(j), progress: j.progress && {...j.progress}, timing: {...j.timing}, engine: j.engine && {...j.engine}, temperature: j.generation.temperature, seed: j.generation.seed,
      lifecycle: j.lifecycle.map(l => ({...l})),
      ...(elastic ? {charged: j.charged, lastError: j.lastError, waitingFor: waitingFor(j),
        assignment: j.assignment && {...j.assignment, incarnation: j.assignment.incarnation?.slice(0, 8) ?? null}} : {})};
  }
  // Finer than the state, and only what has been seen: `sent` nothing has come back yet, `reading` the model server reports progress
  // on the prompt, `writing` text is arriving.
  const phaseOf = j => j.state === 'streaming' ? 'writing' : j.state === 'running' ? (j.progress ? 'reading' : 'sent') : null;
  // The unversioned API has no `streaming` state, and says `running` as soon as a job has been picked for a slot,
  // including the moment in which that slot is still stopping its previous call. v1 says `queued` until the call starts.
  const view = j => ({...inspectJob(j), state: j.state === 'streaming' || chosen.includes(j) ? 'running' : j.state});
  const waitingJobs = () => [...jobs.values()].filter(j => j.state === 'queued').sort((a, b) => a.arrivedAt - b.arrivedAt || a.n - b.n);
  const waitingCount = () => sched.size + backoff.size;

  /* ---------- placement: only for a worker that can say which jobs it has room for ---------- */

  const blocked = j => worker.can?.(j.ask) ?? null;
  const placeable = elastic && worker.can ? t => blocked(jobs.get(t.id)) === null : undefined;
  // null: it could start, and the rule has not chosen it yet.
  const waitingFor = j => j.state !== 'queued' ? null : backoff.has(j) ? (j.previous ? 'previous_attempt' : 'retry') : blocked(j);
  function explain() {
    const x = sched.explain(clock(), placeable);
    for (const o of x.order) if (o.blocked) { o.waitingFor = blocked(jobs.get(o.id)); o.reason = WAITING[o.waitingFor] ?? 'No worker can take it now.'; }
    return x;
  }
  // Capacity changes come from inside the worker, perhaps while pump() is asking it for a place. So they are only noted here.
  function pumpSoon() {
    if (pumpDue) return;
    pumpDue = true;
    queueMicrotask(() => {
      pumpDue = false;
      pump();
    });
  }
  const off = elastic ? [worker.onCapacity?.(pumpSoon), worker.onHolding?.(holding)] : [];
  const nobody = () => worker.can?.({id: null, model: null, inputTokens: 1, maxTokens: null, predictedOutput: null, avoid: null}) === 'no_worker';
  // When somebody who was refused should ask again: the time the waiting work takes at the speed the fleet is configured with.
  function retryAfter(ask) {
    if (!elastic) return '1';
    if (['no_worker', 'no_worker_for_model'].includes(worker.can?.(ask))) return '60';
    let seconds = 0;
    for (const j of jobs.values()) if (j.state === 'queued') seconds += j.inputTokens / rateOf(worker.rates, 'inputRate') + (j.ticket.predictedOutput ?? DEFAULT_OUTPUT) / rateOf(worker.rates, 'outputRate');
    return String(Math.min(60, Math.max(1, Math.ceil(seconds / cfg.workers))));
  }

  /* ---------- slots and breakers ---------- */

  function breaker(slot) {
    if (!cfg.breakerThreshold || elastic) return null; // a fleet has one for each worker process
    if (!breakers.has(slot)) breakers.set(slot, createBreaker({threshold: cfg.breakerThreshold, cooldownMs: cfg.breakerCooldownMs}));
    return breakers.get(slot);
  }
  const accepts = slot => breaker(slot)?.allows(clock()) ?? true;
  const freeSlot = () => slots.active < cfg.workers ? slots.idle(accepts) : null;
  function slotFailed(slot) {
    if (!shared) slot.failed++;
    const b = breaker(slot);
    if (!b?.failure(clock())) return;
    totals.breakerTrips++;
    emit('worker', {worker: slot.id, state: 'open', jobId: null, reason: 'breaker_open', retryAt: b.openUntil});
  }
  function armWake() { // nothing else would call pump() when a breaker is ready to try again
    clearTimeout(wake); wake = null;
    if (closed || !(sched.size || chosen.length)) return;
    // A rest can end after pump() looked for a free worker and before this line. Such a time in the past still needs a wake-up, or the
    // queue stands still until the next request. Only idle slots count: a busy one calls pump() itself when it is done.
    const next = Math.min(...slots.list.filter(s => s.state === 'idle').map(s => breakers.get(s)?.openUntil ?? null).filter(u => u !== null));
    if (next !== Infinity) { wake = setTimeout(pump, Math.max(0, next - clock()) + 1); wake.unref?.(); }
  }
  const unwatch = slots.watch((what, slot) => {
    if (what === 'stuck') {
      totals.stuck++;
      emit('worker', {worker: slot.id, state: 'stopping', stuck: true, jobId: slot.jobId, reason: 'worker_stuck'});
      while (chosen.length > slots.vacating) requeue(chosen.pop()); // that slot is not coming back soon
    }
    pump();
    if (elastic) slots.resize(slots.active); // slots are only bookkeeping there, made when needed
  });

  /* ---------- moving jobs along ---------- */

  const requeue = j => sched.push(j.ticket, clock());
  function prune() {
    for (const j of ended) { // in the order they ended: a long job that was submitted early must not vanish as it finishes
      if (ended.size <= cfg.maxDone) break;
      ended.delete(j); jobs.delete(j.id); send('forget', j.id);
    }
  }
  // What a request used that did not finish. A worker that states its speed can be charged for time. Otherwise count the text so
  // far, in the same nominal units as a finished request.
  const used = j => j.dispatchedAt === null ? {usedMs: 0} : worker.rates ? {usedMs: clock() - j.dispatchedAt} : {outputTokens: j.visibleChunks ?? 0};
  function finish(j, state, error) {
    if (j.finished || !seal(j, state, error)) return;
    j.finished = true; j.error = error ?? null; j.prompt = null; ended.add(j);
    transition(j, state, clock());
    j.totalMs = clock() - j.arrivedAt;
    clearTimeout(j.timer);
    running.delete(j); totals[state]++;
    // An answer that ran into maxTokens was cut off, so its length says nothing about how long it would have been.
    const natural = state === 'done' && Number.isInteger(j.outputTokens) && !(j.maxTokens !== null && j.outputTokens >= j.maxTokens);
    // Only some estimators (runtime/length-model.js) can use "at least this long".
    advise(e => natural ? e.finish(j.id, clock(), j.outputTokens) : state === 'done' && e.cut && Number.isInteger(j.outputTokens) ? e.cut(j.id, clock(), j.outputTokens) : e.drop(j.id));
    if (state === 'done') sched.onComplete(j.ticket, clock(), {outputTokens: j.outputTokens ?? j.visibleChunks});
    else sched.onComplete(j.ticket, clock(), used(j)); // also when it was picked but never started, so that nothing is charged
    const base = {id: j.id, totalMs: j.totalMs, bypassed: j.ticket.passed};
    if (state === 'done') emit('completion', {...base, firstTextMs: j.firstTextMs, visibleChunks: j.visibleChunks, outputTokens: j.outputTokens});
    else if (state === 'cancelled') emit('cancellation', {...base, wasRunning: j.dispatchedAt !== null});
    else emit('job_error', {...base, error}); // not 'error': EventSource reserves that name
    send('end', j.id, {state, error: j.error});
    prune();
  }
  // Ask the worker to stop. The job is over for its caller at once; the slot is not free until run() has settled.
  function abandon(j, state, error) {
    if (!seal(j, state, error)) return;
    const slot = j.slot;
    slots.stopping(slot);
    emit('worker', {worker: slot.id, state: 'stopping', jobId: j.id, reason: error ?? state});
    j.ac.abort(Object.assign(new DOMException('This operation was aborted', 'AbortError'), {why: error ?? state}));
    finish(j, state, error);
    pump();
  }
  function retryOrFail(j, error, code) {
    if (elastic) return repeatOrEnd(j, error, code);
    // Only when the worker says a repeat could help, and never once text is out: it would be shown twice.
    if (draining || j.attempts > cfg.maxRetries || j.chunks > 0 || error?.retryable !== true) return finish(j, 'failed', code);
    repeat(j, code, Math.min(cfg.retryBaseMs * 2 ** (j.attempts - 1), 10000));
  }
  function repeat(j, code, delayMs) {
    clearTimeout(j.timer); running.delete(j);
    sched.onComplete(j.ticket, clock(), used(j)); // the next attempt is charged separately
    transition(j, 'queued', clock());
    j.worker = j.slot = j.firstPacketMs = j.dispatchedAt = j.waitMs = j.progress = j.engine = null; j.timing = {received: j.timing.received};
    totals.retried++;
    later(j, delayMs);
    emit('retry', {id: j.id, attempt: j.attempts, delayMs, error: code});
  }
  function later(j, delayMs) {
    const timer = setTimeout(() => { backoff.delete(j); requeue(j); pump(); }, delayMs);
    timer.unref?.();
    backoff.set(j, timer);
  }
  // The end of an attempt that did not succeed, in a fleet: docs/FLEET.md section 7. An attempt that never got as far as an
  // assignment is not charged either: no process has seen it.
  function repeatOrEnd(j, error, code) {
    const a = j.assignment, charged = !!a && error?.charged !== false;
    if (!charged) j.charged--;
    j.lastError = code; j.outcome = {code, charged, lost: !!error?.lostWorker};
    if (error?.retryable !== true) return finish(j, 'failed', code);
    const end = j.chunks > 0 ? 'interrupted_after_output' : j.charged > cfg.maxRetries || j.attempts >= MAX_STARTS ? 'attempts_exhausted'
      : draining && !journal ? code : null;
    if (!(end ? seal(j, 'failed', end) : put(() => journal.requeued(row(j), j.outcome)))) return;
    emit('attempt_lost', {id: j.id, attempt: a?.attempt ?? null, worker: a?.worker ?? null, why: code, next: end ? 'failed' : 'requeued', because: end ?? 'no_output_yet'});
    if (end) return finish(j, 'failed', end);
    j.ask.avoid = typeof error.lostWorker === 'string' ? error.lostWorker : a?.worker ?? j.ask.avoid;
    j.assignment = j.outcome = null;
    // Full jitter: many jobs lost together must not all come back together. During a drain nothing starts any more, it just stays.
    repeat(j, code, 1 + Math.floor(random() * Math.min(cfg.retryBaseMs * 2 ** (j.attempts - 1), 10000)));
  }

  function start(j, slot) {
    const attempt = ++j.attempts;
    j.charged++; j.previous = null;
    j.dispatchedAt = clock(); j.waitMs = j.timing.dispatched = j.dispatchedAt - j.arrivedAt;
    transition(j, 'running', j.dispatchedAt);
    j.worker = slot.id; j.slot = slot; j.startOrder ??= ++startCount;
    running.add(j); totals.dispatched++;
    breaker(slot)?.begin(clock());
    j.ac = new AbortController();
    const announce = name => emit('dispatch', {id: j.id, waitMs: j.waitMs, bypassed: j.ticket.passed, worker: name, attempt});
    if (!elastic) announce(slot.id); // a fleet says first which process it is
    j.timer = setTimeout(() => { slotFailed(slot); abandon(j, 'failed', 'timeout'); }, cfg.timeoutMs);
    j.timer.unref?.(); // a pending timeout must not keep an otherwise idle process alive
    const current = () => { // ignore late calls from an old attempt
      if (dead || (closed && journal)) throw stopped(); // and let nobody acknowledge what will not be stored
      return !j.finished && j.attempts === attempt && running.has(j);
    };
    const since = () => clock() - j.arrivedAt;
    const ctx = {signal: j.ac.signal,
      headers() { if (current()) j.timing.headers ??= since(); },
      upstream() { if (current()) j.firstPacketMs ??= since(); }, // first upstream packet, not visible text
      progress(p) { // how much of the prompt the model has read, if the worker can say
        if (!current() || !Number.isFinite(p?.total) || !Number.isFinite(p.processed) || j.firstTextMs !== null) return;
        j.timing.reading ??= since(); j.progress = {processed: p.processed, total: p.total};
        emit('progress', {id: j.id, ...j.progress});
      },
      tokens(n) { if (current() && Number.isInteger(n)) j.outputTokens = n; }, // so far
      text(chunk) {
        if (!current() || typeof chunk !== 'string' || !chunk) return;
        if (!j.chunks && !put(() => journal.outputStarted(row(j), j.assignment))) throw stopped(); // blank text counts: it is passed on
        send('text', j.id, {i: j.chunks++, text: chunk});
        if (!chunk.trim()) return; // blank text is passed on but is not visible
        j.visibleChunks++; j.lastTextMs = since();
        if (j.firstTextMs !== null) return;
        j.firstTextMs = j.lastTextMs;
        transition(j, 'streaming', clock());
        emit('first_text', {id: j.id, firstTextMs: j.firstTextMs});
      },
      usage(u) {
        if (!current() || !plain(u)) return;
        const clean = {};
        for (const k of ['promptTokens', 'cachedTokens', 'outputTokens', 'loadMs', 'promptEvalMs', 'evalMs']) if (Number.isFinite(u[k]) && u[k] >= 0) clean[k] = u[k];
        if (Number.isInteger(clean.outputTokens)) j.outputTokens = clean.outputTokens;
        if (u.finishReason === 'stop' || u.finishReason === 'length') clean.finishReason = u.finishReason;
        j.engine = {...clean}; j.timing.generated ??= since();
        send('usage', j.id, clean);
      }};
    let stored, lostIt;
    if (elastic) {
      ctx.settled = new Promise((yes, no) => { stored = yes; lostIt = no; });
      ctx.settled.catch(() => {}); // a worker that does not wait for it is not an unhandled error
      ctx.assigned = ({worker: name, incarnation = null, attempt: token, why = null}) => {
        if (!current()) return false;
        const a = {worker: name, incarnation, attempt: token, why};
        if (!put(() => journal.assigned(row(j), a))) throw stopped();
        j.assignment = a; j.worker = name;
        announce(name);
        emit('assigned', {id: j.id, attempt: token, worker: name, why});
        return true;
      };
    }
    const payload = {id: j.id, inputTokens: j.inputTokens, planKey: j.planKey, model: j.model ?? undefined, maxTokens: j.maxTokens ?? undefined,
      ...(isMock ? {} : {prompt: j.prompt ?? undefined, generation: j.generation}),
      ...(elastic ? {attempt, avoid: j.ask.avoid, predictedOutput: j.ticket.predictedOutput ?? null, timeoutMs: cfg.timeoutMs} : {})};
    const before = worker.faultState?.().applied;
    const settle = error => {
      if (dead || (closed && journal)) return;
      if (j.attempts === attempt) j.timing.released = since(); // for a cancelled job, minus totalMs, this is how long the worker took to let go
      if (!current()) { // finished earlier: cancelled, timed out or reset. Only now is the slot free.
        breaker(slot)?.abandon(clock());
        if (!slot.quiet) emit('worker', {worker: slot.id, state: accepts(slot) ? 'idle' : 'open', jobId: null, reason: 'stopped'});
        return;
      }
      if (!error) { if (!shared) slot.completed++; breaker(slot)?.success(); return finish(j, 'done'); }
      if (REQUEST_FAULTS.has(error.code)) { if (!shared) slot.failed++; breaker(slot)?.abandon(clock()); } else slotFailed(slot);
      retryOrFail(j, error, typeof error.code === 'string' && SAFE_CODE.test(error.code) ? error.code : 'worker_error');
    };
    slots.run(slot, j.id, () => worker.run(payload, ctx), elastic ? error => {
      try { settle(error); } catch (e) { lostIt(e); throw e; }
      if (dead || (closed && journal)) lostIt(stopped()); else stored();
    } : settle);
    const after = worker.faultState?.().applied; // the mock takes an injected fault as soon as run() is called
    if (before && after) for (const kind of Object.keys(after)) if (after[kind] > before[kind]) { j.fault = kind; emit('fault', {id: j.id, worker: slot.id, kind, applied: true}); }
  }

  // With dropLate on, a request whose first text could not arrive by its deadline even if it started now gives its turn to one that
  // still can. Requests without a deadline are never refused. If the worker's speed is unknown, only a deadline that has passed counts.
  function tooLate(j) {
    if (!cfg.dropLate || j.deadlineMs === null) return false;
    const soonest = worker.rates ? 1000 * (j.inputTokens / worker.rates.inputRate + 1 / worker.rates.outputRate) : 0;
    return clock() + soonest > j.arrivedAt + j.deadlineMs;
  }
  function pump() {
    if (held || closed || dead || (draining && journal)) return; // what has not started is safe in the store, and waits there for the next start
    if (elastic) {
      while (!dead && sched.size && worker.free() > 0) {
        const t = sched.pop(clock(), placeable);
        if (!t) break;
        const j = jobs.get(t.id);
        j.timing.decided = clock() - j.arrivedAt;
        if (tooLate(j)) { finish(j, 'failed', 'too_late'); continue; }
        if (!slots.idle()) slots.resize(slots.size + 1);
        start(j, slots.idle());
      }
      return;
    }
    const take = () => { const j = jobs.get(sched.pop(clock()).id); j.timing.decided = clock() - j.arrivedAt; return j; };
    for (let slot; (chosen.length || sched.size) && (slot = freeSlot());) { const j = chosen.shift() ?? take(); if (tooLate(j)) finish(j, 'failed', 'too_late'); else start(j, slot); }
    // The rule decides at the moment a slot is given up, as it always has. Only the worker call waits for the old one.
    while (sched.size && chosen.length < slots.vacating) chosen.push(take());
    armWake();
  }

  function submit({inputTokens, sizeSource = 'declared', tenant, priority, weight = 1, deadlineMs, maxTokens, model, prompt = null, receivedAt = null, ...generation}, {key = null} = {}) {
    tenant ??= 'default'; priority ??= 1; deadlineMs ??= null; maxTokens ??= null; model ??= null;
    int(inputTokens, 'inputTokens', 1, LIMITS.maxInputTokens);
    int(priority, 'priority', 0, LIMITS.maxPriority);
    if (typeof tenant !== 'string' || !/^[\w.-]{1,40}$/.test(tenant)) throw new HttpError(400, 'invalid_tenant', 'tenant must be 1..40 letters, digits, dots, dashes or underscores');
    if (deadlineMs !== null) int(deadlineMs, 'deadlineMs', 1, LIMITS.maxTimeoutMs);
    if (maxTokens !== null) int(maxTokens, 'maxTokens', 1, LIMITS.maxOutputTokens);
    if (model !== null && (typeof model !== 'string' || !/^[\w.:\/-]{1,100}$/.test(model))) throw new HttpError(400, 'invalid_model', 'model must be a model name');
    generation = checkGeneration(generation);
    if (dead) throw stopped();
    if (draining) throw new HttpError(503, 'shutting_down', 'the gateway is shutting down', {'retry-after': '5'});
    if (elastic && model !== null && worker.unknownModel?.(model)) throw new HttpError(400, 'unknown_model', 'no worker has this model');
    const n = nextId + 1, arrivedAt = clock();
    // Both only once the job is in: a refused one leaves no trace. planKey is its place in the workload since reset, so that a repeated
    // workload is the same work.
    const j = makeJob({n, inputTokens, sizeSource, tenant, priority, weight, deadlineMs, model, maxTokens, generation, prompt, planKey: 'p' + (planCount + 1),
      recipe: prompt === null && generation.stop === null ? 'generated' : 'private'}, arrivedAt);
    if (receivedAt !== null) j.timing.received = receivedAt - arrivedAt;
    const room = held ? 0 : elastic ? (worker.free() > 0 && blocked(j) === null ? 1 : 0)
      : slots.list.filter(s => s.state === 'idle' && accepts(s)).length + slots.vacating - chosen.length;
    if (waitingCount() >= cfg.maxQueue && room <= 0) throw new HttpError(429, 'queue_full', 'waiting queue is full', {'retry-after': retryAfter(j.ask)});
    if (cfg.maxQueuePerTenant && room <= 0 && waitingJobs().filter(w => w.tenant === tenant).length >= cfg.maxQueuePerTenant)
      throw new HttpError(429, 'tenant_queue_full', 'this tenant has as many requests waiting as it may have', {'retry-after': retryAfter(j.ask)});
    if (journal) try { journal.accepted(row(j), key); } catch (e) { // the only write that may fail without stopping everything: nobody has been promised anything
      if (e?.clean !== true) die(e);
      throw new HttpError(503, 'store_unavailable', 'the request could not be stored', {'retry-after': '5'});
    }
    nextId = n; planCount++;
    admit(j, arrivedAt, false, prompt);
    totals.submitted++;
    emit('arrival', {id: j.id, inputTokens, sizeSource, queued: waitingCount(), tenant, priority});
    pump();
    if (dead) throw stopped(); // it is in the store, and the same key will find it there
    return view(j);
  }
  // Changes nothing yet.
  function makeJob({n, inputTokens, sizeSource, tenant, priority, weight, deadlineMs, model, maxTokens, generation, prompt, planKey, recipe}, arrivedAt) {
    const id = 'job-' + String(n).padStart(6, '0'), ticket = {id, arrival: arrivedAt, inputTokens, priority, tenant, weight, passed: 0};
    if (deadlineMs !== null) ticket.deadline = arrivedAt + deadlineMs;
    return {id, n, state: 'queued', inputTokens, sizeSource, tenant, priority, deadlineMs, model, maxTokens, ticket, prompt: isMock ? null : prompt, planKey, recipe,
      startOrder: null, worker: null, slot: null, arrivedAt, dispatchedAt: null, waitMs: null, firstTextMs: null, firstPacketMs: null, lastTextMs: null,
      totalMs: null, outputTokens: null, visibleChunks: 0, chunks: 0, attempts: 0, fault: null, error: null, finished: false,
      // attempts rises at every start and names the attempt; charged alone is compared with the limit.
      charged: 0, assignment: null, outcome: null, lastError: null, previous: null, sealed: false, ask: {id, model, inputTokens, maxTokens, predictedOutput: null, avoid: null},
      generation, progress: null, engine: null, timing: {received: 0}, lifecycle: [{state: 'queued', t: arrivedAt}]};
  }
  // Only an estimator that says readsPrompt gets the prompt and the answer limit. The prompt is not kept here, and after a restart there is none.
  function admit(j, t, wait = false, prompt = null) {
    const p = advise(e => e.predict({id: j.id, arrival: j.arrivedAt, inputTokens: j.inputTokens, ...(e.readsPrompt ? {prompt, maxTokens: j.maxTokens, model: j.ask.model ?? null} : {})})), most = v => p.source === 'fallback' ? v : Math.min(v, j.maxTokens ?? Infinity); // never longer than allowed. Without a prediction everybody keeps the same length, or the limits would set the order
    if (p && Number.isFinite(p.p50)) Object.assign(j.ticket, {predictedOutput: most(p.p50), predictedLow: most(p.low), predictedHigh: most(p.high)});
    if (p?.source) j.predictedBy = p.reason ? `${p.source}:${p.reason}` : p.source;
    j.ask.predictedOutput = j.ticket.predictedOutput ?? null;
    jobs.set(j.id, j);
    if (!wait) sched.push(j.ticket, t);
  }

  // Jobs of an earlier coordinator: what fleet/store.js recover() returns, or only its `queued`. Before the first submit. They keep their
  // id, order, priority, deadline and counts, and may be more than maxQueue. A job whose last attempt was cut off by the restart waits up
  // to waitMs (one lease), because its worker may not have noticed yet; holding() ends the wait earlier.
  function restore(records, {waitMs = 0} = {}) {
    const {queued, ended = []} = Array.isArray(records) ? {queued: records} : records;
    const t = clock(), list = queued.slice().sort((a, b) => b.ageMs - a.ageMs || a.n - b.n), at = [];
    // Never in the future, and never two at the same moment, so that the order survives although some of them have to wait first.
    for (let i = list.length - 1, latest = t; i >= 0; i--) { at[i] = Math.min(latest, t - Math.max(0, list[i].ageMs)); latest = at[i] - 0.001; }
    list.forEach((r, i) => {
      const j = makeJob({...r, generation: {temperature: r.temperature, seed: r.seed, stop: null}, prompt: null}, at[i]);
      Object.assign(j, {attempts: r.starts, charged: r.charged, lastError: r.lastError, previous: r.previous});
      nextId = Math.max(nextId, j.n); planCount = Math.max(planCount, Number(j.planKey.slice(1)) || 0);
      const wait = !!j.previous && waitMs > 0;
      admit(j, t, wait);
      if (wait) later(j, waitMs);
      totals.submitted++; totals.restored++;
      emit('recovered', {id: j.id, as: 'queued'});
    });
    for (const e of ended) emit('recovered', {id: e.id, as: e.error});
    pump();
    return list.length;
  }

  // A process has said which attempts it holds. Restored jobs whose old attempt is no longer among them need not wait any longer.
  function holding(incarnation, attempts) {
    for (const [j, timer] of backoff) {
      if (!j.previous || j.previous.incarnation !== incarnation || attempts.includes(j.previous.attempt)) continue;
      clearTimeout(timer); backoff.delete(j); requeue(j); pumpSoon();
    }
  }

  function cancel(id) {
    if (dead) throw stopped();
    const j = jobs.get(id);
    if (!j) throw new HttpError(404, 'not_found', 'unknown job');
    if (j.finished) throw new HttpError(409, 'already_finished', 'job is ' + j.state);
    if (running.has(j)) abandon(j, 'cancelled');
    else {
      sched.remove(id);
      chosen = chosen.filter(c => c !== j);
      clearTimeout(backoff.get(j)); backoff.delete(j);
      finish(j, 'cancelled');
      pump();
    }
    if (dead) throw stopped();
    return view(j);
  }

  /* ---------- settings and control ---------- */

  const idle = () => !waitingCount() && !chosen.length && !running.size;
  const publicConfig = () => ({policy: cfg.policy, policyLabel: POLICIES[cfg.policy], params: {...cfg.params}, cap: cfg.cap,
    maxQueue: cfg.maxQueue, workers: cfg.workers, timeoutMs: cfg.timeoutMs, dropLate: cfg.dropLate,
    ...(elastic ? {maxQueuePerTenant: cfg.maxQueuePerTenant} : {})});
  // What the settings would become. Changes nothing, so a caller can check before wiping a run.
  function checkConfigure(patch) {
    if (held) throw new HttpError(409, 'compare_running', 'a comparison is running; try again when it has finished');
    if (elastic && patch.workers !== undefined) throw new HttpError(409, 'not_in_fleet_mode', 'a fleet is as large as the workers that are connected to it');
    for (const k of Object.keys(patch)) if (!['policy', 'params', 'cap', 'maxQueue', 'workers', 'timeoutMs', 'dropLate', ...(elastic ? ['maxQueuePerTenant'] : [])].includes(k)) throw new HttpError(400, 'invalid_setting', 'unknown setting ' + k.slice(0, 40));
    const next = mergeConfig(cfg, patch);
    if (worker.maxParallel && next.workers > worker.maxParallel) throw new HttpError(400, 'too_many_workers',
      `the model server runs ${worker.maxParallel} at once; more workers would only fill a second queue inside it, where no rule applies`);
    if (!elastic && slots.active > next.workers) throw new HttpError(409, 'busy', 'a stopped call is still finishing; try again in a moment');
    return next;
  }
  function configure(patch) {
    if (!idle()) throw new HttpError(409, 'busy', 'change settings only when idle');
    const next = checkConfigure(patch);
    if (!elastic && next.workers !== slots.size) slots.resize(next.workers);
    cfg = next; sched = newScheduler();
    emit('config', publicConfig());
    return publicConfig();
  }
  function reset() {
    if (closed && journal) throw stopped(); // what is open stays open now, so do not say that it was cancelled
    if (!put(() => journal.reset([...jobs.values()].filter(j => !j.finished && !j.sealed).map(j => j.id)))) throw stopped();
    wipe();
  }
  // keep: a clean stop with a journal. Nothing is cancelled: the jobs are open in the store and the next coordinator goes on with them.
  function wipe(keep = false) {
    for (const t of backoff.values()) clearTimeout(t);
    const open = [...jobs.values()].filter(j => !j.finished), old = [...jobs.keys()];
    for (const j of open) { j.finished = true; j.prompt = null; clearTimeout(j.timer); if (!keep) { transition(j, 'cancelled', clock()); totals.cancelled++; } }
    for (const j of running) { slots.stopping(j.slot, {quiet: true}); j.ac.abort(); }
    running = new Set(); chosen = []; backoff = new Map(); jobs = new Map(); ended = new Set(); sched = newScheduler();
    atReset = {...totals};
    startCount = planCount = 0; // ids keep counting so stale tabs cannot hit new jobs
    advise(e => e.reset()); // a repeated workload gets the same predictions
    if (!keep) emit('reset', {config: publicConfig()});
    for (const j of open) send('end', j.id, keep ? {state: 'open', error: 'coordinator_stopped'} : {state: 'cancelled', error: null});
    for (const id of old) send('forget', id);
  }
  // Give the worker to somebody else (a policy comparison). Live jobs are still admitted, and wait until release().
  function lease(owner) {
    if (elastic) throw new HttpError(409, 'not_in_fleet_mode', 'a comparison needs a fixed machine; start without --fleet, or use the simulator');
    if (held) throw new HttpError(409, 'compare_running', 'a comparison is already running');
    if (!idle()) throw new HttpError(409, 'busy', 'live jobs are running or waiting; a comparison needs the worker to itself');
    if (slots.active) throw new HttpError(409, 'worker_stopping', 'a live call was asked to stop and is still finishing; try again in a moment');
    if (worker.faultState?.().pending.length) throw new HttpError(409, 'faults_armed', 'injected faults are still waiting and would distort the comparison; reset first');
    held = {owner, since: clock()};
    emit('worker', {worker: null, state: 'held', reason: owner});
    let open = true;
    return {slots, release() { if (!open) return; open = false; held = null; emit('worker', {worker: null, state: 'released', reason: owner}); pump(); }};
  }
  function readiness() {
    const stuck = slots.list.filter(s => s.stuck).length, open = slots.list.filter(s => !s.stuck && !accepts(s)).length;
    const full = cfg.maxQueue > 0 && waitingCount() >= cfg.maxQueue;
    if (elastic) { // a busy fleet is ready, one without workers is not
      const empty = nobody();
      return {ready: !dead && !draining && !closed && !empty && !full,
        reasons: [dead && 'store_unavailable', draining && 'shutting_down', empty && 'no_worker', full && 'queue_full'].filter(Boolean)};
    }
    const usable = slots.size - stuck - open;
    return {ready: !draining && !closed && usable > 0 && !full,
      reasons: [draining && 'shutting_down', stuck && 'worker_stuck', open && 'breaker_open', !usable && 'no_worker', full && 'queue_full'].filter(Boolean)};
  }
  // Stop admitting and let what was admitted finish. Resolves true if everything did within timeoutMs.
  // With a journal, only what is running: waiting jobs stay in the store, and are done after the next start.
  async function drain(timeoutMs) {
    draining = true;
    const over = () => (journal ? !running.size : idle()) && !slots.active;
    for (const end = Date.now() + timeoutMs; !over() && !dead && Date.now() < end;) await new Promise(r => setTimeout(r, 20));
    return over() && !dead;
  }

  /* ---------- snapshots ---------- */

  function summary() {
    const all = [...jobs.values()], done = all.filter(j => j.state === 'done'), withText = done.filter(j => j.firstTextMs !== null);
    const due = all.filter(j => j.deadlineMs !== null && j.finished);
    return {jobs: all.length, done: done.length, failed: all.filter(j => j.state === 'failed').length,
      cancelled: all.filter(j => j.state === 'cancelled').length, doneWithoutVisibleText: done.length - withText.length,
      metFirstTokenGoal: all.filter(metGoal).length, goalMs,
      medianWaitMs: median(all.filter(j => j.waitMs !== null).map(j => j.waitMs)), medianFirstTextMs: median(withText.map(j => j.firstTextMs)),
      maxBypassed: all.reduce((m, j) => Math.max(m, j.ticket.passed), 0), retries: all.reduce((n, j) => n + Math.max(0, j.attempts - 1), 0),
      deadlines: due.length, deadlinesMet: due.filter(inTime).length, note: 'small sample; no percentile claims'};
  }
  const base = render => ({mock: isMock, nextId: chosen[0]?.id ?? sched.peek(clock(), placeable), config: publicConfig(), lastSeq: seq, now: clock(),
    jobs: [...jobs.values()].map(render), summary: summary()});
  const snapshot = () => ({...base(view), queued: waitingJobs().filter(j => !chosen.includes(j)).map(view), running: [...running, ...chosen].map(view)});
  function workers() {
    const t = clock();
    return slots.list.map(s => ({id: s.id, state: s.state === 'idle' && !accepts(s) ? 'open' : s.state, jobId: held ? null : s.jobId, // a comparison has its own job ids
     
      busyMs: s.busyTotal + (s.state === 'idle' ? 0 : t - s.busySince), sinceMs: t - s.since, completed: s.completed, failed: s.failed,
      stuck: s.stuck, breaker: breaker(s)?.state(t) ?? 'off'}));
  }
  const state = () => ({mode: isMock ? 'mock' : worker.kind ?? 'ollama', modelId: worker.modelId ?? (isMock ? 'mock-worker' : null), ...base(inspectJob),
    queued: waitingJobs().map(inspectJob), running: [...running].map(inspectJob), workers: workers(), held: held && {...held}, draining,
    totals: Object.fromEntries(['submitted', 'done', 'failed', 'cancelled'].map(k => [k, totals[k] - atReset[k]]))}); // since the last reset; summary covers only the jobs still listed

  return {submit, cancel, restore, fail: die, configure, checkConfigure, reset, snapshot, state, summary, emit, idle, lease, readiness, drain, slots,
    totals: () => ({...totals}), explain, estimatorStatus: () => advise(e => e.status?.() ?? null),
    get: id => { const j = jobs.get(id); return j ? view(j) : null; },
    inspect: id => { const j = jobs.get(id); return j ? inspectJob(j) : null; },
    config: publicConfig, clock, eventsSince: n => events.filter(e => e.seq > n),
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    get counts() { return {queued: waitingCount(), running: running.size + chosen.length, events: events.length, jobs: jobs.size, listeners: listeners.size}; },
    get failed() { return dead; },
    close() { // with a journal this stores nothing
      if (journal) closed = true; // first, so that nothing that happens while the calls stop is taken for an answer
      if (dead) for (const j of running) j.ac.abort(); else wipe(!!journal);
      closed = true; clearTimeout(wake); unwatch(); listeners.clear();
      for (const stop of off) stop?.();
    }}; // stop everything, release timers and listeners
}

module.exports = {createQueue, validateConfig, mergeConfig, HttpError, POLICIES, POLICY_DEFS: DEFS, liveReason, LIMITS};
