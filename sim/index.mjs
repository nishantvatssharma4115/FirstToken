// Discrete-event simulator for LLM request scheduling. Plain ES module: runs in Node and in the browser.
//
// Every number it produces is SIMULATED from the speeds given in `server`. Nothing here measures real hardware.
// Units: milliseconds, tokens, tokens per second.
//
// Two server models share one event loop, one scheduler contract and one result format:
//   slot   one request per worker until it finishes. With fifo, short or simple it reproduces engine.replay exactly.
//   batch  iteration-level continuous batching (the idea behind Orca and vLLM). One iteration costs
//          stepBaseMs + stepPerSeqMs * active sequences + new prompt tokens / prefillRate, and yields one token for every
//          active sequence. Requests join and leave only between iterations.
//
// Things the scheduler can never see here: the true output length, the cancellation time and future arrivals.
import {createScheduler as projectScheduler, POLICIES} from '../scheduler/index.mjs';
import {spread, pct, jain} from './stats.mjs';
import {rng, exponential} from './random.mjs';

export const LONG_INPUT = 4096; // same boundary as engine.summary

export const SERVER_DEFAULTS = Object.freeze({
  slot: Object.freeze({model: 'slot', workers: 4, inputRate: 12000, outputRate: 100, target: 1000, defaultOutput: 13, maxRetries: 2}),
  // One token per 10 ms for a lone sequence, which is the slot model's 100 tokens/s. A full batch of 16 needs 25 ms per
  // iteration: each sequence is slower, the worker as a whole is 6.4 times faster. Assumed values, not a measured device.
  batch: Object.freeze({model: 'batch', workers: 1, maxBatch: 16, kvTokens: 48000, prefillRate: 12000, stepBaseMs: 9, stepPerSeqMs: 1,
    target: 1000, defaultOutput: 13, maxRetries: 2, watermark: 0.01, prefillBudget: Infinity}),
});

const number = (name, v, min, max = Infinity) => {
  if (typeof v !== 'number' || Number.isNaN(v) || v < min || v > max) throw new RangeError(`${name} must be a number from ${min} to ${max}`);
  return v;
};
const integer = (name, v, min, max) => { if (!Number.isInteger(v)) throw new RangeError(`${name} must be a whole number`); return number(name, v, min, max); };
const defined = o => Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => v !== undefined && v !== null));

export function normalizeServer(server = {}) {
  const model = server?.model ?? 'slot';
  if (!Object.hasOwn(SERVER_DEFAULTS, model)) throw new RangeError(`Unknown server model: ${model}. Known: slot, batch`);
  const s = {...SERVER_DEFAULTS[model], ...defined(server)};
  integer('server.workers', s.workers, 1, 1024);
  integer('server.maxRetries', s.maxRetries, 0, 1000);
  for (const k of ['target', 'defaultOutput', ...(model === 'slot' ? ['inputRate', 'outputRate'] : ['prefillRate', 'prefillBudget'])]) number('server.' + k, s[k], 1e-9);
  if (model === 'batch') {
    integer('server.maxBatch', s.maxBatch, 1, 4096);
    integer('server.kvTokens', s.kvTokens, 2, 1e12);
    number('server.stepBaseMs', s.stepBaseMs, 0); number('server.stepPerSeqMs', s.stepPerSeqMs, 0); number('server.watermark', s.watermark, 0, 0.9);
    if (s.stepBaseMs + s.stepPerSeqMs <= 0) throw new RangeError('One iteration must take some time');
  }
  return s;
}

