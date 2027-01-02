// Is ordering by predicted work worth it? Turns the raw runs of the study of predicted work into one file for the gates, the report and the pages.
//   node real/length-value.mjs --plan real/plans/length-value.json [--save]
// The unit is the trial. Every number here is measured with the real model, except those under `simulated`. Thresholds: mlops/length/policy.json.
import fs from 'node:fs';
import {parseArgs} from 'node:util';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {mean, median, round, save, readWorkload} from './client.mjs';
import {pairedInterval, unevenTrials, isLong, readRuns, readJson} from './analyze.mjs';
import {serverFrom} from './simulate.mjs';
import {simulate} from '../sim/index.mjs';

const LONG_ANSWER = 300; // tokens, served. Only for describing who gains
// A mean that is missing one value is missing. Nothing is ever calculated with null, which JavaScript would take for 0.
const first = rs => rs.length && rs.every(r => Number.isFinite(r.clientFirst)) ? mean(rs.map(r => r.clientFirst)) : NaN;
export const MEASURES = {firstMeanMs: r => first(r.requests), firstMedianMs: r => median(r.requests.map(q => q.clientFirst)), longFirstMeanMs: r => first(r.requests.filter(isLong)), shortFirstMeanMs: r => first(r.requests.filter(q => !isLong(q))),
  longAnswerFirstMeanMs: r => first(r.requests.filter(q => q.answerTokens >= LONG_ANSWER)), shortAnswerFirstMeanMs: r => first(r.requests.filter(q => q.answerTokens < LONG_ANSWER)), worstMs: r => Math.max(...r.requests.map(q => q.clientFirst ?? NaN)), totalMeanMs: r => r.requests.every(q => Number.isFinite(q.clientEnd)) ? mean(r.requests.map(q => q.clientEnd)) : NaN, tookMs: r => r.tookMs};
const NONE = {difference: null, low: null, high: null, share: null, shareCi: [null, null], ratioCi: [null, null], trialsBelow: null};
// share: the difference divided by the mean of the reference, which is taken as fixed. ratioCi: the same with the reference varying too (delta method).
const compare = (trials, at, a, b) => Object.fromEntries(Object.entries(MEASURES).map(([k, f]) => { const x = trials.map(t => f(at(t, a))), y = trials.map(t => f(at(t, b))); if (![...x, ...y].every(Number.isFinite)) return [k, NONE]; const i = pairedInterval(x.map((v, j) => v - y[j])), base = mean(y); if (i.low === null) return [k, {...NONE, difference: round(i.difference, 0), share: round(i.difference / base, 4)}]; return [k, {difference: round(i.difference, 0), low: round(i.low, 0), high: round(i.high, 0), share: round(i.difference / base, 4), shareCi: [round(i.low / base, 4), round(i.high / base, 4)], ratioCi: (w => [round((i.difference - w) / base, 4), round((i.difference + w) / base, 4)])((v => (v.high - v.low) / 2)(pairedInterval(x.map((v, j) => v - y[j] * mean(x) / base)))), trialsBelow: x.filter((v, j) => v < y[j]).length}]; }));

