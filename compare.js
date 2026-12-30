'use strict';
// Reproducible policy comparison: the SAME seeded burst is run on a fresh queue per policy.
// Jobs keep stable labels (L01, L02, ...) by submission index. Output is mock data unless the
// worker says otherwise. No prompt text exists here: only declared input sizes.
const {createQueue, POLICIES, POLICY_DEFS, HttpError} = require('./queue');
const {createSlots} = require('./runtime/slots');

const DEFAULT_POLICIES = ['fifo', 'short', 'simple'];
const BUILTIN_BURST = [4000, 9000, 300, 120, 800, 60, 500, 200, 90, 400];
const METRICS = ['firstTextMs', 'waitMs', 'totalMs'];

// Small deterministic PRNG (mulberry32). Same seed -> same burst on every machine.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// One busy job, one long job, then small ones. seed undefined -> the built-in demo burst.
function makeBurst(seed, count = 10) {
  if (seed === undefined || seed === null) return {seed: null, sizes: BUILTIN_BURST.slice()};
  if (!Number.isInteger(seed) || seed < 0 || seed > 2 ** 32 - 1) throw new HttpError(400, 'invalid_seed', 'seed must be an integer 0..4294967295');
  if (!Number.isInteger(count) || count < 1 || count > 50) throw new HttpError(400, 'invalid_count', 'count must be 1..50');
  const r = rng(seed), sizes = [];
  for (let i = 0; i < count; i++) {
    if (i === 0) sizes.push(2000 + Math.floor(r() * 2000));
    else if (i === 1) sizes.push(6000 + Math.floor(r() * 4000));
    else sizes.push(50 + Math.floor(r() * 850));
  }
  return {seed, sizes};
}

function validatePolicies(p) {
  if (p === undefined) return DEFAULT_POLICIES.slice();
  if (!Array.isArray(p) || p.length < 2 || new Set(p).size !== p.length || !p.every(x => Object.hasOwn(POLICIES, x)))
    throw new HttpError(400, 'invalid_policies', 'policies must be 2+ distinct values of ' + Object.keys(POLICIES).join(', '));
  return p.slice();
}

// Tenant, priority and deadline for each job, drawn separately so that the sizes of a seed never change.
function attributes(seed, n) {
  const r = rng((seed ?? 0) ^ 0x5bd1e995);
  return Array.from({length: n}, () => ({tenant: ['web', 'api', 'batch'][Math.floor(r() * 3)], priority: Math.floor(r() * 3), deadlineMs: 1500 + 500 * Math.floor(r() * 14)}));
}

// `params` is either shared, {cap: 3}, or per policy, {simple: {cap: 3}, aging: {...}}. Each policy gets only its own.
function paramsFor(policies, params = {}) {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) throw new HttpError(400, 'invalid_params', 'params must be an object');
  for (const k of Object.keys(params)) if (!policies.includes(k) && !policies.some(p => Object.hasOwn(POLICY_DEFS[p].params, k)))
    throw new HttpError(400, 'invalid_params', 'params has a name that none of the chosen policies knows');
  return Object.fromEntries(policies.map(p => [p, {...Object.fromEntries(Object.entries(params).filter(([k]) => Object.hasOwn(POLICY_DEFS[p].params, k))), ...params[p]}]));
}

// Run one policy to completion (or runTimeoutMs, after which leftovers are cancelled and reported incomplete).
function runOne({policy, cap, params, sizes, attrs, worker, now, timeoutMs, runTimeoutMs, slots, signal, estimator}) {
  // No retries and no breaker: every policy must be measured on exactly the same calls.
  const q = createQueue({worker, now, slots, estimator: estimator?.() ?? null, policy, cap, params, workers: 1, maxQueue: Math.max(64, sizes.length), timeoutMs, breakerThreshold: 0});
  const ids = sizes.map((inputTokens, i) => q.submit({inputTokens, sizeSource: 'declared', ...attrs[i]}).id);
  return new Promise(resolve => {
    let timedOut = false, timer, off;
    let finished = false;
    const done = () => {
      if (finished) return; finished = true;
      clearTimeout(timer); off(); signal?.removeEventListener('abort', stop);
      const snap = q.snapshot();
      q.close();
      resolve({ids, jobs: ids.map(id => snap.jobs.find(j => j.id === id) || null), summary: snap.summary, mock: snap.mock, params: snap.config.params, timedOut});
    };
    off = q.subscribe(() => { if (q.idle()) queueMicrotask(done); });
    const stop = () => {
      for (const id of ids) { const j = q.get(id); if (j && !['done', 'failed', 'cancelled'].includes(j.state)) { try { q.cancel(id); } catch { /* raced */ } } }
      if (q.idle()) queueMicrotask(done);
    };
    signal?.addEventListener('abort', stop, {once: true});
    timer = setTimeout(() => { timedOut = true; stop(); }, runTimeoutMs);
    // timer stays referenced on purpose: it is cleared in done(), and it bounds a hung worker
    if (q.idle()) queueMicrotask(done);
  });
}

const val = (j, m) => (j && j.state === 'done' && j[m] !== null && j[m] !== undefined) ? j[m] : null;

// Winners = policies with the lowest metric; losers = highest. Unfinished (null) counts as worst.
// If every policy is tied, nobody wins or loses.
function rank(values) { // values: {policy: number|null}
  const ps = Object.keys(values), score = p => values[p] === null ? Infinity : values[p];
  const lo = Math.min(...ps.map(score)), hi = Math.max(...ps.map(score));
  if (lo === hi) return {winners: [], losers: []};
  return {winners: ps.filter(p => score(p) === lo), losers: ps.filter(p => score(p) === hi)};
}