// What the scheduler is told about speed, so that input / inputRate + output / outputRate is the time a request takes from the
// WORKER. Under batching a prompt stalls the whole worker, but a full step of stepFull ms yields maxBatch tokens, so one token
// costs stepFull / maxBatch. (One request alone sees a token every stepFull ms. Using that instead makes answers look maxBatch
// times too expensive and misleads every policy that uses predictions.) Assumes a full batch, which is when order matters.
export function schedulerContext(server) {
  const s = normalizeServer(server);
  return s.model === 'slot'
    ? {inputRate: s.inputRate, outputRate: s.outputRate, workers: s.workers, defaultOutput: s.defaultOutput}
    : {inputRate: s.prefillRate, outputRate: 1000 * s.maxBatch / (s.stepBaseMs + s.stepPerSeqMs * s.maxBatch), workers: s.workers, defaultOutput: s.defaultOutput};
}

// Time the request would take alone on an idle worker: the denominator of slowdown.
export function aloneMs(input, output, s) {
  return s.model === 'batch' ? 1000 * input / s.prefillRate + output * (s.stepBaseMs + s.stepPerSeqMs) : 1000 * (input / s.inputRate + output / s.outputRate);
}

// faults: [{worker, at, until}], or {mtbfMs, mttrMs, horizonMs} for a seeded random failure process on every worker.
export function faultPlan(faults, {workers, seed = 0} = {}) {
  if (!faults) return [];
  if (Array.isArray(faults)) return faults.map(f => {
    const until = f.until ?? Infinity;
    integer('fault.worker', f.worker, 0, workers - 1); number('fault.at', f.at, 0); number('fault.until', until, f.at);
    return {worker: f.worker, at: f.at, until};
  });
  const {mtbfMs, mttrMs, horizonMs} = faults, out = [];
  for (const [k, v] of Object.entries({mtbfMs, mttrMs, horizonMs})) number('faults.' + k, v, 1);
  for (let worker = 0; worker < workers; worker++) {
    const random = rng(seed, 'fault' + worker);
    for (let t = exponential(random, mtbfMs); t < horizonMs;) {
      const until = t + exponential(random, mttrMs);
      out.push({worker, at: t, until});
      t = until + exponential(random, mtbfMs);
    }
  }
  return out;
}

const NEW = 0, QUEUED = 1, RUNNING = 2, FINAL = 3;

function checkRequest(r, i) {
  if (!Number.isFinite(r.arrival) || r.arrival < 0) throw new RangeError(`Request ${i}: arrival must be 0 or more`);
  if (!Number.isInteger(r.input) || r.input < 1 || !Number.isInteger(r.output) || r.output < 1) throw new RangeError(`Request ${i}: input and output must be whole numbers above 0`);
}

/**
 * Run one workload through one policy.
 *
 * admission.maxQueue   a new arrival that cannot start at once is rejected while this many already wait
 * admission.maxWaitMs  a request still waiting for its first token this long after arrival is dropped ('timeout')
 * admission.shedLate   when a worker would start a request whose first token can no longer arrive by its deadline (or by
 *                      arrival + target when it has none), drop it ('timeout') and serve someone who can still make it
 * record: false        skip timeline and decisions (research sweeps)
 * trace: true          also return `steps`, one row per stretch of identical iterations (batch model only)
 */
