// Compares a candidate estimator with the champion on the validation rows, both under the same capped scheduler.
import {createRequire} from 'node:module';
import {createEstimator} from './artifacts.mjs';

const E = createRequire(import.meta.url)('../engine.js');
const LONG = 4096;                                       // same definition of a long prompt as engine.summary

// engine.replay with a replaceable estimator. Same clock, same selector (engine.take), and identical results for the
// three frozen models (test/mlops-evaluate.test.mjs). The one addition: finished requests are reported to the estimator
// in time order, so an estimator that learns online can be judged without seeing the future.
export function replayWith(rows, cfg, policy, estimator) {
  const lanes = Array(cfg.workers).fill(0), queue = [], result = [], running = [];
  let next = 0, now = 0;
  const report = until => {
    while (running.length && running[0].finish <= until) {
      const j = running.shift();
      estimator.observe(j.id, j.finish, j.y);
    }
  };
  for (let n = 0; n < rows.length; n++) {
    const earliest = Math.min(...lanes), worker = lanes.indexOf(earliest);
    now = Math.max(now, earliest);
    if (!queue.length) now = Math.max(now, (rows[next][0] - rows[0][0]) / cfg.speed);
    while (next < rows.length) {
      const arrival = (rows[next][0] - rows[0][0]) / cfg.speed, x = rows[next][1];
      if (arrival > now) break;
      report(arrival);
      const p = estimator.predict(next, arrival, x);
      queue.push({id: next++, x, arrival, passed: 0, pred: p.p50});
    }
    const depth = queue.length, j = E.take(queue, policy, cfg), y = rows[j.id][2];
    const first = now + 1000 * (j.x / cfg.inputRate + 1 / cfg.outputRate), finish = first + 1000 * (y - 1) / cfg.outputRate;
    lanes[worker] = finish;
    const r = result[j.id] = {...j, worker, y, depth, start: now, wait: now - j.arrival, ttft: first - j.arrival,
      total: finish - j.arrival, finish};
    let at = running.length;
    while (at && running[at - 1].finish > finish) at--;
    running.splice(at, 0, r);
  }
  return result;
}

