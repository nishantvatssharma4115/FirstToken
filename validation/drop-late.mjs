// Does refusing requests that are already too late help a live queue as much as the simulator says?
// Real queue and real clocks with a synthetic worker, at 125% load. Every request wants its first text within one second.
// Each setting gets the same requests at the same times, and the simulator gets them too. Nothing is fitted.
//
//   node validation/drop-late.mjs [--save]      about 45 seconds
import {createRequire} from 'node:module';
import {monitorEventLoopDelay} from 'node:perf_hooks';
import fs from 'node:fs';
import {simulate} from '../sim/index.mjs';
const require = createRequire(import.meta.url);
const {createQueue} = require('../queue.js'), {createMockWorker} = require('../mock-worker.js');

const PREFILL_MS = 0.1, CHUNK_MS = 30, WORKERS = 2, JOBS = 200, LOAD = 1.25, DEADLINE = 1000, BIG = 3000, SEEDS = [11, 23, 47, 59, 83];
const POLICIES = [['fifo', {}], ['short', {}], ['simple', {cap: 3}]];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const mean = a => a.reduce((s, v) => s + v, 0) / a.length;
const p95 = a => a.length ? a.slice().sort((x, y) => x - y)[Math.ceil(.95 * a.length) - 1] : null;
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = Math.imul(a ^ (a >>> 15), a | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

// Mostly small prompts, 15% big ones. Even the biggest can be on time if it starts at once.
function workload(seed) {
  const r = rng(seed), out = []; let at = 0;
  for (let i = 0; i < JOBS; i++) {
    out.push({at, input: r() < 0.15 ? BIG + Math.floor(r() * 5000) : 40 + Math.floor(r() * 900)});
    at += -Math.log(1 - r()) * ((0.15 * 5500 + 0.85 * 490) * PREFILL_MS + 10 * CHUNK_MS) / WORKERS / LOAD;
  }
  return out;
}
async function live(jobs, policy, params, dropLate) {
  const q = createQueue({worker: createMockWorker({msPerInputToken: PREFILL_MS, chunkMs: CHUNK_MS}), workers: WORKERS, policy, params, dropLate, maxQueue: 500, maxDone: 2 * JOBS, timeoutMs: 120000});
  const begin = performance.now();
  const ids = await Promise.all(jobs.map(async j => { await sleep(Math.max(0, j.at - (performance.now() - begin))); return q.submit({inputTokens: j.input, deadlineMs: DEADLINE}).id; }));
  while (q.counts.queued + q.counts.running) await sleep(50);
  return ids.map(id => q.inspect(id));
}
// rows: [{input, ttft or null}]. A request without an answer counts against the share on time.
function score(rows) {
  const ok = r => r.ttft !== null && r.ttft <= DEADLINE, share = a => 100 * a.filter(ok).length / a.length, answered = rows.filter(r => r.ttft !== null);
  return {onTime: share(rows), onTimeBig: share(rows.filter(r => r.input >= BIG)), refused: 100 * (rows.length - answered.length) / rows.length, answeredP95Ms: p95(answered.map(r => r.ttft))};
}

const lag = monitorEventLoopDelay({resolution: 5}); lag.enable();
const runs = (await Promise.all(SEEDS.flatMap(seed => POLICIES.map(async ([policy, params]) => { // side by side: the work is timers, not CPU
  const jobs = workload(seed), [off, on] = await Promise.all([false, true].map(d => live(jobs, policy, params, d)));
  return [[false, off], [true, on]].map(([dropLate, measured]) => {
    const t0 = measured[0].arrivedAt, requests = measured.map((j, i) => ({id: i, arrival: j.arrivedAt - t0, input: j.inputTokens, output: off[i].visibleChunks, deadline: j.arrivedAt - t0 + DEADLINE}));
    const sim = simulate({requests, policy: {id: policy, params}, server: {model: 'slot', workers: WORKERS, inputRate: 1000 / PREFILL_MS, outputRate: 1000 / CHUNK_MS, target: DEADLINE}, admission: {shedLate: dropLate}, seed: 1}).results;
    return {seed, policy, dropLate, measured: score(measured.map(j => ({input: j.inputTokens, ttft: j.firstTextMs}))), simulated: score(sim.map(r => ({input: r.input, ttft: r.ttft ?? null})))};
  });
})))).flat();
lag.disable();

const round = v => v === null ? null : Math.round(v * 10) / 10;
const summary = POLICIES.flatMap(([policy]) => [false, true].map(dropLate => {
  const mine = runs.filter(r => r.policy === policy && r.dropLate === dropLate), of = (kind, k) => mine.map(r => r[kind][k]), t = of('measured', 'onTime');
  return {policy, dropLate, onTime: round(mean(t)), lowest: round(Math.min(...t)), highest: round(Math.max(...t)), simulatedOnTime: round(mean(of('simulated', 'onTime'))),
    onTimeBig: round(mean(of('measured', 'onTimeBig'))), refused: round(mean(of('measured', 'refused'))), answeredP95Ms: Math.round(mean(of('measured', 'answeredP95Ms')))};
}));
console.table(summary);
const lagMs = {p50: lag.percentile(50) / 1e6 - 5, p99: lag.percentile(99) / 1e6 - 5}; // minus the sampling interval
console.log(`event loop lag p50 ${lagMs.p50.toFixed(2)} ms, p99 ${lagMs.p99.toFixed(2)} ms`);
if (process.argv.includes('--save')) fs.writeFileSync(new URL('../research/results/drop-late.json', import.meta.url), JSON.stringify({name: 'drop-late', kind: 'measured with a synthetic worker',
  config: {PREFILL_MS, CHUNK_MS, WORKERS, JOBS, LOAD, DEADLINE, BIG, SEEDS}, node: process.version, platform: `${process.platform} ${process.arch}`, eventLoopLagMs: lagMs, summary, runs}, null, 1) + '\n');