export function simulate({requests, policy = {id: 'fifo'}, server = {}, admission = {}, faults = [], seed = 0,
  record = true, trace = false, createScheduler = projectScheduler} = {}) {
  if (!Array.isArray(requests)) throw new TypeError('requests must be an array');
  const srv = normalizeServer(server), adm = defined(admission);
  const maxQueue = number('admission.maxQueue', adm.maxQueue ?? Infinity, 0), maxWait = number('admission.maxWaitMs', adm.maxWaitMs ?? Infinity, 0);
  const shedLate = Boolean(adm.shedLate), sched = createScheduler(policy.id, policy.params ?? {}, schedulerContext(srv));
  const preemptive = Boolean(POLICIES[policy.id]?.requires?.preemption);
  const timeline = [], decisions = [], steps = [], byId = new Map();
  const tally = {busyMs: 0, activeMs: 0, iterations: 0, kvPeak: 0, evictions: 0, preemptions: 0, recomputedTokens: 0, lost: 0};

  const jobs = requests.map((r, i) => {
    checkRequest(r, i);
    const id = r.id ?? i;
    if (byId.has(id)) throw new RangeError(`Duplicate request id: ${id}`);
    const j = {r, id, i, state: NEW, end: null, reason: null, ticket: null, worker: null, lane: 0, start: null, first: null, finish: null,
      generated: 0, base: 0, passed: 0, preemptions: 0, losses: 0, segStart: 0, firstAt: 0, segEnd: 0};
    byId.set(id, j);
    return j;
  });
  const order = jobs.slice().sort((a, b) => a.r.arrival - b.r.arrival || a.i - b.i);
  const cancels = jobs.filter(j => Number.isFinite(j.r.cancelAt)).map(j => ({t: Math.max(j.r.arrival, j.r.cancelAt), j})).sort((a, b) => a.t - b.t || a.j.i - b.j.i);
  const outages = faultPlan(faults, {workers: srv.workers, seed}).flatMap(f => [{t: f.at, down: true, worker: f.worker}, {t: f.until, down: false, worker: f.worker}])
    .filter(e => e.t < Infinity).sort((a, b) => a.t - b.t || a.down - b.down);
  const downCount = Array(srv.workers).fill(0), downSince = Array(srv.workers).fill(0);
  let left = jobs.length, queueChanged = false;

  const log = (t, action, j, worker = null, depth = sched.size, reason) => {
    if (record) decisions.push(reason ? {t, action, id: j.id, worker, depth, passed: j.passed, reason} : {t, action, id: j.id, worker, depth, passed: j.passed});
  };
  const draw = (j, end, outcome) => { if (record) timeline.push({kind: 'run', id: j.id, worker: j.worker, lane: j.lane, start: j.segStart, first: j.firstAt <= end ? j.firstAt : null, end, outcome}); };

  // A paused or evicted request keeps its answer so far but loses its KV cache, so what waits in the queue is honest about
  // the work left: the prompt AND the tokens already written must be read again, and only the rest must be generated.
  function enqueue(j, t) {
    const {r} = j, g = j.generated, rest = v => (typeof v === 'number' ? Math.max(1, v - g) : undefined);
    j.ticket = {id: j.id, arrival: r.arrival, inputTokens: r.input + g, predictedOutput: rest(r.predicted), predictedLow: rest(r.low), predictedHigh: rest(r.high),
      deadline: r.deadline ?? undefined, priority: r.priority ?? undefined, tenant: r.tenant ?? undefined, weight: r.weight ?? undefined, passed: j.passed};
    j.state = QUEUED; queueChanged = true;
    sched.push(j.ticket, t);
  }
  function close(j, state, t, reason = null) { j.state = FINAL; j.end = state; j.finish = t; j.reason = reason; left--; }
  function withdraw(j) { const ticket = sched.remove(j.id); j.passed = ticket?.passed ?? j.passed; queueChanged = true; }
  function complete(j, t) {
    close(j, 'done', t); draw(j, t, 'done');
    sched.onComplete(j.ticket, t, {outputTokens: j.r.output});
  }
  // The worker died: whatever it had produced is gone, including a first token the client may have seen.
  function lose(j, t) {
    if (j.state === FINAL) return;
    draw(j, t, 'lost'); j.losses++; tally.lost++;
    j.generated = 0; j.first = null; j.start = null;
    if (j.losses > srv.maxRetries) { close(j, 'failed', t, 'retry-limit'); log(t, 'fail', j, j.worker, sched.size, 'retry-limit'); }
    else if (t - j.r.arrival >= maxWait) { close(j, 'timeout', t, 'max-wait'); log(t, 'timeout', j, j.worker, sched.size, 'max-wait'); }
    else { log(t, 'retry', j, j.worker); enqueue(j, t); }
  }
  // Earliest possible first token if the request started now. Uses the known prompt length, never the output length.
  const tooLate = (j, readMs, t) => shedLate && j.first === null && t + readMs > (j.r.deadline ?? j.r.arrival + srv.target);
  function shed(j, t) { close(j, 'timeout', t, 'too-late'); log(t, 'shed', j, null, sched.size, 'too-late'); }
  function take(t) {
    const ticket = sched.pop(t), j = byId.get(ticket.id);
    j.passed = ticket.passed;
    return j;
  }
  function begin(j, worker, t, depth) {
    log(t, j.start === null ? 'start' : 'resume', j, worker, depth);
    j.state = RUNNING; j.worker = worker; j.segStart = t; j.start ??= t; j.base = j.generated;
  }
  // Predicted output tokens still to come. Never below one: a request that outlives its prediction counts as almost done.
  const running = (j, produced) => ({ticket: j.ticket, remainingPredicted: Math.max(1, (j.ticket.predictedOutput ?? srv.defaultOutput) - produced)});
  const host = {srv, sched, preemptive, tally, steps: trace ? steps : null, byId, downCount, enqueue, close, complete, lose, tooLate, shed, take, begin, running, log, draw};
  const machine = srv.model === 'slot' ? slotMachine(host) : batchMachine(host);

  let a = 0, c = 0, o = 0, f = 0, fresh = [];
  while (left > 0) {
    let t = machine.next();
    if (a < order.length) t = Math.min(t, order[a].r.arrival);
    if (c < cancels.length) t = Math.min(t, cancels[c].t);
    if (f < outages.length) t = Math.min(t, outages[f].t);
    if (maxWait < Infinity) {
      while (o < a && order[o].state === FINAL) o++;
      if (o < a) t = Math.min(t, order[o].r.arrival + maxWait);
    }
    if (t === Infinity) break; // requests remain but no worker will ever come back

    machine.finish(t);
    for (; f < outages.length && outages[f].t <= t; f++) {
      const {down, worker} = outages[f];
      if (down) {
        if (downCount[worker]++ > 0) continue;
        downSince[worker] = t;
        if (record) decisions.push({t, action: 'down', id: null, worker, depth: sched.size, passed: 0});
        machine.crash(worker, t);
      } else if (--downCount[worker] === 0) {
        if (record) { timeline.push({kind: 'down', worker, start: downSince[worker], end: t}); decisions.push({t, action: 'up', id: null, worker, depth: sched.size, passed: 0}); }
        machine.recover(worker, t);
      }
    }
    for (; a < order.length && order[a].r.arrival <= t; a++) {
      const j = order[a];
      if (j.state === FINAL) continue;
      if (machine.impossible(j)) { close(j, 'rejected', t, 'too-large'); log(t, 'reject', j, null, sched.size, 'too-large'); continue; }
      enqueue(j, t);
      if (maxQueue < Infinity) fresh.push(j);
    }
    for (; c < cancels.length && cancels[c].t <= t; c++) {
      const {j} = cancels[c];
      if (j.state === QUEUED) { withdraw(j); close(j, 'cancelled', t); log(t, 'cancel', j); }
      else if (j.state === RUNNING) { machine.abort(j, t); draw(j, t, 'cancelled'); close(j, 'cancelled', t); log(t, 'cancel', j, j.worker); }
    }
    if (queueChanged) { queueChanged = false; machine.interrupt(t); }
    machine.dispatch(t);
    if (queueChanged) { queueChanged = false; machine.interrupt(t); } // an eviction on one worker may be work for another
    if (maxWait < Infinity) for (; o < a && order[o].r.arrival + maxWait <= t; o++) {
      const j = order[o];
      if (j.state === QUEUED && j.first === null) { withdraw(j); close(j, 'timeout', t, 'max-wait'); log(t, 'timeout', j, null, sched.size, 'max-wait'); }
    }
    while (fresh.length) {
      const j = fresh.pop();
      if (sched.size > maxQueue && j.state === QUEUED) { withdraw(j); close(j, 'rejected', t, 'queue-full'); log(t, 'reject', j, null, sched.size, 'queue-full'); }
    }
  }
  const endOfTime = jobs.reduce((m, j) => Math.max(m, j.finish ?? 0), 0);
  for (const j of jobs) if (j.state !== FINAL) { if (j.state === QUEUED) withdraw(j); close(j, 'failed', Math.max(endOfTime, j.r.arrival), 'no-worker'); }
  if (record) {
    downCount.forEach((n, worker) => { if (n > 0) timeline.push({kind: 'down', worker, start: downSince[worker], end: Math.max(endOfTime, downSince[worker])}); });
    timeline.sort((x, y) => x.start - y.start || x.worker - y.worker || (x.lane ?? -1) - (y.lane ?? -1));
  }

  const results = jobs.map(j => {
    const {r} = j, served = j.first !== null, done = j.end === 'done';
    return {id: j.id, state: j.end, worker: j.worker, input: r.input, output: done ? r.output : j.generated, arrival: r.arrival, start: j.start, first: j.first, finish: j.finish,
      wait: (j.start ?? j.finish) - r.arrival, ttft: served ? j.first - r.arrival : null, tpot: done && r.output > 1 ? (j.finish - j.first) / (r.output - 1) : null,
      total: j.finish - r.arrival, passed: j.passed, tenant: r.tenant ?? 'default', priority: r.priority ?? 1, deadline: r.deadline ?? null,
      metDeadline: Number.isFinite(r.deadline) ? served && j.first <= r.deadline : null, preemptions: j.preemptions, retries: Math.min(j.losses, srv.maxRetries), reason: j.reason};
  });
  const out = {results, metrics: summarize(results, {target: srv.target, server: srv, tally}), timeline, decisions};
  if (trace) out.steps = steps;
  return out;
}

