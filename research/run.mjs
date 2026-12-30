#!/usr/bin/env node
// Simulation experiments. Usage: node research/run.mjs [name ...] [--seeds 24]
//                               node research/run.mjs --check-fresh   exits 1 when saved results no longer match the code
// Each one writes research/results/<name>.json. Everything here is SIMULATED with assumed speeds, not measured hardware.
// Comparisons are paired: every policy sees identical workloads per seed (or per trace window). The last 1,764 rows of the
// Azure trace (the test split) are never read into an experiment.
import fs from 'node:fs';
import crypto from 'node:crypto';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {simulate, normalizeServer} from '../sim/index.mjs';
import {generate, fromTrace, WORKLOADS} from '../sim/workloads.mjs';
import {bootstrap, pairedBootstrap, spearman, mean} from '../sim/stats.mjs';
import {rng, shuffle} from '../sim/random.mjs';
import {POLICIES, createScheduler} from '../scheduler/index.mjs';

const root = new URL('../', import.meta.url), require = createRequire(import.meta.url);
const sha = data => crypto.createHash('sha256').update(data).digest('hex');
const COUNT = 600, SLOT = {model: 'slot', workers: 4}, METRICS = {
  onTimePct: m => 100 * m.onTimeRate, ttftMean: m => m.ttft.mean, ttftP95: m => m.ttft.p95, longTtftP95: m => m.longTtftP95, totalMean: m => m.total.mean,
  totalP95: m => m.total.p95, slowdownMean: m => m.slowdown.mean, maxWait: m => m.maxWait, starved: m => m.starved, jain: m => m.jain,
  deadlinePct: m => (m.deadlineRate === null ? null : 100 * m.deadlineRate), donePct: m => 100 * m.done / m.n, recomputedTokensPerRequest: m => m.recomputedTokens / m.n, throughputRps: m => m.throughputRps,
  // On-time rate of everybody except the flooding tenant. Jain's index alone misleads here: isolating the flood makes speeds unequal on purpose.
  steadyOnTimePct: m => { const calm = Object.entries(m.tenants ?? {}).filter(([k]) => k !== 'flood').map(([, t]) => t); return calm.length && m.tenants.flood ? 100 * calm.reduce((s, t) => s + t.n * t.onTimeRate, 0) / calm.reduce((s, t) => s + t.n, 0) : null; }};

export function fingerprint() { // changes whenever code that can change a result changes; needs no git
  const files = ['scheduler', 'sim'].flatMap(d => fs.readdirSync(new URL(d + '/', root)).filter(f => f.endsWith('.mjs')).map(f => `${d}/${f}`)).concat('research/run.mjs').sort();
  return {files, sha256: sha(files.map(f => f + '\n' + sha(fs.readFileSync(new URL(f, root)))).join('\n'))};
}

// cases: [{id, seeds?, make(seed) -> {requests, server, admission, faults}}]. policies: [{key, id, params}]. The order of runs is shuffled.
function grid({cases, policies, seeds, baseline = 'fifo'}) {
  const plan = shuffle(cases.flatMap(c => (c.seeds ?? seeds).flatMap((seed, k) => (c.policies ?? policies).map(p => ({c, seed, k, p})))), rng(20261230, 'order')), cells = new Map(), cache = new Map();
  for (const {c, seed, k, p} of plan) {
    const key = c.id + '|' + seed, at = c.id + '|' + p.key;
    if (!cache.has(key)) cache.set(key, c.make(seed));
    if (!cells.has(at)) cells.set(at, {});
    const m = simulate({...cache.get(key), policy: {id: p.id, params: p.params ?? {}}, seed, record: false,
      ...(p.context ? {createScheduler: (id, params, ctx) => createScheduler(id, params, {...ctx, ...p.context(cache.get(key).server)})} : {})}).metrics, cell = cells.get(at);
    for (const [name, f] of Object.entries(METRICS)) (cell[name] ??= [])[k] = f(m);
    (cell.interruptions ??= [])[k] = (m.preemptions ?? 0) + (m.batch?.evictions ?? 0);
  }
  const out = {};
  for (const c of cases) {
    const base = cells.get(c.id + '|' + baseline);
    out[c.id] = Object.fromEntries((c.policies ?? policies).map(p => {
      const cell = cells.get(c.id + '|' + p.key), row = {policy: p.id, params: p.params ?? {}, mean: {}, vsBaseline: {}};
      for (const [name, values] of Object.entries(cell)) {
        if (values.some(v => v === null)) continue;
        row.mean[name] = ci(bootstrap(values));
        if (base && p.key !== baseline && base[name].every(v => v !== null)) row.vsBaseline[name] = ci(pairedBootstrap(base[name], values));
      }
      return [p.key, row];
    }));
  }
  return {table: out, cells, runs: plan.length};
}
const ci = r => ({estimate: +r.estimate.toPrecision(7), low: +r.low.toPrecision(7), high: +r.high.toPrecision(7)});
const paired = (cells, a, b, names = ['onTimePct', 'ttftMean', 'totalMean', 'longTtftP95']) => Object.fromEntries(names.filter(n => cells.get(a)[n].every(v => v !== null)).map(n => [n, ci(pairedBootstrap(cells.get(a)[n], cells.get(b)[n]))]));
const P = (id, params, key = id) => ({key, id, params});
const synthetic = (kind, options = {}, server = SLOT, rest = {}) => seed => ({requests: generate({kind, seed, count: COUNT, server, ...options}), server, ...rest});

