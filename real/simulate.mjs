// Does the simulator, calibrated on other prompts, predict what the real model did?
//
//   node real/simulate.mjs --plan real/plans/NAME.json [--save FILE]    compares every measured run with its simulation
//   node real/simulate.mjs --tune                                       chooses the credit of the aging rule on the DEVELOPMENT prompts
//
// The simulator gets the measured arrival times, prompt sizes and ANSWER LENGTHS. A real scheduler never knows the last one, and the
// simulated rules do not see it either; it is needed to know how long the simulated machine is busy. So this tests the model of the
// machine and the queue, not a prediction of what the language model will write.
import {parseArgs} from 'node:util';
import {fileURLToPath} from 'node:url';
import fs from 'node:fs';
import {simulate} from '../sim/index.mjs';
import {mean, median, round, rng, shuffle, readWorkload, save} from './client.mjs';
import {readRuns, readJson, isLong, pairedInterval} from './analyze.mjs';
import {makeTrial, estimator} from './run.mjs';

// The simulator charges one writing step before the first token. The calibration measured everything up to the first text together,
// so the rest of the overhead is expressed as extra prompt tokens. It is the same for every request and never changes an order.
export function serverFrom(cal, workers) {
  const a = cal.alone, read = 1000 / a.readMsPerToken;
  const extra = step => Math.max(0, (a.overheadMs - step) / a.readMsPerToken);
  if (workers === 1) return {server: {model: 'slot', workers: 1, inputRate: read, outputRate: 1000 / a.writeMsPerToken}, extra: extra(a.writeMsPerToken)};
  const {stepBaseMs, stepPerSeqMs} = cal.shared;
  return {server: {model: 'batch', workers: 1, maxBatch: workers, kvTokens: 1e9, prefillRate: read, stepBaseMs, stepPerSeqMs}, extra: extra(stepBaseMs + stepPerSeqMs)};
}
export function simulateRun(requests, policy, params, {server, extra}) {
  const rows = requests.map((r, i) => ({id: i, arrival: Math.max(0, r.at), input: Math.max(1, Math.round(r.promptTokens + extra)), output: Math.max(1, Math.round(r.answerTokens))}));
  const {results} = simulate({requests: rows, policy: {id: policy, params}, server: {...server, target: 1000}, seed: 1});
  return requests.map((_, i) => results.find(x => x.id === i));
}
const rank = o => Object.keys(o).sort((a, b) => o[a] - o[b]);
// Kendall's tau over the pairs of rules: 1 same order, -1 opposite order.
export function agreement(a, b) { const k = Object.keys(a); let s = 0, n = 0; for (let i = 0; i < k.length; i++) for (let j = i + 1; j < k.length; j++) { n++; s += Math.sign((a[k[i]] - a[k[j]]) * (b[k[i]] - b[k[j]])); } return n ? s / n : null; }