/* ---------- one request per worker ---------- */

function slotMachine({srv, sched, preemptive, tally, byId, downCount, enqueue, complete, lose, tooLate, shed, take, begin, running, log, draw}) {
  const busy = Array(srv.workers).fill(null), freeAt = Array(srv.workers).fill(0), tokenMs = 1000 / srv.outputRate;
  const vacate = (j, t) => { busy[j.worker] = null; freeAt[j.worker] = t; tally.busyMs += t - j.segStart; };
  const written = (j, t) => (t < j.firstAt ? 0 : Math.min(j.r.output - j.generated - 1, 1 + Math.floor((t - j.firstAt) / tokenMs + 1e-9)));
  const bank = (j, t) => { const g = written(j, t); if (g > 0) j.first ??= j.firstAt; j.generated += g; };
  let changed = false;

  function pause(j, t) {
    vacate(j, t); bank(j, t); draw(j, t, 'preempted');
    j.preemptions++; tally.preemptions++; tally.recomputedTokens += j.r.input + j.generated;
    log(t, 'preempt', j, j.worker); enqueue(j, t);
  }
  return {
    impossible: () => false,
    next() { let t = Infinity; for (const j of busy) if (j && j.segEnd < t) t = j.segEnd; return t; },
    finish(t) { for (const j of busy) if (j && j.segEnd <= t) { vacate(j, t); j.first ??= j.firstAt; j.generated = j.r.output; complete(j, t); } },
    crash(w, t) { const j = busy[w]; if (j) { vacate(j, t); lose(j, t); } },
    recover(w, t) { freeAt[w] = t; },
    abort(j, t) { vacate(j, t); bank(j, t); },
    interrupt() { changed = true; },
    dispatch(t) {
      while (sched.size) {
        let w = -1; // the worker idle for longest, lowest number on ties: the choice engine.replay makes
        for (let i = 0; i < busy.length; i++) if (!busy[i] && !downCount[i] && (w < 0 || freeAt[i] < freeAt[w])) w = i;
        if (w < 0) {
          if (!preemptive || !changed) break;
          const candidates = busy.filter(j => j && j.segStart < t);
          const id = candidates.length ? sched.shouldPreempt(candidates.map(j => running(j, written(j, t))), t) : null;
          if (id === null) break;
          pause(byId.get(id), t);
          continue;
        }
        const depth = sched.size, j = take(t), read = 1000 * ((j.r.input + j.generated) / srv.inputRate + 1 / srv.outputRate);
        if (tooLate(j, read, t)) { shed(j, t); continue; }
        begin(j, w, t, depth);
        busy[w] = j;
        j.firstAt = t + read; // same operand order as engine.replay, so results match to the last bit
        j.segEnd = j.firstAt + 1000 * (j.r.output - j.generated - 1) / srv.outputRate;
      }
      changed = false;
    },
  };
}