function traceRows() {
  const E = require('../engine.js'), M = require('../models.json'), file = fs.readFileSync(new URL('data/code.csv', root));
  if (sha(file) !== M.traceSHA256) throw Error('The trace has changed');
  return E.parse(file.toString()).slice(0, M.split[0] + M.split[1]); // training and validation rows only
}
const WINDOW = 252;

const EXPERIMENTS = {
  'policy-matrix': {question: 'Where does each policy win, and where does it fail?', run(seeds) {
    const policies = Object.keys(POLICIES).map(id => P(id)), rows = traceRows(), windows = Array.from({length: Math.floor(rows.length / WINDOW)}, (_, i) => i);
    const cases = Object.keys(WORKLOADS).map(kind => ({id: kind, make: synthetic(kind)}));
    cases.push({id: 'azure', seeds: windows, make: i => ({requests: fromTrace(rows.slice(i * WINDOW, (i + 1) * WINDOW), {speed: 2, predict: 13}), server: SLOT})});
    const {table, cells, runs} = grid({cases, policies, seeds}), best = {};
    for (const c of cases) { // winner per metric, and whether its lead over the runner-up is resolved
      best[c.id] = Object.fromEntries([['onTimePct', -1], ['ttftMean', 1], ['totalMean', 1], ['longTtftP95', 1], ['maxWait', 1], ...(c.id === 'deadlines' ? [['deadlinePct', -1]] : []), ...(c.id === 'tenants' ? [['jain', -1], ['steadyOnTimePct', -1]] : [])].map(([metric, sign]) => {
        const order = policies.map(p => p.key).sort((a, b) => sign * (table[c.id][a].mean[metric].estimate - table[c.id][b].mean[metric].estimate));
        const d = ci(pairedBootstrap(cells.get(`${c.id}|${order[1]}`)[metric], cells.get(`${c.id}|${order[0]}`)[metric]));
        return [metric, {order, leadOverSecond: d, resolved: d.low > 0 || d.high < 0}];
      }));
    }
    return {config: {server: normalizeServer(SLOT), count: COUNT, prediction: 'lognormal noise, sigma 0.5 (synthetic); constant 13 tokens (azure)', loads: Object.fromEntries(Object.entries(WORKLOADS).map(([k, w]) => [k, w.load])),
      azure: {rows: [0, rows.length], windows: windows.length, rowsPerWindow: WINDOW, speed: 2, split: 'train and validation'}, defaults: Object.fromEntries(Object.values(POLICIES).map(p => [p.id, Object.fromEntries(Object.entries(p.params).map(([k, v]) => [k, v.default]))]))}, runs, results: table, best};
  }},
  'load-sweep': {question: 'At what load does the order of service start to matter?', run(seeds) {
    const loads = [0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.1, 1.2], policies = [P('fifo'), P('short'), P('simple'), P('sjf'), P('guarded'), P('aging')];
    const cases = ['poisson', 'bursty'].flatMap(kind => loads.map(load => ({id: `${kind}@${load}`, make: synthetic(kind, {load})})));
    const {table, runs} = grid({cases, policies, seeds});
    return {config: {server: normalizeServer(SLOT), count: COUNT, loads}, runs, results: table};
  }},
  'prediction-value': {question: 'How accurate must a length prediction be before it beats sorting by prompt length?', run(seeds) {
    const levels = [['perfect', {kind: 'perfect'}], ...[0.25, 0.5, 0.75, 1, 1.5, 2, 3].map(sigma => ['noise ' + sigma, {kind: 'noisy', sigma}]), ['random', {kind: 'shuffled'}]], profiles = ['code', 'chat', 'inverse'], load = 0.85;
    const cases = profiles.flatMap(profile => levels.map(([level, prediction], i) => ({id: `${profile}|${level}`, policies: i ? [P('sjf'), P('guarded')] : [P('fifo'), P('short'), P('simple'), P('sjf'), P('guarded')], make: synthetic('poisson', {profile, load, prediction})})));
    const {table, cells, runs} = grid({cases, policies: [], seeds}), curve = {}, work = (x, y) => x / 12000 + y / 100;
    for (const profile of profiles) curve[profile] = levels.map(([level, prediction]) => {
      const rho = [], size = [];
      for (const seed of seeds) {
        const r = generate({kind: 'poisson', seed, count: COUNT, profile, load, server: SLOT, prediction});
        rho.push(spearman(r.map(q => q.predicted), r.map(q => q.output))); size.push(spearman(r.map(q => work(q.input, q.predicted)), r.map(q => work(q.input, q.output))));
      }
      const at = `${profile}|${level}|`, ref = `${profile}|perfect|`;
      return {level, rankCorrelationOutput: +mean(rho).toFixed(3), rankCorrelationWork: +mean(size).toFixed(3), sjfVsShort: paired(cells, ref + 'short', at + 'sjf'), guardedVsSimple: paired(cells, ref + 'simple', at + 'guarded')};
    });
    const promptOnly = Object.fromEntries(profiles.map(profile => [profile, +mean(seeds.map(seed => { const r = generate({kind: 'poisson', seed, count: COUNT, profile, load, server: SLOT}); return spearman(r.map(q => q.input), r.map(q => work(q.input, q.output))); })).toFixed(3)]));
    return {config: {server: normalizeServer(SLOT), count: COUNT, load, levels: levels.map(l => l[0])}, runs, promptLengthRankCorrelationWithWork: promptOnly, curve, results: table};
  }},
  batching: {question: 'Do conclusions from one request per worker survive continuous batching?', run(seeds) {
    const servers = {slot: SLOT, 'batch-kv48k': {model: 'batch'}, 'batch-kv-unlimited': {model: 'batch', kvTokens: 1e6}}, profiles = ['code', 'chat', 'inverse'], load = 0.9, capacity = {}, cases = [];
    for (const profile of profiles) for (const [name, server] of Object.entries(servers)) {
      // Measured in the simulator, not estimated: the completion rate when 1,500 requests are all waiting at time zero.
      const rps = mean([1, 2, 3, 4, 5].map(seed => simulate({requests: generate({kind: 'poisson', seed: 500 + seed, count: 1500, profile, rate: 1e6}).map(r => ({...r, arrival: 0})), server, record: false}).metrics.throughputRps));
      capacity[`${profile}|${name}`] = +rps.toFixed(3);
      cases.push({id: `${profile}|${name}`, make: synthetic('poisson', {profile, rate: load * rps}, server)});
    }
    // Policies are told the machine cost of a token (1.6 ms in a full batch of 16). The `wrong token cost` variants are told the pace one request sees
    // instead (25 ms), an easy mistake that an earlier version of this simulator made, to show what it costs.
    const onePace = server => { const s = normalizeServer(server); return s.model === 'batch' ? {outputRate: 1000 / (s.stepBaseMs + s.stepPerSeqMs * s.maxBatch)} : {}; };
    const policies = [...['fifo', 'short', 'simple', 'sjf', 'guarded', 'aging', 'srpt'].map(id => P(id)), ...['sjf', 'guarded', 'aging', 'srpt'].map(id => ({key: id + ', wrong token cost', id, context: onePace}))], {table, cells, runs} = grid({cases, policies, seeds});
    const sjfVsShort = Object.fromEntries(cases.map(c => [c.id, paired(cells, c.id + '|short', c.id + '|sjf')]));
    const wrongCostSjfVsShort = Object.fromEntries(cases.map(c => [c.id, paired(cells, c.id + '|short', c.id + '|sjf, wrong token cost')]));
    return {config: {servers: Object.fromEntries(Object.entries(servers).map(([k, s]) => [k, normalizeServer(s)])), count: COUNT, loadOfSaturationThroughput: load, saturationThroughputRps: capacity}, runs, sjfVsShort, wrongCostSjfVsShort, results: table};
  }},
  'overload-and-faults': {question: 'What do admission control, retries and cancellations do to each policy?', run(seeds) {
    const policies = ['fifo', 'short', 'simple', 'aging'].map(id => P(id)), gates = {unbounded: {}, 'queue 16': {maxQueue: 16}, 'queue 64': {maxQueue: 64}, 'wait 1 s': {maxWaitMs: 1000}, 'shed late': {shedLate: true}};
    const cases = Object.entries(gates).map(([name, admission]) => ({id: 'overload, ' + name, make: synthetic('overload', {}, SLOT, {admission})}));
    const faults = {none: [], 'one worker out for 20 s': [{worker: 0, at: 20000, until: 40000}], 'random crashes': {mtbfMs: 30000, mttrMs: 3000, horizonMs: 120000}};
    for (const [name, f] of Object.entries(faults)) cases.push({id: 'faults, ' + name, make: synthetic('poisson', {}, SLOT, {faults: f})});
    cases.push({id: 'cancellation storm', make: synthetic('cancel')});
    const {table, runs} = grid({cases, policies, seeds});
    return {config: {server: normalizeServer(SLOT), count: COUNT, overload: WORKLOADS.overload.load, gates, faults, faultLoad: WORKLOADS.poisson.load}, runs, results: table};
  }},
  'fairness-frontier': {question: 'How much long-request delay does each extra on-time request cost?', run(seeds) {
    const caps = [0, 1, 2, 3, 5, 8, 16, 32, 64, 1000], credits = [0.01, 0.03, 0.1, 0.3, 1, 3, 10];
    const policies = [P('fifo'), P('short'), ...caps.map(cap => P('simple', {cap}, 'cap ' + cap)), ...credits.map(credit => P('aging', {credit, usePrediction: 0}, 'credit ' + credit))];
    const cases = ['poisson', 'mix'].map(kind => ({id: kind + '@0.9', make: synthetic(kind, {load: 0.9})})), {table, runs} = grid({cases, policies, seeds}), frontier = {};
    for (const c of cases) { // not beaten by another setting on both means at once
      const at = k => [table[c.id][k].mean.onTimePct.estimate, table[c.id][k].mean.longTtftP95.estimate], keys = policies.map(p => p.key);
      frontier[c.id] = keys.filter(k => !keys.some(o => { const [a, b] = at(k), [x, y] = at(o); return x >= a && y <= b && (x > a || y < b); }));
    }
    return {config: {server: normalizeServer(SLOT), count: COUNT, load: 0.9, caps, credits, note: 'aging uses prompt length only, so both families have the same information'}, runs, frontier, results: table};
  }},
};
export const EXPERIMENT_NAMES = Object.keys(EXPERIMENTS);

