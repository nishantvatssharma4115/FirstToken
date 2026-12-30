import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import {simulate, summarize, faultPlan, schedulerContext} from '../sim/index.mjs';
import {generate, fromTrace, WORKLOADS, predictions} from '../sim/workloads.mjs';
import {pairedBootstrap, bootstrap, jain, pct, spearman, mean} from '../sim/stats.mjs';
import {rng, exponential, normal} from '../sim/random.mjs';
import {createScheduler, POLICIES} from '../scheduler/index.mjs';

const require = createRequire(import.meta.url), E = require('../engine.js'), M = require('../models.json');
const rows = E.parse(fs.readFileSync(new URL('../data/code.csv', import.meta.url), 'utf8')).slice(0, 7055); // never the test split
const SLOT = {model: 'slot'}, BATCH = {model: 'batch', kvTokens: 20000, maxBatch: 8};
const FINAL = ['done', 'failed', 'cancelled', 'rejected', 'timeout'];

test('slot model reproduces engine.replay to the last bit on the Azure trace', () => {
  for (const [part, workers, speed, cap] of [[rows.slice(5291), 4, 1, 3], [rows.slice(5291), 2, 2, 1], [rows.slice(0, 5291), 4, 2, 3], [rows.slice(0, 5291), 6, 1, 0]])
    for (const id of ['fifo', 'short', 'simple']) {
      const cfg = {...E.defaults, workers, speed, cap}, want = E.replay(part, cfg, id, M.models.constant), s = E.summary(want, cfg);
      const {results, metrics: m} = simulate({requests: fromTrace(part, {speed}), policy: {id, params: id === 'simple' ? {cap} : {}}, server: {model: 'slot', workers}});
      want.forEach((w, i) => { for (const k of ['worker', 'start', 'wait', 'ttft', 'total', 'finish', 'passed']) assert.equal(results[i][k], w[k], `${id} ${i} ${k}`); });
      assert.deepEqual([m.onTime, m.ttft.p50, m.ttft.p95, m.ttft.p99, m.longTtftP95, m.total.p95, m.maxPassed, m.maxWait],
        [s.on, s.median, s.p95, s.p99, s.long95, s.total95, s.maxPassed, s.maxWait]);
    }
});

test('two hand-calculated cases: one slot worker, one batch worker', () => {
  const a = simulate({requests: [{id: 'a', arrival: 0, input: 10, output: 2}, {id: 'b', arrival: 250, input: 5, output: 1}], server: {model: 'slot', workers: 1, inputRate: 10, outputRate: 2}});
  assert.deepEqual(a.results.map(r => [r.start, r.ttft, r.finish]), [[0, 1500, 2000], [2000, 2750, 3000]]);
  // Iteration 1: a alone, 10+1 ms + 100 prompt tokens at 1000/s = 111. b arrives at 50 and joins at 111: 10+2+200 = 212 -> 323.
  // Then two decode steps of 12 ms finish a (4 tokens) at 347, and b (4 tokens) needs one more step alone: 11 ms -> 358.
  const b = simulate({requests: [{id: 'a', arrival: 0, input: 100, output: 4}, {id: 'b', arrival: 50, input: 200, output: 4}],
    server: {model: 'batch', workers: 1, maxBatch: 4, kvTokens: 5000, prefillRate: 1000, stepBaseMs: 10, stepPerSeqMs: 1}});
  assert.deepEqual(b.results.map(r => [r.start, r.first, r.finish]), [[0, 111, 347], [111, 323, 358]]);
});

const hard = [{}, {admission: {maxQueue: 5}}, {admission: {maxWaitMs: 1500}}, {admission: {shedLate: true}}, {faults: [{worker: 0, at: 3000, until: 9000}, {worker: 0, at: 12000}]},
  {faults: {mtbfMs: 6000, mttrMs: 1500, horizonMs: 60000}, admission: {maxQueue: 20, maxWaitMs: 8000}}];

test('every request ends in exactly one final state, and nobody starts before arriving', () => {
  for (const kind of Object.keys(WORKLOADS)) for (const server of [{...SLOT, workers: 2}, {...BATCH, workers: 2}]) for (const extra of hard) for (const id of Object.keys(POLICIES)) {
    const requests = generate({kind, seed: 5, count: 120, server}), {results, metrics: m} = simulate({requests, server, policy: {id}, seed: 5, record: false, ...extra});
    assert.deepEqual(results.map(r => r.id), requests.map(r => r.id));
    assert.equal(FINAL.reduce((n, s) => n + m[s], 0), requests.length);
    for (const r of results) {
      assert(FINAL.includes(r.state));
      if (r.start !== null) assert(r.start >= r.arrival);
      if (r.state === 'done') assert(r.first > r.start && r.finish >= r.first && r.output === requests[r.id].output);
      if (extra.admission?.maxWaitMs && r.start !== null && !r.retries) assert(r.wait <= extra.admission.maxWaitMs + 1e-6);
    }
  }
});