const {values: args} = process.argv[1] === fileURLToPath(import.meta.url) ? parseArgs({options: {plan: {type: 'string'}, tune: {type: 'boolean', default: false}, save: {type: 'string'}}}) : {values: {}};
if (args.tune) {
  // Answer lengths of development prompts are not measured: they are drawn from the calibration prompts of the same length class.
  const cal = readJson('../research/results/real-calibration.json'), machine = serverFrom(cal, cal.workers), lengths = cal.lengths, rows = [];
  for (const credit of [0.02, 0.05, 0.1, 0.2, 0.3, 0.5, 0.75, 1, 2]) {
    const out = [];
    for (let seed = 1; seed <= 40; seed++) for (const load of [0.9, 1.3]) {
      const r = rng(seed), trial = makeTrial({workload: 'development', count: 24, seed, load, estimate: estimator(cal), workers: cal.workers});
      const requests = trial.map(({at, row}) => { const long = row.prompt.length > 1500, pool = lengths.filter(x => x[0] === long); return {at, promptTokens: Math.round(row.prompt.length / 4) + 30, answerTokens: Math.min(row.maxTokens, pool[Math.floor(r() * pool.length)][1])}; });
      const res = simulateRun(requests, 'aging', {credit, usePrediction: 0}, machine), base = simulateRun(requests, 'fifo', {}, machine);
      out.push({first: mean(res.map(x => x.ttft)), worst: Math.max(...res.map(x => x.ttft)), fifo: mean(base.map(x => x.ttft)), fifoWorst: Math.max(...base.map(x => x.ttft))});
    }
    rows.push({credit, 'mean first text s': round(mean(out.map(x => x.first)) / 1000), 'worst s': round(mean(out.map(x => x.worst)) / 1000), 'fifo mean': round(mean(out.map(x => x.fifo)) / 1000), 'fifo worst': round(mean(out.map(x => x.fifoWorst)) / 1000)});
  }
  console.table(rows);
  if (Math.max(...rows.map(r => r['mean first text s'])) - Math.min(...rows.map(r => r['mean first text s'])) < 0.05) throw new Error('the credit makes no difference here, so nothing can be chosen: is there a queue at all?');
  // The rule for choosing, written before looking: the smallest credit whose longest wait is at most 25% above that of arrival order.
  console.log('chosen credit:', rows.find(r => r['worst s'] <= 1.25 * r['fifo worst'])?.credit ?? 'none qualifies');
} else if (args.plan) {
  const plan = JSON.parse(fs.readFileSync(args.plan, 'utf8')), cal = readJson('../research/results/real-calibration.json'), machine = serverFrom(cal, plan.workers), category = Object.fromEntries(readWorkload(plan.workload).map(r => [r.id, r.category]));
  const original = {server: {model: 'slot', workers: plan.workers, inputRate: 12000, outputRate: 100}, extra: 0}, pairs = [];
  for (const run of readRuns(plan.name)) {
    if (run.requests.some(r => r.state !== 'done')) { console.log(`${run.key} left out: not every request finished, so its answer lengths are unknown`); continue; }
    const p = plan.policies.find(x => x.name === run.policy), s = simulateRun(run.requests, p.policy, p.params, machine), o = simulateRun(run.requests, p.policy, p.params, original);
    const order = s.map((x, i) => [x.start, i]).sort((a, b) => a[0] - b[0]).map(([, i]) => i), rankOf = []; order.forEach((i, n) => { rankOf[i] = n + 1; });
    run.requests.forEach((r, i) => pairs.push({power: run.power, condition: run.condition, trial: run.trial, policy: run.policy, category: category[r.id], long: isLong(r), sameOrder: r.order === null ? null : Math.abs(rankOf[i] - r.order + Math.min(...run.requests.map(x => x.order)) - 1) < 0.5,
      first: r.clientFirst, simFirst: s[i].ttft, originalFirst: o[i].ttft, wait: r.wait, simWait: s[i].wait, end: r.clientEnd, simEnd: s[i].total}));
  }
  const errors = (list, a = 'first', b = 'simFirst') => { const d = list.map(x => x[b] - x[a]); return {n: d.length, meanAbsoluteMs: round(mean(d.map(Math.abs)), 0), rmseMs: round(Math.sqrt(mean(d.map(x => x * x))), 0), biasMs: round(mean(d), 0), measuredMeanMs: round(mean(list.map(x => x[a])), 0), percent: round(100 * mean(d.map(Math.abs)) / mean(list.map(x => x[a])), 1)}; };
  const group = k => Object.fromEntries([...new Set(pairs.map(x => x[k]))].sort().map(v => [v, errors(pairs.filter(x => x[k] === v))]));
  const conditions = plan.conditions.filter(c => pairs.some(x => x.condition === c.id)).map(c => {
    const rules = plan.policies.filter(p => !c.policies || c.policies.includes(p.name)), of = k => Object.fromEntries(rules.map(p => [p.name, round(mean(pairs.filter(x => x.condition === c.id && x.policy === p.name).map(x => x[k])), 0)])), m = of('first'), s = of('simFirst'), o = of('originalFirst');
    return {id: c.id, label: c.label, policies: Object.fromEntries(rules.map(p => [p.name, {label: p.label, measuredFirstMs: m[p.name], simulatedFirstMs: s[p.name], originalSimulationFirstMs: o[p.name]}])), rankMeasured: rank(m), rankSimulated: rank(s), rankOriginal: rank(o), agreement: agreement(m, s), agreementOriginal: agreement(m, o)};
  });
  const report = {kind: 'real model', what: 'Simulated against measured time to the first text', workload: plan.workload, calibratedOn: 'calibration', workers: plan.workers, conditions,
    errors: {...errors(pairs), wait: errors(pairs, 'wait', 'simWait'), finished: errors(pairs, 'end', 'simEnd'), original: errors(pairs, 'first', 'originalFirst'), sameOrderShare: round(mean(pairs.filter(x => x.sameOrder !== null).map(x => +x.sameOrder)), 3), byCondition: group('condition'), byPolicy: group('policy'), byCategory: group('category')},
    meansByPower: [...new Set(pairs.map(x => x.power))].flatMap(power => conditions.map(c => { const g = pairs.filter(x => x.power === power && x.condition === c.id), a = mean(g.map(x => x.first)), b = mean(g.map(x => x.simFirst)); return g.length ? {power, condition: c.id, requests: g.length, measuredFirstMs: round(a, 0), simulatedFirstMs: round(b, 0), percent: round(100 * (b / a - 1), 1)} : null; })).filter(Boolean),
    note: 'The simulator was given the measured answer lengths, because it has to know how long the machine is busy. The simulated rules did not see them.'};
  // The criterion of the protocol: the same ranking wherever the measured difference is clear, and every mean within 15%.
  const cells = conditions.flatMap(c => Object.entries(c.policies).map(([name, p]) => ({condition: c.id, policy: name, percent: round(100 * (p.simulatedFirstMs / p.measuredFirstMs - 1), 1), original: round(100 * (p.originalSimulationFirstMs / p.measuredFirstMs - 1), 1)})));
  const worst = cells.reduce((a, b) => Math.abs(b.percent) > Math.abs(a.percent) ? b : a), clear = [];
  for (const c of conditions) for (const a of Object.keys(c.policies)) for (const b of Object.keys(c.policies)) {
    if (a >= b) continue;
    const per = name => plan.conditions.find(x => x.id === c.id) && [...new Set(pairs.filter(x => x.condition === c.id).map(x => x.trial))].map(t => { const g = pairs.filter(x => x.condition === c.id && x.trial === t && x.policy === name); return g.length ? mean(g.map(x => x.first)) : NaN; });
    const A = per(a), B = per(b), i = pairedInterval(A.map((v, k) => v - B[k]));
    if (i.low !== null && (i.low > 0 || i.high < 0)) clear.push({condition: c.id, pair: [a, b], sameDirection: Math.sign(i.difference) === Math.sign(c.policies[a].simulatedFirstMs - c.policies[b].simulatedFirstMs), sameDirectionOriginal: Math.sign(i.difference) === Math.sign(c.policies[a].originalSimulationFirstMs - c.policies[b].originalSimulationFirstMs)});
  }
  report.criterion = {what: 'Written before measuring: every mean within 15%, and the same ranking wherever the measured difference between two rules is clear', cells, largestErrorPercent: worst, allWithin15: cells.every(c => Math.abs(c.percent) <= 15), clearPairs: clear.length, clearPairsInTheRightOrder: clear.filter(x => x.sameDirection).length, clearPairsInTheRightOrderOriginal: clear.filter(x => x.sameDirectionOriginal).length};
  report.criterion.met = report.criterion.allWithin15 && clear.every(x => x.sameDirection);
  for (const c of conditions) { console.log(c.label, 'measured', c.rankMeasured.join(' < '), '| simulated', c.rankSimulated.join(' < '), '| tau', c.agreement); console.table(c.policies); }
  console.log(report.criterion); console.log(report.errors); if (args.save) save(args.save, report);
}