async function runComparison(opts = {}) {
  const {worker, now, seed, count, cap = 3, timeoutMs = 30000, runTimeoutMs = 120000, metric = 'firstTextMs', signal, estimator} = opts; // estimator(): a fresh one for each run
  if (!worker || typeof worker.run !== 'function') throw new Error('worker.run required');
  if (!METRICS.includes(metric)) throw new HttpError(400, 'invalid_metric', 'metric must be one of ' + METRICS.join(', '));
  if (!Number.isInteger(cap) || cap < 0 || cap > 1000) throw new HttpError(400, 'invalid_cap', 'cap must be an integer 0..1000');
  if (!Number.isInteger(runTimeoutMs) || runTimeoutMs < 1 || runTimeoutMs > 600000) throw new HttpError(400, 'invalid_runTimeoutMs', 'runTimeoutMs must be 1..600000');
  const policies = validatePolicies(opts.policies);
  const burst = makeBurst(seed, count);
  const params = paramsFor(policies, opts.params), attrs = attributes(burst.seed, burst.sizes.length);
  for (const p of policies) if (Object.hasOwn(POLICY_DEFS[p].params, 'cap')) params[p].cap ??= cap;
  const slots = opts.slots ?? createSlots({size: 1}); // one pool for all runs, so they cannot overlap
  const runs = {};
  for (const policy of policies) {
    runs[policy] = await runOne({policy, cap, params: params[policy], sizes: burst.sizes, attrs, worker, now, timeoutMs, runTimeoutMs, slots, signal, estimator});
    if (!await slots.settled()) throw new HttpError(503, 'worker_stuck', 'a worker call did not stop, so the comparison was abandoned');
    if (signal?.aborted) throw new HttpError(499, 'cancelled', 'the comparison was cancelled');
  }

  const jobs = burst.sizes.map((inputTokens, i) => {
    const label = 'L' + String(i + 1).padStart(2, '0');
    const results = {};
    for (const p of policies) {
      const j = runs[p].jobs[i];
      results[p] = {state: j ? j.state : 'missing', startOrder: j?.startOrder ?? null, bypassed: j?.bypassed ?? 0,
        waitMs: j?.waitMs ?? null, firstTextMs: j?.firstTextMs ?? null, totalMs: j?.totalMs ?? null, metDeadline: j?.metDeadline ?? null, error: j?.error ?? null};
    }
    const r = rank(Object.fromEntries(policies.map(p => [p, val(runs[p].jobs[i], metric)])));
    return {label, inputTokens, ...attrs[i], results, winners: r.winners, losers: r.losers};
  });

  const perPolicy = {};
  for (const p of policies) {
    const s = runs[p].summary;
    const incomplete = jobs.filter(j => j.results[p].state !== 'done').map(j => ({label: j.label, state: j.results[p].state}));
    perPolicy[p] = {label: POLICIES[p], done: s.done, failed: s.failed, cancelled: s.cancelled, incomplete,
      doneWithoutVisibleText: s.doneWithoutVisibleText, metFirstTokenGoal: s.metFirstTokenGoal, goalMs: s.goalMs,
      medianWaitMs: s.medianWaitMs, medianFirstTextMs: s.medianFirstTextMs, maxBypassed: s.maxBypassed, deadlinesMet: s.deadlinesMet,
      wins: jobs.filter(j => j.winners.includes(p)).length, losses: jobs.filter(j => j.losers.includes(p)).length,
      timedOut: runs[p].timedOut};
  }
  return {kind: 'firstoken-compare', version: 1, mock: policies.every(p => runs[p].mock), seed: burst.seed,
    burst: burst.sizes, cap, params: Object.fromEntries(policies.map(p => [p, runs[p].params])), metric, policies, jobs, summary: perPolicy,
    note: 'small sample; no percentile claims. Winner = lowest ' + metric + ' among finished jobs; unfinished jobs rank worst.'};
}

// Paired JSON: one record per job with every policy side by side. Deterministic key order.
function toJson(result) { return JSON.stringify(result, null, 2); }

function formatReport(r) {
  const f = v => v === null || v === undefined ? '-' : String(Math.round(v));
  const out = [`Compare ${r.mock ? '(MOCK data) ' : ''}seed=${r.seed ?? 'builtin'} cap=${r.cap} metric=${r.metric}`,
    ['job', 'tokens', ...r.policies.map(p => p.padEnd(14)), 'winner', 'loser'].join('  ')];
  for (const j of r.jobs)
    out.push([j.label, String(j.inputTokens).padStart(6), ...r.policies.map(p => (j.results[p].state === 'done' ? f(j.results[p][r.metric]) : j.results[p].state).padEnd(14)),
      j.winners.join('+') || 'tie', j.losers.join('+') || 'tie'].join('  '));
  out.push('');
  for (const p of r.policies) {
    const s = r.summary[p];
    out.push(`${p}: done ${s.done}, failed ${s.failed}, cancelled ${s.cancelled}, wins ${s.wins}, losses ${s.losses}, ` +
      `median first text ${f(s.medianFirstTextMs)} ms, max bypassed ${s.maxBypassed}, incomplete ` +
      (s.incomplete.length ? s.incomplete.map(i => `${i.label}:${i.state}`).join(',') : 'none'));
  }
  out.push(r.note);
  return out.join('\n');
}

module.exports = {runComparison, makeBurst, rank, toJson, formatReport, DEFAULT_POLICIES, BUILTIN_BURST};