export function analyseValue(plan, runs) {
  const problems = [], rules = plan.policies.map(p => p.name), uneven = unevenTrials(runs);
  const conditions = plan.conditions.map(c => {
    const mine = runs.filter(r => r.condition === c.id), at = (t, n) => mine.find(r => r.trial === t && r.policy === n), trials = [...new Set(mine.map(r => r.trial))].sort((a, b) => a - b).filter(t => rules.every(n => at(t, n)));
    if (!trials.length) { problems.push(`${c.id}: no complete trial`); return null; } if (trials.length < c.trials) problems.push(`${c.id}: ${trials.length} of ${c.trials} planned trials`);
    for (const t of trials) for (const n of rules) {
      const a = at(t, 'fifo').requests, b = at(t, n).requests; if (a.length !== b.length || a.some((r, i) => r.id !== b[i].id)) throw new Error(`${c.id}/${t}/${n}: different requests`);
      const late = Math.max(...a.map((r, i) => Math.abs(r.at - b[i].at))); if (late > 100) problems.push(`${c.id}/${t}/${n}: a request was sent ${Math.round(late)} ms apart from its twin`);
      const open = b.filter(r => r.state !== 'done').length; if (open) problems.push(`${c.id}/${t}/${n}: ${open} requests did not finish`);
      const silent = b.filter(r => r.state === 'done' && !Number.isFinite(r.clientFirst)).length; if (silent) problems.push(`${c.id}/${t}/${n}: ${silent} finished requests showed no text`);
      if (n === 'predicted' && at(t, n).prediction?.pausedBecause) problems.push(`${c.id}/${t}: the predictor was paused (${at(t, n).prediction.pausedBecause})`);
    }
    const all = n => trials.flatMap(t => at(t, n).requests), table = Object.fromEntries(rules.map(n => [n, {label: plan.policies.find(p => p.name === n).label, requests: all(n).length, done: all(n).filter(r => r.state === 'done').length, ...Object.fromEntries(Object.entries(MEASURES).map(([k, f]) => [k, round(mean(trials.map(t => f(at(t, n)))), 0)])), onTimeRate: round(all(n).filter(r => r.clientFirst <= plan.goalMs).length / all(n).length, 3), maxPassed: Math.max(...all(n).map(r => r.passed ?? 0))}]));
    const against = {'predicted against capped': compare(trials, at, 'predicted', 'capped'), 'predicted against fifo': compare(trials, at, 'predicted', 'fifo'), 'predicted against short': compare(trials, at, 'predicted', 'short'), 'capped against fifo': compare(trials, at, 'capped', 'fifo'), 'short against fifo': compare(trials, at, 'short', 'fifo')};
    const family = Object.fromEntries(readWorkload('length/' + plan.split).map(r => [r.id, r.family]));
    const requests = trials.flatMap(t => at(t, 'predicted').requests.map((r, i) => ({id: r.id, family: family[r.id], trial: t, input: r.promptTokens, served: r.answerTokens, cut: r.finish === 'length', predicted: round(r.predicted, 0), low: round(r.low, 0), high: round(r.high, 0), by: r.predictedBy, first: Object.fromEntries(rules.map(n => [n, round(at(t, n).requests[i].clientFirst, 0)]))})));
    const people = (a, b) => { const d = requests.map(r => r.first[a] - r.first[b]); return {sooner: d.filter(v => v < -250).length, later: d.filter(v => v > 250).length, same: d.filter(v => Math.abs(v) <= 250).length, mostSoonerMs: Math.min(...d), mostLaterMs: Math.max(...d)}; };
    const even = trials.filter(t => !uneven.some(u => u.key === `${c.id}/${t}`));
    const answers = rules.filter(n => n !== 'fifo').flatMap(n => trials.flatMap(t => at(t, n).requests.map((r, i) => r.answer === at(t, 'fifo').requests[i].answer)));
    return {id: c.id, label: c.label, limit: c.limit, load: c.load ?? null, pattern: c.pattern ?? 'poisson', trials: trials.length, plannedTrials: c.trials, requestsPerRun: plan.count, rules: table, against, people: {'predicted against capped': people('predicted', 'capped'), 'predicted against fifo': people('predicted', 'fifo')},
      withoutUneven: even.length >= 2 && even.length < trials.length ? {trials: even.length, 'predicted against capped': compare(even, at, 'predicted', 'capped').firstMeanMs, 'predicted against fifo': compare(even, at, 'predicted', 'fifo').firstMeanMs} : null, sameAnswers: round(answers.filter(Boolean).length / answers.length, 3),
      perTrial: trials.map(t => ({trial: t, power: [...new Set(rules.map(n => at(t, n).power))].join(' and '), uneven: uneven.find(u => u.key === `${c.id}/${t}`)?.ratio ?? null, order: rules.slice().sort((a, b) => at(t, a).position - at(t, b).position), rules: Object.fromEntries(rules.map(n => [n, Object.fromEntries(['firstMeanMs', 'longFirstMeanMs', 'worstMs', 'tookMs'].map(k => [k, round(MEASURES[k](at(t, n)), 0)]))]))})), requests};
  }).filter(Boolean);
  return {conditions, uneven, problems};
}
// The same trials in the calibrated simulator, with the measured answer lengths and the predictions the gateway made.
function simulated(plan, runs) {
  const cal = readJson('../research/results/real-calibration.json'), machine = serverFrom(cal, plan.workers), out = {};
  for (const c of plan.conditions) for (const p of plan.policies) {
    const v = runs.filter(r => r.condition === c.id && r.policy === p.name).map(run => { const guesses = runs.find(r => r.condition === c.id && r.trial === run.trial && r.policy === 'predicted')?.requests; const {results} = simulate({requests: run.requests.map((r, i) => ({id: i, arrival: Math.max(0, r.at), input: Math.round(r.promptTokens + machine.extra), output: r.answerTokens, ...(p.name === 'predicted' ? {predicted: guesses[i].predicted} : {})})), policy: {id: p.policy, params: p.params}, server: {...machine.server, target: 1000}, seed: 1}); return mean(results.map(r => r.ttft)); });
    if (v.length) (out[c.id] ??= {})[p.name] = round(mean(v), 0);
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const {values: args} = parseArgs({options: {plan: {type: 'string'}, save: {type: 'boolean', default: false}}}), plan = JSON.parse(fs.readFileSync(args.plan, 'utf8')), runs = readRuns(plan.name), planHash = createHash('sha256').update(JSON.stringify(plan)).digest('hex').slice(0, 12);
  if (runs.some(r => r.planHash !== planHash)) throw new Error('these runs were made with a different plan');
  const a = analyseValue(plan, runs), main = a.conditions.find(c => c.id === 'equal'), manifest = fs.readFileSync(new URL(`../ml/length/artifacts/${plan.lengthModel}/manifest.json`, import.meta.url)), test = readJson('../ml/length/results/test.json'), cv = readJson('../ml/length/results/selection.json'), cost = readJson('../ml/length/results/cost.json'), g = (x, k) => ({mean: x[k].share, ci: x[k].shareCi, ciWithVaryingReference: x[k].ratioCi});
  if (cost.manifestSha256 !== createHash('sha256').update(manifest).digest('hex')) throw new Error('the cost was measured with another model: node ml/length/cost.mjs');
  const gates = main && {trials: main.trials, plannedTrials: main.plannedTrials, P3: {p99Ms: cost.p99Ms}, S1: g(main.against['predicted against capped'], 'firstMeanMs'), S2: g(main.against['predicted against fifo'], 'firstMeanMs'), H1: g(main.against['predicted against fifo'], 'longFirstMeanMs'), H2: g(main.against['predicted against fifo'], 'worstMs'), C1: {finished: main.rules.predicted.done, finishedReference: main.rules.fifo.done, totalTime: main.against['predicted against fifo'].tookMs.share}};
  const prediction = {test: test.data, families: test.families, crossValidationOnTraining: {pairOrder: cv.byLimit.equal, chosen: cv.chosen, neuralNetwork: cv.neuralNetwork}, limits: Object.fromEntries(Object.entries(test.byLimit).map(([k, v]) => [k, {coverage80: v.coverage80, rows: Object.entries(v.table).map(([name, r]) => ({name, ...r}))}])), limitShift: cv.limitShift, gates: test.gates, cost};
  const out = {kind: 'real model', what: 'Ordering by predicted work against three rules that do not predict', model: plan.lengthModel, manifestSha256: createHash('sha256').update(manifest).digest('hex'), plan, planHash, environment: runs[0].environment, runs: runs.length, requests: runs.reduce((s, r) => s + r.requests.length, 0), runsByPower: Object.fromEntries([...Map.groupBy(runs, r => r.power)].map(([k, v]) => [k, v.length])),
    mainCondition: 'equal', gates, prediction, ...a, simulated: {note: 'Calculated, not measured. This simulator missed its own criterion of 15% in Session 1 and decides nothing here.', firstMeanMs: simulated(plan, runs)}, caution: 'One laptop, one model, prompts written for this study by language models. The equal and the app condition use the same prompts and are not independent.'};
  for (const c of a.conditions) { console.log(`\n${c.label}: ${c.trials} trials of ${c.requestsPerRun}`); console.table(Object.fromEntries(Object.entries(c.rules).map(([n, r]) => [n, {first: r.firstMeanMs, long: r.longFirstMeanMs, short: r.shortFirstMeanMs, 'long answers': r.longAnswerFirstMeanMs, worst: r.worstMs, took: r.tookMs, done: r.done, passed: r.maxPassed}]))); for (const [k, v] of Object.entries(c.against)) console.log(k.padEnd(28), ['firstMeanMs', 'longFirstMeanMs', 'worstMs', 'tookMs'].map(m => `${m} ${v[m].difference} [${v[m].low}, ${v[m].high}] ${round(100 * v[m].share, 1)}%`).join(' | ')); console.log(c.people, 'same answers', c.sameAnswers, 'without uneven', JSON.stringify(c.withoutUneven)); }
  console.log('simulated', out.simulated.firstMeanMs, '\ngates', JSON.stringify(gates), '\nproblems', a.problems, '\nuneven', a.uneven.map(u => `${u.key} ${u.ratio}`));
  // Saved only when it is whole. Looking after every trial and stopping when it looks good would not be the study that was planned.
  const missing = plan.conditions.filter(c => a.conditions.find(x => x.id === c.id)?.trials !== c.trials).map(c => c.id);
  if (args.save && missing.includes('equal')) throw new Error('not saved: the main condition is not complete');
  if (args.save) save('length-value', out);
}