/* ---------- continuous batching ---------- */

function batchMachine({srv, sched, preemptive, tally, steps, byId, downCount, enqueue, close, complete, lose, tooLate, shed, take, begin, running, log, draw}) {
  // end === Infinity: the worker is between iterations (idle, or about to plan the next one).
  const pool = Array.from({length: srv.workers}, (_, id) => ({id, active: [], kv: 0, start: 0, end: Infinity, iters: 0, stepMs: 0, prefill: 0, joined: 0, lanes: []}));
  const kvOf = j => j.r.input + j.generated, softLimit = srv.kvTokens * (1 - srv.watermark);
  // The next iteration adds one token to every sequence, so room for that growth is part of the check. The watermark keeps
  // a little space free for running sequences and does not apply to an empty worker, otherwise a huge prompt could never run.
  const fits = (w, need) => w.active.length < srv.maxBatch && w.kv + need + w.active.length + 1 <= (w.active.length ? softLimit : srv.kvTokens) &&
    (w.joined === 0 || w.prefill + need <= srv.prefillBudget);

  function leave(w, j) { w.kv -= kvOf(j); w.lanes[j.lane] = false; w.active.splice(w.active.indexOf(j), 1); }
  function evict(w, j, t, why) {
    leave(w, j); draw(j, t, why === 'evict' ? 'evicted' : 'preempted');
    j.preemptions++; tally[why === 'evict' ? 'evictions' : 'preemptions']++; tally.recomputedTokens += kvOf(j);
    log(t, why, j, w.id); enqueue(j, t);
  }
  function settle(w) { // the planned stretch of iterations is over: hand out tokens, release finished sequences
    const t = w.end, k = w.iters, n = w.active.length;
    if (steps) steps.push({worker: w.id, start: w.start, end: t, iterations: k, active: n, prefill: w.prefill, kvStart: w.kv, kvEnd: w.kv + k * n});
    tally.busyMs += t - w.start; tally.activeMs += (t - w.start) * n; tally.iterations += k;
    w.kv += k * n; tally.kvPeak = Math.max(tally.kvPeak, w.kv); w.end = Infinity;
    for (const j of w.active.slice()) {
      j.generated += k;
      if (j.end === 'cancelled') { leave(w, j); continue; } // the client left during this iteration
      j.first ??= t;
      if (j.generated === j.r.output) { leave(w, j); complete(j, t); }
    }
  }
  function makeRoom(w, t) { // vLLM-style recompute eviction: the sequence admitted last gives up its cache
    while (w.active.length && w.kv + w.active.length > srv.kvTokens) {
      const j = w.active[w.active.length - 1];
      if (w.active.length > 1) { evict(w, j, t, 'evict'); continue; }
      leave(w, j); draw(j, t, 'failed'); close(j, 'failed', t, 'kv-overflow'); log(t, 'fail', j, w.id, sched.size, 'kv-overflow');
    }
  }
  function plan(w, t) {
    const n = w.active.length, step = srv.stepBaseMs + srv.stepPerSeqMs * n;
    w.start = t;
    if (w.prefill > 0) { w.iters = 1; w.stepMs = step + 1000 * w.prefill / srv.prefillRate; }
    else { // nothing can change before the first completion or a full cache, so run those iterations as one stretch
      let k = Math.floor((srv.kvTokens - w.kv) / n);
      for (const j of w.active) k = Math.min(k, j.r.output - j.generated);
      w.iters = k; w.stepMs = step;
    }
    w.end = t + w.iters * w.stepMs;
    for (let i = n - w.joined; i < n; i++) w.active[i].firstAt = w.end;
  }
  function shorten(w, t) { // stop at the first iteration boundary at or after t
    if (w.end === Infinity || w.iters <= 1 || w.end <= t) return;
    let k = Math.max(1, Math.ceil((t - w.start) / w.stepMs));
    while (w.start + k * w.stepMs < t) k++;
    if (k < w.iters) { w.iters = k; w.end = w.start + k * w.stepMs; }
  }
  return {
    impossible: j => j.r.input + 1 > srv.kvTokens,
    next() { let t = Infinity; for (const w of pool) if (w.end < t) t = w.end; return t; },
    finish(t) { for (const w of pool) if (w.end <= t) settle(w); },
    crash(id, t) {
      const w = pool[id], victims = w.active;
      if (w.end !== Infinity) { tally.busyMs += t - w.start; tally.activeMs += (t - w.start) * victims.length; }
      w.active = []; w.kv = 0; w.end = Infinity; w.lanes = [];
      for (const j of victims) lose(j, t);
    },
    recover() {},
    abort(j, t) { shorten(pool[j.worker], t); }, // an iteration cannot be interrupted: the place is free at the next boundary
    interrupt(t) { if (sched.size) for (const w of pool) if (preemptive || w.active.length < srv.maxBatch) shorten(w, t); },
    dispatch(t) {
      const open = pool.filter(w => w.end === Infinity && !downCount[w.id]);
      if (!open.length) return;
      for (const w of open) { w.prefill = 0; w.joined = 0; makeRoom(w, t); }
      while (sched.size) {
        const id = sched.peek(t), head = byId.get(id), need = kvOf(head);
        let w = null; // emptiest worker that can take it. The queue is never skipped: if the head does not fit, nobody joins
        for (const v of open) if (fits(v, need) && (!w || v.active.length < w.active.length || (v.active.length === w.active.length && v.kv < w.kv))) w = v;
        if (!w) {
          if (!preemptive) break;
          const candidates = open.flatMap(v => v.active.slice(0, v.active.length - v.joined));
          const victim = candidates.length ? sched.shouldPreempt(candidates.map(j => running(j, j.generated - j.base)), t) : null;
          if (victim === null) break;
          const j = byId.get(victim);
          evict(pool[j.worker], j, t, 'preempt');
          continue;
        }
        const depth = sched.size, j = take(t);
        if (j !== head) throw new Error(`Policy broke its contract: peek said ${id}, pop returned ${j.id}`);
        if (tooLate(j, 1000 * need / srv.prefillRate + srv.stepBaseMs + srv.stepPerSeqMs * (w.active.length + 1), t)) { shed(j, t); continue; }
        begin(j, w.id, t, depth);
        let lane = 0; while (w.lanes[lane]) lane++;
        w.lanes[lane] = true; j.lane = lane;
        w.active.push(j); w.kv += need; w.prefill += need; w.joined++;
      }
      for (const w of open) if (w.active.length) plan(w, t);
    },
  };
}