test('no worker or batch place ever holds two requests at once, nor works while it is down', () => {
  for (const server of [{...SLOT, workers: 3}, {...BATCH, workers: 2}]) for (const id of Object.keys(POLICIES)) {
    const {timeline} = simulate({requests: generate({kind: 'cancel', seed: 9, count: 400, server}), server, policy: {id}, faults: [{worker: 1, at: 4000, until: 7000}]});
    const until = new Map();
    for (const s of timeline.filter(x => x.kind === 'run')) {
      const place = `${s.worker}/${s.lane}`;
      assert(s.start >= (until.get(place) ?? 0) - 1e-9, `${id} overlaps on ${place}`);
      until.set(place, s.end);
      if (s.worker === 1) assert(s.end <= 4000 || s.start >= 7000);
    }
  }
});

test('batches respect the KV cache and the batch size, and eviction really happens under pressure', () => {
  let evictions = 0;
  for (const id of Object.keys(POLICIES)) for (const profile of ['code', 'chat', 'inverse']) {
    const server = {model: 'batch', workers: 2, maxBatch: 6, kvTokens: 9000}, requests = generate({kind: 'poisson', profile, seed: 2, count: 250, load: 1.1, server});
    const {steps, metrics} = simulate({requests, server, policy: {id}, trace: true, record: false});
    for (const s of steps) assert(s.active <= 6 && s.kvEnd <= 9000 && s.iterations >= 1 && s.end > s.start);
    assert(metrics.batch.kvPeak <= 9000); evictions += metrics.batch.evictions;
    assert.equal(metrics.done + metrics.failed, 250);
  }
  assert(evictions > 0);
});

test('a lost request is retried from scratch and fails after the retry limit', () => {
  const requests = [{id: 0, arrival: 0, input: 1200, output: 100}];
  const crash = times => times.map(at => ({worker: 0, at, until: at + 10}));
  const once = simulate({requests, server: {model: 'slot', workers: 1, maxRetries: 2}, faults: crash([500])}).results[0];
  assert.deepEqual([once.state, once.retries, once.start, once.finish], ['done', 1, 510, 510 + 1100]);
  const dead = simulate({requests, server: {model: 'slot', workers: 1, maxRetries: 2}, faults: crash([500, 700, 900])}).results[0];
  assert.deepEqual([dead.state, dead.reason, dead.first], ['failed', 'retry-limit', null]);
  assert.equal(simulate({requests, server: {model: 'slot', workers: 1}, faults: [{worker: 0, at: 0}]}).results[0].reason, 'no-worker');
});

test('the scheduler is never shown the output length, the cancellation time or a future arrival', () => {
  const requests = generate({kind: 'cancel', seed: 4, count: 200});
  const spy = (...args) => { const s = createScheduler(...args), push = s.push.bind(s); s.push = (t, now) => {
    assert(!('output' in t) && !('cancelAt' in t)); assert(t.arrival <= now); push(t, now); }; return s; };
  simulate({requests, policy: {id: 'sjf'}, createScheduler: spy});
});

test('same seed, same everything; different seed, different workload; prediction quality never moves arrivals', () => {
  for (const kind of Object.keys(WORKLOADS)) {
    const run = seed => simulate({requests: generate({kind, seed, count: 150}), policy: {id: 'guarded'}, faults: {mtbfMs: 20000, mttrMs: 1000, horizonMs: 40000}, seed});
    assert.deepEqual(run(11), run(11)); assert.notDeepEqual(run(11).results, run(12).results);
    const strip = r => r.map(({predicted, low, high, ...rest}) => rest);
    assert.deepEqual(strip(generate({kind, seed: 1, count: 80})), strip(generate({kind, seed: 1, count: 80, prediction: {kind: 'shuffled'}})));
  }
  assert.deepEqual(faultPlan({mtbfMs: 100, mttrMs: 10, horizonMs: 1000}, {workers: 2, seed: 3}), faultPlan({mtbfMs: 100, mttrMs: 10, horizonMs: 1000}, {workers: 2, seed: 3}));
});

// Queueing theory. Prompt reading is made free, so service time = output tokens x 1 ms. Pooled over 6 seeds x 40,000 requests.
function meanWait({rho, output, policy = {id: 'fifo'}, input = () => 1, group}) {
  const waits = [];
  for (let seed = 1; seed <= 6; seed++) {
    const r = rng(seed, 'theory'), gap = rng(seed, 'gaps'); let t = 0;
    const requests = Array.from({length: 40000}, (_, id) => ({id, arrival: t += exponential(gap, 100 / rho), output: output(r, id), input: input(id)}));
    for (const x of simulate({requests, policy, server: {model: 'slot', workers: 1, inputRate: 1e12, outputRate: 1000}, record: false}).results) if (!group || group(x)) waits.push(x.wait);
  }
  return mean(waits);
}
const within = (got, want, tolerance) => assert(Math.abs(got / want - 1) <= tolerance, `${got.toFixed(1)} is not within ${100 * tolerance}% of ${want.toFixed(1)}`);