export function rng(seed) {                              // mulberry32
  let a = seed >>> 0;
  return () => {
    a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

// Quantile of the rows in `order` (sorted from largest to smallest), row i counted w[i] times. Same rank rule as engine.js.
function topQuantile(order, values, w, total, q) {
  let left = total - Math.ceil(q * total) + 1;
  for (const i of order) if ((left -= w[i]) <= 0) return values[i];
  return NaN;
}
const descending = (values, keep) => {
  const ids = [];
  for (let i = 0; i < values.length; i++) if (!keep || keep[i]) ids.push(i);
  return Int32Array.from(ids.sort((a, b) => values[b] - values[a]));
};
const interval = (samples, confidence) => {
  const s = Float64Array.from(samples).sort(), tail = (1 - confidence) / 2;
  return {low: s[Math.floor(tail * (s.length - 1))], high: s[Math.ceil((1 - tail) * (s.length - 1))]};
};

export const TAILS = {
  longP95: {label: 'Long prompts, first token p95', q: .95, field: 'ttft', long: true, limit: 'maxLongP95Increase'},
  ttftP99: {label: 'All prompts, first token p99', q: .99, field: 'ttft', long: false, limit: 'maxTtftP99Increase'},
  totalP95: {label: 'All prompts, completion p95', q: .95, field: 'total', long: false, limit: 'maxTotalP95Increase'},
};

function arm(results, long, target) {
  const a = {on: Uint8Array.from(results, r => r.ttft <= target ? 1 : 0), tails: {}};
  for (const [k, t] of Object.entries(TAILS)) {
    const values = Float64Array.from(results, r => r[t.field]);
    a.tails[k] = {values, order: descending(values, t.long ? long : null)};
  }
  return a;
}

// Every number is computed from the same resampled rows for both models and all conditions, so the comparison stays paired.
function statistics(conditions, long, errors, w, n) {
  let longTotal = 0;
  for (let i = 0; i < n; i++) if (long[i]) longTotal += w[i];
  const out = {conditions: [], onTime: 0, mae: 0};
  for (const k of Object.keys(TAILS)) out[k] = 0;
  for (const c of conditions) {
    const s = {};
    let gain = 0;
    for (let i = 0; i < n; i++) gain += w[i] * (c.candidate.on[i] - c.champion.on[i]);
    s.onTime = 100 * gain / n;
    out.onTime += s.onTime / conditions.length;
    for (const [k, t] of Object.entries(TAILS)) {
      const total = t.long ? longTotal : n;
      const a = topQuantile(c.champion.tails[k].order, c.champion.tails[k].values, w, total, t.q);
      const b = topQuantile(c.candidate.tails[k].order, c.candidate.tails[k].values, w, total, t.q);
      s[k] = b / a - 1;
      out[k] += Math.log(b / a) / conditions.length;
    }
    out.conditions.push(s);
  }
  for (const k of Object.keys(TAILS)) out[k] = Math.expm1(out[k]);   // geometric mean of the ratios
  let a = 0, b = 0;
  for (let i = 0; i < n; i++) { a += w[i] * errors.champion[i]; b += w[i] * errors.candidate[i]; }
  out.mae = b / a - 1;
  return out;
}

function resample(conditions, long, errors, n, {iterations, blockRows, seed}) {
  const random = rng(seed), w = new Uint16Array(n), all = [];
  for (let it = 0; it < iterations; it++) {
    w.fill(0);
    for (let filled = 0; filled < n;) {
      const start = Math.floor(random() * n);
      for (let k = 0; k < blockRows && filled < n; k++, filled++) w[(start + k) % n]++;
    }
    all.push(statistics(conditions, long, errors, w, n));
  }
  return all;
}

const pct = (v, digits = 1) => `${v > 0 ? '+' : ''}${(100 * v).toFixed(digits)}%`;
const pts = v => `${v > 0 ? '+' : ''}${v.toFixed(2)} points`;
// low..high is the interval for the true change. "At most" checks pass only when the whole interval is inside the limit.
const atMost = (r, limit) => r.high <= limit ? 'pass' : r.low > limit ? 'fail' : 'inconclusive';
const above = (r, limit) => r.low > limit ? 'pass' : r.high <= limit ? 'fail' : 'inconclusive';

function judge(point, samples, conditions, policy) {
  const conf = policy.uncertainty.confidence, s = policy.scheduling, checks = [];
  const range = pick => interval(samples.map(pick), conf);
  const add = (id, label, unit, change, r, limit, result, sentence) =>
    checks.push({id, label, unit, change, low: r.low, high: r.high, limit, result, sentence});
  const range95 = `${Math.round(100 * conf)}% interval`;
  const words = {pass: 'within the limit', fail: 'beyond the limit', inconclusive: 'cannot be ruled safe'};

  const mae = range(x => x.mae), maeLimit = policy.accuracy.maxMaeIncrease.value, maeResult = atMost(mae, maeLimit);
  add('mae', 'Prediction error (mean absolute error)', 'ratio', point.mae, mae, maeLimit, maeResult,
    `Prediction error changed by ${pct(point.mae, 2)} (${range95} ${pct(mae.low, 2)} to ${pct(mae.high, 2)}); the limit is ${pct(maeLimit, 2)}: ${words[maeResult]}.`);

  const on = range(x => x.onTime), min = s.minOnTimeGainPoints.value, onResult = above(on, min);
  add('onTime', 'Requests with first token on time', 'points', point.onTime, on, min, onResult,
    `On-time requests changed by ${pts(point.onTime)} on average (${range95} ${pts(on.low)} to ${pts(on.high)}): ` +
    {pass: 'a gain is shown.', fail: 'there is no gain.', inconclusive: 'a gain is not shown.'}[onResult]);

  for (const [k, t] of Object.entries(TAILS)) {
    const r = range(x => x[k]), limit = s[t.limit].value, result = atMost(r, limit);
    add(k, t.label, 'ratio', point[k], r, limit, result,
      `${t.label} changed by ${pct(point[k])} on average (${range95} ${pct(r.low)} to ${pct(r.high)}); the limit is ${pct(limit)}: ${words[result]}.`);
  }

  const table = conditions.map((c, i) => {
    const metrics = {onTime: {change: point.conditions[i].onTime, ...interval(samples.map(x => x.conditions[i].onTime), conf)}};
    for (const k of Object.keys(TAILS)) metrics[k] = {change: point.conditions[i][k], ...interval(samples.map(x => x.conditions[i][k]), conf)};
    const harm = [];
    if (metrics.onTime.high < -policy.singleCondition.maxOnTimeLossPoints) harm.push('onTime');
    for (const [k, t] of Object.entries(TAILS)) if (metrics[k].low > s[t.limit].value) harm.push(k);
    return {workers: c.workers, speed: c.speed, metrics, harm};
  });
  const bad = table.filter(c => c.harm.length);
  const names = {onTime: 'on-time requests', longP95: 'long-prompt p95', ttftP99: 'first-token p99', totalP95: 'completion p95'};
  checks.push({id: 'singleCondition', label: 'Shown harm in any single condition', unit: 'conditions', change: bad.length, low: bad.length,
    high: bad.length, limit: 0, result: bad.length ? 'fail' : 'pass',
    sentence: bad.length
      ? `Harm is shown in ${bad.length} of ${table.length} conditions: ` + bad.map(c => `${c.workers} workers at ${c.speed}x (` +
        c.harm.map(k => `${names[k]} ${k === 'onTime' ? pts(c.metrics[k].change) : pct(c.metrics[k].change)}`).join(', ') + ')').join('; ') + '.'
      : `No single condition out of ${table.length} shows harm beyond the limits.`});
  const verdict = checks.some(c => c.result === 'fail') ? 'fail' : checks.some(c => c.result === 'inconclusive') ? 'inconclusive' : 'pass';
  return {verdict, checks, table};
}

export function evaluate({champion, candidate, rows, policy, estimators}) {
  const {workers, speeds} = policy.grid, n = rows.length, cfg0 = {...E.defaults, cap: policy.scheduler.cap};
  const long = Uint8Array.from(rows, r => r[1] >= LONG ? 1 : 0);
  const make = estimators ?? {champion: () => createEstimator(champion), candidate: () => createEstimator(candidate)};
  const conditions = [], summaries = [];
  let errors;
  for (const w of workers) for (const speed of speeds) {
    const cfg = {...cfg0, workers: w, speed}, run = {};
    for (const side of ['champion', 'candidate']) run[side] = replayWith(rows, cfg, policy.scheduler.policy, make[side]());
    conditions.push({workers: w, speed, champion: arm(run.champion, long, cfg.target), candidate: arm(run.candidate, long, cfg.target)});
    summaries.push({champion: E.summary(run.champion, cfg), candidate: E.summary(run.candidate, cfg)});
    if (w === E.defaults.workers && speed === E.defaults.speed) errors = Object.fromEntries(
      Object.entries(run).map(([side, r]) => [side, Float64Array.from(r, j => Math.abs(j.pred - j.y))]));
  }
  if (!errors) throw new Error('The grid must contain the reference condition (4 workers at 1x), where accuracy is measured');
  const ones = new Uint16Array(n).fill(1), point = statistics(conditions, long, errors, ones, n);
  const u = policy.uncertainty, main = judge(point, resample(conditions, long, errors, n, u), conditions, policy);
  const sensitivity = u.sensitivityBlockRows.map(blockRows => {
    const j = judge(point, resample(conditions, long, errors, n, {...u, blockRows}), conditions, policy);
    return {blockRows, verdict: j.verdict, notPassed: j.checks.filter(c => c.result !== 'pass').map(c => `${c.id}: ${c.result}`)};
  });
  const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
  const reasons = main.checks.filter(c => c.result !== 'pass').map(c => c.sentence);
  if (main.verdict === 'inconclusive')
    reasons.push('No check showed harm beyond its limit. The champion stays because a replacement has to be shown to be better and safe.');
  return {
    verdict: main.verdict,
    reasons,
    checks: main.checks,
    mae: {champion: mean(errors.champion), candidate: mean(errors.candidate)},
    rows: {name: 'val', n, long: long.reduce((a, b) => a + b, 0)},
    conditions: main.table.map((c, i) => ({...c, champion: brief(summaries[i].champion), candidate: brief(summaries[i].candidate)})),
    sensitivity,
  };
}
const brief = s => ({onTime: s.on, onTimeRate: s.rate, longP95: s.long95, ttftP99: s.p99, totalP95: s.total95, maxPassed: s.maxPassed});