// Names of experiments whose saved results are missing or were written by different code (scheduler/, sim/ or this file).
export function staleResults() {
  const now = fingerprint().sha256;
  return EXPERIMENT_NAMES.filter(name => { try { return JSON.parse(fs.readFileSync(new URL(`results/${name}.json`, import.meta.url), 'utf8')).fingerprint.sha256 !== now; } catch { return true; } });
}

export function runExperiment(name, {seeds = 24} = {}) {
  if (!Object.hasOwn(EXPERIMENTS, name)) throw new RangeError(`Unknown experiment: ${name}. Known: ${EXPERIMENT_NAMES.join(', ')}`);
  if (!Number.isInteger(seeds) || seeds < 2) throw new RangeError('--seeds must be a whole number of 2 or more');
  const list = Array.from({length: seeds}, (_, i) => 1001 + i), {config, runs, ...rest} = EXPERIMENTS[name].run(list);
  return {name, question: EXPERIMENTS[name].question, simulated: true, note: 'Simulated with assumed speeds. Not a measurement of real hardware. Intervals: 95% paired bootstrap over seeds.',
    config, seeds: list, runs, fingerprint: fingerprint(), ...rest};
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), at = args.indexOf('--seeds'), seeds = at < 0 ? 24 : Number(args.splice(at, 2)[1]);
  if (args.includes('--check-fresh')) {
    const stale = staleResults();
    console.log(stale.length ? `Stale: ${stale.join(', ')}. The code changed after these were written. Run: node research/run.mjs && node research/report.mjs` : `Fresh: all ${EXPERIMENT_NAMES.length} results match the current code.`);
    process.exit(stale.length ? 1 : 0);
  }
  for (const name of args.length ? args : EXPERIMENT_NAMES) {
    const t = performance.now(), out = runExperiment(name, {seeds}), file = new URL(`results/${name}.json`, import.meta.url);
    out.run = {node: process.version, at: new Date().toISOString(), elapsedMs: Math.round(performance.now() - t)};
    fs.mkdirSync(new URL('results/', import.meta.url), {recursive: true}); fs.writeFileSync(file, JSON.stringify(out, null, 1) + '\n');
    console.log(`${name}: ${out.runs} simulations in ${(out.run.elapsedMs / 1000).toFixed(1)} s -> research/results/${name}.json`);
  }
}
