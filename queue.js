'use strict';
// Local job queue + dispatcher. Scheduling uses engine.take only; it sees input size and
// bypass counters, never the worker's planned output. All times are monotonic ms.
const E = require('./engine');

const POLICIES = {fifo: 'Arrival order', short: 'Shortest prompt', simple: 'Capped shortest prompt'};
const LIMITS = {maxInputTokens: 1e6, maxQueue: 1000, maxWorkers: 8, maxCap: 1000, maxTimeoutMs: 600000};

class HttpError extends Error {
  constructor(status, code, message) { super(message || code); this.status = status; this.code = code; }
}

function int(v, name, lo, hi) {
  if (!Number.isInteger(v) || v < lo || v > hi) throw new HttpError(400, 'invalid_' + name, `${name} must be an integer ${lo}..${hi}`);
  return v;
}

function validateConfig(c) {
  const out = {policy: 'fifo', cap: 3, maxQueue: 64, workers: 1, timeoutMs: 30000, maxEvents: 500, maxDone: 200, ...c};
  if (!Object.hasOwn(POLICIES, out.policy)) throw new HttpError(400, 'invalid_policy', 'policy must be fifo, short or simple');
  int(out.cap, 'cap', 0, LIMITS.maxCap);
  int(out.maxQueue, 'maxQueue', 0, LIMITS.maxQueue);
  int(out.workers, 'workers', 1, LIMITS.maxWorkers);
  int(out.timeoutMs, 'timeoutMs', 1, LIMITS.maxTimeoutMs);
  int(out.maxEvents, 'maxEvents', 1, 100000);
  int(out.maxDone, 'maxDone', 1, 100000);
  return out;
}

const median = a => a.length ? a.slice().sort((x, y) => x - y)[Math.floor((a.length - 1) / 2)] : null;

