// How wrong is the simulator? Runs the same workload through the real gateway (HTTP, event loop, timers, queue) and
// through the simulator, then compares every request. The worker is synthetic, so this validates queueing and
// scheduling behaviour, not the speed of any model.
//
//   node validation/sim-vs-measured.mjs [--save]      about 45 seconds
//
// Calibration uses the arrival-order run only. The other policies are then predicted, not fitted.
import {createRequire} from 'node:module';
import {monitorEventLoopDelay} from 'node:perf_hooks';
import fs from 'node:fs';
import {simulate} from '../sim/index.mjs';
const require = createRequire(import.meta.url);
const {createGateway} = require('../gateway.js'), {createMockWorker} = require('../mock-worker.js');

const PREFILL_MS = 0.25, CHUNK_MS = 30, WORKERS = 2, JOBS = 40, LOAD = 1.05, SEEDS = [11, 23, 47];
const POLICIES = [['fifo', {}], ['short', {}], ['simple', {cap: 3}]];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const mean = a => a.reduce((s, v) => s + v, 0) / a.length;
const pct = (a, q) => a.slice().sort((x, y) => x - y)[Math.ceil(q * a.length) - 1];
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = Math.imul(a ^ (a >>> 15), a | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

function workload(seed) {
  const r = rng(seed), out = []; let t = 0;
  for (let i = 0; i < JOBS; i++) {
    const input = r() < 0.15 ? 3000 + Math.floor(r() * 5000) : 40 + Math.floor(r() * 900); // mostly small, some large
    out.push({i, at: t, input});
    t += -Math.log(1 - r()) * ((0.15 * 5500 + 0.85 * 490) * PREFILL_MS + 10 * CHUNK_MS) / WORKERS / LOAD;
  }
  return out;
}

async function measure(jobs, policy, params) {
  const gw = createGateway({port: 0, worker: createMockWorker({msPerInputToken: PREFILL_MS, chunkMs: CHUNK_MS}), policy, ...(params.cap !== undefined ? {cap: params.cap} : {}), workers: WORKERS, maxQueue: 500, timeoutMs: 120000});
  const base = 'http://127.0.0.1:' + await gw.listen(), begin = performance.now(), ids = [];
  try {
    await Promise.all(jobs.map(async j => { // open loop: arrivals do not wait for earlier answers
      await sleep(Math.max(0, j.at - (performance.now() - begin)));
      const r = await fetch(base + '/jobs', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({inputTokens: j.input})});
      if (r.status !== 202) throw new Error('gateway refused a request: ' + r.status);
      ids[j.i] = (await r.json()).id;
    }));
    for (;;) {
      const s = await fetch(base + '/state').then(r => r.json());
      if (!s.queued.length && !s.running.length) return ids.map(id => s.jobs.find(j => j.id === id));
      await sleep(50);
    }
  } finally { await gw.close(); }
}

// Least squares for first-text service time = a * input + b, and the mean gap between later chunks.
function calibrate(jobs) {
  const x = jobs.map(j => j.inputTokens), y = jobs.map(j => j.firstTextMs - j.waitMs), mx = mean(x), my = mean(y);
  const a = x.reduce((s, v, i) => s + (v - mx) * (y[i] - my), 0) / x.reduce((s, v) => s + (v - mx) ** 2, 0);
  const gap = mean(jobs.filter(j => j.visibleChunks > 1).map(j => (j.totalMs - j.firstTextMs) / (j.visibleChunks - 1)));
  return {msPerInputToken: a, firstChunkMs: my - a * mx, chunkMs: gap};
}
function predict(measured, policy, params, {msPerInputToken, chunkMs}) {
  const t0 = measured[0].arrivedAt;
  const requests = measured.map((j, i) => ({id: i, arrival: j.arrivedAt - t0, input: j.inputTokens, output: j.visibleChunks}));
  const {results} = simulate({requests, policy: {id: policy, params}, server: {model: 'slot', workers: WORKERS, inputRate: 1000 / msPerInputToken, outputRate: 1000 / chunkMs, target: 1000}, seed: 1});
  return results.slice().sort((a, b) => a.id - b.id);
}
function compare(measured, sim) {
  const order = a => a.map((v, i) => [v, i]).sort((p, q) => p[0] - q[0]).map(p => p[1]);
  const mo = order(measured.map(j => j.dispatchedAt)), so = order(sim.map(r => r.start));
  const real = measured.map(j => j.firstTextMs), pred = sim.map(r => r.ttft), errs = real.map((v, i) => pred[i] - v);
  return {sameStartPosition: mo.filter((v, i) => v === so[i]).length / mo.length, meanAbsErrorMs: mean(errs.map(Math.abs)), biasMs: mean(errs),
    measured: {meanTtft: mean(real), p95Ttft: pct(real, .95), onTime: real.filter(v => v <= 1000).length}, simulated: {meanTtft: mean(pred), p95Ttft: pct(pred, .95), onTime: pred.filter(v => v <= 1000).length}};
}