test('mean wait agrees with M/D/1 and M/M/1 theory at 60% load within 4%', () => {
  within(meanWait({rho: 0.6, output: () => 100}), 0.6 * 100 / (2 * 0.4), 0.04);
  within(meanWait({rho: 0.6, output: r => Math.max(1, Math.round(exponential(r, 100)))}), 0.6 * 100 / 0.4, 0.04);
});

test('shortest-prompt order agrees with the non-preemptive priority formula (Cobham) within 5%', () => {
  // Two classes, half each, same 100 ms service. residual = rho x S / 2 = 40. Short: 40/(1-0.4). Long: 40/((1-0.4)(1-0.8)).
  const run = short => meanWait({rho: 0.8, output: () => 100, policy: {id: 'short'}, input: id => (rngClass(id) ? 1 : 2), group: x => (x.input === 1) === short});
  within(run(true), 40 / 0.6, 0.05); within(run(false), 40 / (0.6 * 0.2), 0.05);
});
const rngClass = id => rng(id, 'class')() < 0.5;

test('under batching, policies are told what a token costs the machine, not how slowly one request moves', () => {
  // A full step takes 9 + 16 x 1 = 25 ms and yields 16 tokens: 1.5625 ms of machine time each, 640 tokens/s. It used to say 40.
  assert.equal(schedulerContext({model: 'batch', maxBatch: 16, stepBaseMs: 9, stepPerSeqMs: 1}).outputRate, 640);
  // Independent check: added up over a saturated run, the costs policies are told must equal the time the machine was really busy.
  for (const profile of ['code', 'chat', 'inverse']) {
    const server = {model: 'batch', kvTokens: 1e6}, ctx = schedulerContext(server);
    const requests = generate({kind: 'poisson', profile, seed: 3, count: 1500, rate: 1e6}).map(r => ({...r, arrival: 0})), {metrics: m} = simulate({requests, server, record: false});
    within(requests.reduce((ms, r) => ms + 1000 * r.input / ctx.inputRate + 1000 * r.output / ctx.outputRate, 0), m.utilization * m.makespan, 0.05);
  }
});

test('statistics: percentile, Jain, rank correlation, and bootstrap coverage near its nominal 95%', () => {
  assert.equal(pct([]), null); assert.equal(pct([5, 1, 3], 0.5), 3); assert.equal(pct([1, 2], 0.95), 2);
  assert.equal(jain([1, 1, 1]), 1); assert.equal(jain([1, 0, 0, 0]), 0.25);
  assert.equal(spearman([1, 2, 3], [10, 20, 30]), 1); assert.equal(spearman([1, 1, 1], [1, 2, 3]), null);
  const same = pairedBootstrap([1, 2, 3], [2, 3, 4]); assert.deepEqual([same.estimate, same.low, same.high], [1, 1, 1]);
  const random = rng(8); let hits = 0;
  for (let k = 0; k < 300; k++) {
    const a = Array.from({length: 24}, () => 10 * normal(random)), b = a.map(v => v + 1 + normal(random)), ci = pairedBootstrap(a, b, {seed: k, iterations: 400});
    if (ci.low <= 1 && ci.high >= 1) hits++;
  }
  assert(hits / 300 > 0.88 && hits / 300 < 0.98, `coverage ${hits / 300}`);
  assert(bootstrap([1, 2, 3, 4]).low >= 1); assert.throws(() => pairedBootstrap([1], [1, 2]));
});

test('bad input is refused, and 2,000 requests simulate in well under 100 ms', () => {
  for (const bad of [{server: {workers: 0}}, {server: {model: 'x'}}, {policy: {id: 'nope'}}, {admission: {maxQueue: -1}}, {requests: [{id: 1, arrival: 0, input: 0, output: 1}]},
    {requests: [{id: 1, arrival: 0, input: 1, output: 1}, {id: 1, arrival: 0, input: 1, output: 1}]}]) assert.throws(() => simulate({requests: [], ...bad}));
  assert.equal(simulate({requests: []}).metrics.n, 0); assert.equal(summarize([], {}).n, 0);
  assert.throws(() => generate({kind: 'nope'})); assert.throws(() => predictions([{output: 1}], {kind: 'nope'}));
  for (const server of [SLOT, {model: 'batch'}]) {
    const requests = generate({kind: 'poisson', seed: 1, count: 2000, load: 0.9, server}), times = [];
    for (let i = 0; i < 7; i++) { const t = performance.now(); simulate({requests, server, policy: {id: 'simple'}}); times.push(performance.now() - t); }
    assert(pct(times, 0.5) < 100, `median ${pct(times, 0.5).toFixed(0)} ms`);
  }
});