// worker: {run(job, ctx) -> Promise}. job = {id, inputTokens}; ctx = {signal, text(chunk)}.
function createQueue(opts = {}) {
  const {worker, now = () => performance.now(), ...rest} = opts;
  if (!worker || typeof worker.run !== 'function') throw new Error('worker.run required');
  let cfg = validateConfig(rest);
  const isMock = worker.mock !== false; // only an explicit mock:false worker is treated as non-mock
  const origin = now();
  const clock = () => Math.round((now() - origin) * 1000) / 1000;
  let jobs = new Map(), waiting = [], running = new Set(), events = [], seq = 0, nextId = 0, epoch = 0, startCount = 0;
  const listeners = new Set();

  function emit(type, data = {}) {
    const ev = {seq: ++seq, type, t: clock(), ...data};
    events.push(ev);
    if (events.length > cfg.maxEvents) events.splice(0, events.length - cfg.maxEvents);
    for (const fn of [...listeners]) { try { fn(ev); } catch { listeners.delete(fn); } }
    return ev;
  }
  const view = j => ({id: j.id, state: j.state, mock: isMock, inputTokens: j.inputTokens, sizeSource: j.sizeSource,
    bypassed: j.bypassed, startOrder: j.startOrder ?? null, arrivedAt: j.arrivedAt, dispatchedAt: j.dispatchedAt, waitMs: j.waitMs,
    firstTextMs: j.firstTextMs, firstPacketMs: j.firstPacketMs, totalMs: j.totalMs, visibleChunks: j.visibleChunks, error: j.error,
    metFirstTokenGoal: j.state === 'done' && j.firstTextMs !== null && j.firstTextMs <= E.defaults.target});

  function prune() {
    const fin = [...jobs.values()].filter(j => j.finished);
    for (const j of fin.slice(0, Math.max(0, fin.length - cfg.maxDone))) jobs.delete(j.id);
  }

  function finish(j, state, error) {
    if (j.finished) return;
    j.finished = true; j.state = state; j.error = error ?? null;
    j.totalMs = clock() - j.arrivedAt;
    clearTimeout(j.timer);
    if (running.delete(j)) { /* slot released here, never later */ }
    prune();
    const base = {id: j.id, totalMs: j.totalMs, bypassed: j.bypassed};
    if (state === 'done') emit('completion', {...base, firstTextMs: j.firstTextMs, visibleChunks: j.visibleChunks});
    else if (state === 'cancelled') emit('cancellation', {...base, wasRunning: j.dispatchedAt !== null});
    else emit('job_error', {...base, error}); // not 'error': EventSource reserves that name
    pump();
  }

  function start(j) {
    j.state = 'running'; j.dispatchedAt = clock(); j.waitMs = j.dispatchedAt - j.arrivedAt;
    running.add(j); j.startOrder = ++startCount;
    j.ac = new AbortController();
    emit('dispatch', {id: j.id, waitMs: j.waitMs, bypassed: j.bypassed});
    j.timer = setTimeout(() => { j.ac.abort(); finish(j, 'failed', 'timeout'); }, cfg.timeoutMs);
    j.timer.unref?.(); // a pending timeout must not keep an otherwise idle process alive
    const ctx = {signal: j.ac.signal,
      upstream() { if (!j.finished && j.firstPacketMs === null) j.firstPacketMs = clock() - j.arrivedAt; }, // first upstream packet, not visible text
      text(chunk) {
      if (j.finished || typeof chunk !== 'string' || !chunk.trim()) return; // blank text is not visible
      j.visibleChunks++;
      if (j.firstTextMs === null) {
        j.firstTextMs = clock() - j.arrivedAt;
        emit('first_text', {id: j.id, firstTextMs: j.firstTextMs});
      }
    }};
    let p;
    try { p = Promise.resolve(worker.run({id: j.id, inputTokens: j.inputTokens}, ctx)); }
    catch (e) { p = Promise.reject(e); }
    p.then(() => finish(j, 'done'),
      e => finish(j, 'failed', (e && typeof e.code === 'string' && /^[\w.-]{1,40}$/.test(e.code)) ? e.code : 'worker_error'));
  }

  function pump() {
    while (running.size < cfg.workers && waiting.length) {
      const entry = E.take(waiting, cfg.policy, {...E.defaults, cap: cfg.cap}); // scheduler inputs only: {id,x,passed,pred}
      for (const w of waiting) jobs.get(w.id).bypassed = w.passed;
      const j = jobs.get(entry.id);
      j.bypassed = entry.passed;
      start(j);
    }
  }

  function submit({inputTokens, sizeSource}) {
    int(inputTokens, 'inputTokens', 1, LIMITS.maxInputTokens);
    if (waiting.length >= cfg.maxQueue && running.size >= cfg.workers)
      throw new HttpError(429, 'queue_full', 'waiting queue is full');
    const id = 'job-' + String(++nextId).padStart(6, '0');
    const j = {id, state: 'queued', inputTokens, sizeSource, bypassed: 0, arrivedAt: clock(), dispatchedAt: null,
      waitMs: null, firstTextMs: null, firstPacketMs: null, totalMs: null, visibleChunks: 0, error: null, finished: false};
    jobs.set(id, j);
    waiting.push({id, x: inputTokens, passed: 0, pred: 0, arrival: j.arrivedAt});
    emit('arrival', {id, inputTokens, sizeSource, queued: waiting.length});
    pump();
    return view(j);
  }

  function cancel(id) {
    const j = jobs.get(id);
    if (!j) throw new HttpError(404, 'not_found', 'unknown job');
    if (j.finished) throw new HttpError(409, 'already_finished', 'job is ' + j.state);
    if (j.state === 'queued') { const i = waiting.findIndex(w => w.id === id); if (i >= 0) waiting.splice(i, 1); }
    else j.ac.abort();
    finish(j, 'cancelled');
    return view(j);
  }

  const idle = () => !waiting.length && !running.size;

  function configure(patch) {
    if (!idle()) throw new HttpError(409, 'busy', 'change settings only when idle');
    const allowed = ['policy', 'cap', 'maxQueue', 'workers', 'timeoutMs'];
    for (const k of Object.keys(patch)) if (!allowed.includes(k)) throw new HttpError(400, 'invalid_setting', 'unknown setting ' + k);
    cfg = validateConfig({...cfg, ...patch});
    emit('config', publicConfig());
    return publicConfig();
  }
  const publicConfig = () => ({policy: cfg.policy, policyLabel: POLICIES[cfg.policy], cap: cfg.cap,
    maxQueue: cfg.maxQueue, workers: cfg.workers, timeoutMs: cfg.timeoutMs});

  function reset() {
    epoch++;
    for (const j of running) { j.finished = true; j.state = 'cancelled'; clearTimeout(j.timer); j.ac.abort(); }
    running.clear(); waiting = []; startCount = 0; jobs = new Map(); // ids keep counting so stale tabs cannot hit new jobs
    emit('reset', {config: publicConfig()});
  }

  function summary() {
    const all = [...jobs.values()], done = all.filter(j => j.state === 'done');
    const withText = done.filter(j => j.firstTextMs !== null);
    return {jobs: all.length, done: done.length, failed: all.filter(j => j.state === 'failed').length,
      cancelled: all.filter(j => j.state === 'cancelled').length,
      doneWithoutVisibleText: done.length - withText.length,
      metFirstTokenGoal: all.filter(j => view(j).metFirstTokenGoal).length, goalMs: E.defaults.target,
      medianWaitMs: median(all.filter(j => j.waitMs !== null).map(j => j.waitMs)),
      medianFirstTextMs: median(withText.map(j => j.firstTextMs)),
      maxBypassed: all.reduce((m, j) => Math.max(m, j.bypassed), 0),
      note: 'small sample; no percentile claims'};
  }

  // Which waiting job the policy would start next (dry run on copies; no state changes).
  function nextUp() {
    if (!waiting.length) return null;
    const copy = waiting.map(w => ({...w}));
    return E.take(copy, cfg.policy, {...E.defaults, cap: cfg.cap}).id;
  }

  function snapshot() {
    return {mock: isMock, nextId: nextUp(), config: publicConfig(), lastSeq: seq, now: clock(),
      queued: waiting.map(w => view(jobs.get(w.id))), running: [...running].map(view),
      jobs: [...jobs.values()].map(view), summary: summary()};
  }

  return {submit, cancel, configure, reset, snapshot, summary, emit, idle,
    get: id => { const j = jobs.get(id); return j ? view(j) : null; },
    config: publicConfig, eventsSince: n => events.filter(e => e.seq > n),
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    get counts() { return {queued: waiting.length, running: running.size, events: events.length, jobs: jobs.size, listeners: listeners.size}; },
    // Stop everything and release timers/listeners.
    close() { reset(); listeners.clear(); }};
}

module.exports = {createQueue, validateConfig, HttpError, POLICIES, LIMITS};