/* ---------- metrics ---------- */

/**
 * All rates are fractions from 0 to 1. A request is on time when its first token arrived within `target`, whatever happened
 * later, and requests that were rejected, dropped or lost count against the rate. Percentiles of ttft cover only requests
 * that received a first token, so with admission control always read them next to onTimeRate.
 *   starved   requests that waited more than 10 x target for service (or until they were dropped)
 *   slowdown  time in the system divided by the time the request would need alone on an idle worker
 *   jain      Jain index over tenants of their mean relative speed (1 / slowdown, 0 for unfinished requests). 1 = equal
 */
export function summarize(results, {target, server = {}, tally} = {}) {
  const srv = normalizeServer(server), goal = target ?? srv.target, count = {done: 0, failed: 0, cancelled: 0, rejected: 0, timeout: 0};
  const ttft = [], long = [], wait = [], total = [], tpot = [], slowdown = [], groups = new Map();
  let onTime = 0, tokens = 0, due = 0, met = 0, maxPassed = 0, maxWait = 0, starved = 0, begin = Infinity, end = -Infinity;
  for (const r of results) {
    count[r.state]++;
    begin = Math.min(begin, r.arrival); end = Math.max(end, r.finish);
    maxPassed = Math.max(maxPassed, r.passed); maxWait = Math.max(maxWait, r.wait);
    if (r.wait > 10 * goal) starved++;
    if (r.start !== null) wait.push(r.wait);
    const quick = r.ttft !== null && r.ttft <= goal;
    if (r.ttft !== null) { ttft.push(r.ttft); if (r.input >= LONG_INPUT) long.push(r.ttft); if (quick) onTime++; }
    if (r.metDeadline !== null) { due++; if (r.metDeadline) met++; }
    let speed = 0;
    if (r.state === 'done') {
      const alone = aloneMs(r.input, r.output, srv);
      tokens += r.output; total.push(r.total); slowdown.push(r.total / alone); speed = Math.min(1, alone / r.total);
      if (r.tpot !== null) tpot.push(r.tpot);
    }
    let g = groups.get(r.tenant);
    if (!g) groups.set(r.tenant, g = {n: 0, onTime: 0, speed: 0, ttft: []});
    g.n++; g.speed += speed; if (quick) g.onTime++; if (r.ttft !== null) g.ttft.push(r.ttft);
  }
  const n = results.length, makespan = n ? end - begin : 0, seconds = makespan / 1000;
  const m = {n, ...count, onTime, onTimeRate: n ? onTime / n : null, ttft: spread(ttft), wait: spread(wait), total: spread(total), tpot: spread(tpot),
    longTtftP95: pct(long), throughputRps: seconds > 0 ? count.done / seconds : null, tokensPerSec: seconds > 0 ? tokens / seconds : null,
    utilization: seconds > 0 ? (tally?.busyMs ?? occupied(results)) / (srv.workers * makespan) : null, deadlineRate: due ? met / due : null,
    maxPassed, maxWait, starved, jain: jain([...groups.values()].map(g => g.speed / g.n)), slowdown: spread(slowdown), makespan};
  if (groups.size > 1) m.tenants = Object.fromEntries([...groups].map(([name, g]) => [name, {n: g.n, onTimeRate: g.onTime / g.n, meanSpeed: g.speed / g.n, ttftP95: pct(g.ttft)}]));
  if (tally) {
    m.lost = tally.lost; m.preemptions = tally.preemptions; m.recomputedTokens = tally.recomputedTokens;
    if (srv.model === 'batch') m.batch = {meanActive: tally.busyMs ? tally.activeMs / tally.busyMs : 0, iterations: tally.iterations, kvPeak: tally.kvPeak, evictions: tally.evictions};
  }
  return m;
}

function occupied(results) { // busy worker time from results alone: the union of service intervals on each worker
  const lanes = new Map();
  for (const r of results) if (r.start !== null) { if (!lanes.has(r.worker)) lanes.set(r.worker, []); lanes.get(r.worker).push([r.start, r.finish]); }
  let sum = 0;
  for (const spans of lanes.values()) {
    let until = -Infinity;
    for (const [s, e] of spans.sort((x, y) => x[0] - y[0])) if (e > until) { sum += e - Math.max(s, until); until = e; }
  }
  return sum;
}
