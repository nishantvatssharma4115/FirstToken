// Does a better estimate of the output length help the scheduler? Replays the validation rows through engine.take.
//   node ml/replay.mjs            writes ml/results/scheduling.json
import {readFileSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {createFeatures} from './features.mjs';
import {loadModel} from './runtime.mjs';

const engine = createRequire(import.meta.url)('../engine.js');

// The loop of engine.replay with the estimate supplied by the caller. test/ml-replay.test.mjs holds the two equal.
// estimator: {arrive(time, input, index) -> tokens, finish(time, input, output, index)}
export function replayWith(rows, cfg, policy, estimator) {
  const lanes = Array(cfg.workers).fill(0), queue = [], result = [], origin = rows[0][0];
  let next = 0, now = 0;
  for (let n = 0; n < rows.length; n++) {
    const earliest = Math.min(...lanes), worker = lanes.indexOf(earliest);
    now = Math.max(now, earliest);
    if (!queue.length) now = Math.max(now, (rows[next][0] - origin) / cfg.speed);
    while (next < rows.length) {
      const [t, x] = rows[next], arrival = (t - origin) / cfg.speed;
      if (arrival > now) break;
      queue.push({id: next, x, arrival, passed: 0, pred: estimator.arrive(arrival, x, next)});
      next++;
    }
    const depth = queue.length, j = engine.take(queue, policy, cfg), y = rows[j.id][2];
    const first = now + 1000 * (j.x / cfg.inputRate + 1 / cfg.outputRate), finish = first + 1000 * (y - 1) / cfg.outputRate;
    lanes[worker] = finish;
    estimator.finish(finish, j.x, y, j.id);          // the feature builder holds it back until its clock reaches `finish`
    result[j.id] = {...j, worker, y, depth, start: now, wait: now - j.arrival, ttft: first - j.arrival, total: finish - j.arrival, finish};
  }
  return result;
}

export function modelEstimator(json) {
  const model = loadModel(json), features = createFeatures(json.featureVersion);
  if (model.adaptive) throw new Error('Adaptive models are not wired into the replay yet');
  return {arrive: (t, x) => model.predict(features.arrive(t, x)).p50, finish: (t, x, y) => features.finish(t, x, y)};
}
export const fixed = values => ({arrive: (t, x, id) => values[id], finish() {}});

export function rng(seed) {                         // mulberry32
  let a = seed >>> 0;
  return () => { a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
const ranks = v => { const o = v.map((x, i) => [x, i]).sort((a, b) => a[0] - b[0]), r = []; for (let i = 0; i < o.length;) { let j = i; while (j < o.length && o[j][0] === o[i][0]) j++; for (let k = i; k < j; k++) r[o[k][1]] = (i + j - 1) / 2; i = j; } return r; };
function spearman(a, b) {
  const x = ranks(a), y = ranks(b), m = (a.length - 1) / 2;
  let xy = 0, xx = 0, yy = 0;
  for (let i = 0; i < x.length; i++) { xy += (x[i] - m) * (y[i] - m); xx += (x[i] - m) ** 2; yy += (y[i] - m) ** 2; }
  return xx && yy ? xy / Math.sqrt(xx * yy) : 0;
}
// An estimator of chosen quality: a noisy view of the true log output, shrunk as a calibrated predictor would be
function noisyOracle(rows, strength, seed) {
  const z = rows.map(r => Math.log1p(r[2])), mean = z.reduce((s, v) => s + v, 0) / z.length;
  const sd = Math.sqrt(z.reduce((s, v) => s + (v - mean) ** 2, 0) / z.length), next = rng(seed);
  const normal = () => Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next());
  return z.map(v => Math.max(1, Math.expm1(mean + strength * sd * (strength * (v - mean) / sd + Math.sqrt(1 - strength ** 2) * normal()))));
}

const BLOCK = 100, REPS = 1000;                     // whole blocks of consecutive rows, as in mlops/policy.json
function interval(n, statistic, seed = 71) {
  const next = rng(seed), size = Math.ceil(n / BLOCK), reps = [];
  for (let r = 0; r < REPS; r++) {
    const index = [];
    for (let b = 0; b < size; b++) { const s = Math.floor(next() * (n - BLOCK + 1)); for (let k = 0; k < BLOCK && index.length < n; k++) index.push(s + k); }
    reps.push(statistic(index));
  }
  reps.sort((a, b) => a - b);
  return [reps[Math.floor(.025 * REPS)], reps[Math.ceil(.975 * REPS) - 1]];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const read = p => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
  const rows = engine.parse(read('data/code.csv')).slice(5291, 7055), n = rows.length;       // validation only
  const ids = ['constant-v1', 'gbdt-v2', 'mlp-v2', 'tree-v2'];
  const models = Object.fromEntries(ids.map(id => [id, JSON.parse(read(`ml/artifacts/${id}/model.json`))]));
  const ones = () => fixed(rows.map(() => 1)), truth = rows.map(r => r[2]);
  const arms = {'arrival order': ['fifo', ones], 'prompt length alone, capped': ['simple', ones], 'prompt length alone, uncapped': ['short', ones],
    ...Object.fromEntries(ids.map(id => [id, ['guarded', () => modelEstimator(models[id])]])),
    'perfect oracle, capped': ['guarded', () => fixed(truth)], 'gbdt-v2, uncapped': ['free', () => modelEstimator(models['gbdt-v2'])], 'perfect oracle, uncapped': ['free', () => fixed(truth)]};
  const conditions = [2, 4, 6, 8].flatMap(workers => [.5, 1, 2].map(speed => ({...engine.defaults, workers, speed})));
  const p95 = v => v.sort((a, b) => a - b)[Math.ceil(.95 * v.length) - 1], whole = rows.map((_, i) => i);
  const all = Object.fromEntries(Object.entries(arms).map(([name, [policy, make]]) => [name, conditions.map(cfg => replayWith(rows, cfg, policy, make()))]));
  const base = all['constant-v1'], out = {rows: n, split: 'validation', conditions: conditions.length, block: BLOCK, reps: REPS, baseline: 'constant-v1', arms: {}};
  const views = {four_workers_1x: conditions.findIndex(c => c.workers === 4 && c.speed === 1), two_workers_1x: conditions.findIndex(c => c.workers === 2 && c.speed === 1), four_workers_2x: conditions.findIndex(c => c.workers === 4 && c.speed === 2)};
  for (const [name, runs] of Object.entries(all)) {
    const gain = whole.map(i => runs.reduce((s, r, c) => s + 100 * ((r[i].ttft <= 1000) - (base[c][i].ttft <= 1000)), 0) / runs.length);
    const mean = index => index.reduce((s, i) => s + gain[i], 0) / index.length;
    const arm = out.arms[name] = {onTimeRateMean: runs.reduce((s, r, c) => s + engine.summary(r, conditions[c]).rate, 0) / runs.length,
      onTimeGainPoints: mean(whole), onTimeGainCi95: interval(n, mean), sameOrderAsBaseline: runs.every((r, c) => r.every((j, i) => j.start === base[c][i].start))};
    if (name.endsWith('uncapped')) {                 // the fair comparison for an uncapped rule is the uncapped prompt-length rule
      const plain = all['prompt length alone, uncapped'];
      const extra = whole.map(i => runs.reduce((s, r, c) => s + 100 * ((r[i].ttft <= 1000) - (plain[c][i].ttft <= 1000)), 0) / runs.length);
      const m = index => index.reduce((s, i) => s + extra[i], 0) / index.length;
      arm.againstUncappedPromptLength = {onTimeGainPoints: m(whole), onTimeGainCi95: interval(n, m)};
    }
    for (const [view, c] of Object.entries(views)) {
      const r = runs[c], b = base[c], s = engine.summary(r, conditions[c]);
      const change = pick => index => { const a = [], d = []; for (const i of index) if (pick(r[i]) !== null) { a.push(pick(r[i])); d.push(pick(b[i])); } return a.length ? 100 * (p95(a) / p95(d) - 1) : 0; };
      const long = change(j => j.x >= 4096 ? j.ttft : null), total = change(j => j.total);
      arm[view] = {onTime: s.on, onTimeRate: s.rate, longP95: s.long95, longP95ChangePct: long(whole), longP95ChangeCi95: interval(n, long),
        completionP95: s.total95, completionP95ChangePct: total(whole), completionP95ChangeCi95: interval(n, total), maxPassed: s.maxPassed};
    }
  }
  // How good would an estimator have to be? Mean on-time gain over the constant at a given rank correlation, five seeds
  out.requiredQuality = [.1, .2, .3, .5, .7, .9, 1].map(strength => {
    const runs = [1, 2, 3, 4, 5].map(seed => {
      const v = noisyOracle(rows, strength, seed);
      return {rho: spearman(v, truth), gain: conditions.reduce((s, cfg, c) => s + engine.summary(replayWith(rows, cfg, 'guarded', fixed(v)), cfg).rate - engine.summary(base[c], cfg).rate, 0) / conditions.length};
    }), gains = runs.map(r => r.gain);
    return {spearman: runs.reduce((s, r) => s + r.rho, 0) / 5, onTimeGainPoints: gains.reduce((s, v) => s + v, 0) / 5, min: Math.min(...gains), max: Math.max(...gains)};
  });
  writeFileSync(new URL('./results/scheduling.json', import.meta.url), JSON.stringify(out, null, 1) + '\n');
  const r1 = v => v.toFixed(1), ci = v => `[${v.map(x => x.toFixed(2)).join(', ')}]`;
  for (const [k, a] of Object.entries(out.arms)) console.log(k.padEnd(30), r1(a.onTimeRateMean), 'gain', a.onTimeGainPoints.toFixed(2), ci(a.onTimeGainCi95), a.sameOrderAsBaseline ? 'SAME ORDER' : '',
    ...Object.entries(a).filter(([v]) => views[v] !== undefined).map(([v, m]) => `| ${v} on ${m.onTime} long ${r1(m.longP95ChangePct)}% ${ci(m.longP95ChangeCi95)} total ${r1(m.completionP95ChangePct)}% ${ci(m.completionP95ChangeCi95)}`));
  for (const [k, a] of Object.entries(out.arms)) if (a.againstUncappedPromptLength) console.log('uncapped', k, a.againstUncappedPromptLength.onTimeGainPoints.toFixed(2), ci(a.againstUncappedPromptLength.onTimeGainCi95));
  console.log('quality', out.requiredQuality.map(q => `rho ${q.spearman.toFixed(2)}: ${q.onTimeGainPoints.toFixed(2)} (${q.min.toFixed(2)}..${q.max.toFixed(2)})`).join('; '));
}