const lag = monitorEventLoopDelay({resolution: 5}); lag.enable();
const nominal = {msPerInputToken: PREFILL_MS, chunkMs: CHUNK_MS};
const perSeed = await Promise.all(SEEDS.map(async seed => { // three gateways side by side: the work is timers, not CPU. Event loop lag is reported below.
  const jobs = workload(seed), runs = {};
  for (const [policy, params] of POLICIES) runs[policy] = await measure(jobs, policy, params);
  const fit = calibrate(runs.fifo);
  return {seed, fit, policies: Object.fromEntries(POLICIES.map(([p, params]) => [p, {nominal: compare(runs[p], predict(runs[p], p, params, nominal)), calibrated: compare(runs[p], predict(runs[p], p, params, fit))}]))};
}));
lag.disable();
const summary = POLICIES.map(([p]) => {
  const g = (m, f) => mean(perSeed.map(s => f(s.policies[p][m])));
  return {policy: p, usedForCalibration: p === 'fifo', measuredMeanTtft: g('nominal', c => c.measured.meanTtft), nominalMeanTtft: g('nominal', c => c.simulated.meanTtft), calibratedMeanTtft: g('calibrated', c => c.simulated.meanTtft),
    nominalAbsError: g('nominal', c => c.meanAbsErrorMs), calibratedAbsError: g('calibrated', c => c.meanAbsErrorMs), sameStartPosition: g('calibrated', c => c.sameStartPosition), measuredOnTime: g('nominal', c => c.measured.onTime), calibratedOnTime: g('calibrated', c => c.simulated.onTime)};
});
const rank = key => summary.slice().sort((a, b) => a[key] - b[key]).map(s => s.policy).join(' < ');
const out = {name: 'sim-vs-measured', kind: 'measured with a synthetic worker', config: {PREFILL_MS, CHUNK_MS, WORKERS, JOBS, LOAD, SEEDS}, node: process.version, platform: process.platform + ' ' + process.arch,
  eventLoopLagMs: {p50: lag.percentile(50) / 1e6 - 5, p99: lag.percentile(99) / 1e6 - 5}, summary, ranking: {measured: rank('measuredMeanTtft'), simulated: rank('calibratedMeanTtft')}, perSeed};
console.table(summary.map(s => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, typeof v === 'number' ? Math.round(v * 100) / 100 : v]))));
console.log('calibrated chunk gap, ms:', perSeed.map(s => s.fit.chunkMs.toFixed(2)).join(', '), '(nominal', CHUNK_MS + ')', '| policy ranking measured:', out.ranking.measured, '| simulated:', out.ranking.simulated);
if (process.argv.includes('--save')) { fs.mkdirSync(new URL('../research/results/', import.meta.url), {recursive: true}); fs.writeFileSync(new URL('../research/results/sim-vs-measured.json', import.meta.url), JSON.stringify(out, null, 1) + '\n'); }
