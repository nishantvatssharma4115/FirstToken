// Turns the raw runs of real/run.mjs into the tables of the report. Reads only, computes, and says how sure it is.
//
//   node real/analyze.mjs --plan real/plans/NAME.json [--save] [--out NAME]
//
// The unit of repetition is the TRIAL (one draw of prompts and arrival times, run once under every rule), not the request: requests
// in one queue delay each other, so they are not independent. Every comparison is the mean of the per-trial differences, with a 95%
// Student t interval over trials.
import fs from 'node:fs';
import {parseArgs} from 'node:util';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {mean, median, sd, round, readWorkload, save} from './client.mjs';

// 97.5% points of Student's t for 1 to 30 degrees of freedom.
const T = [12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.160, 2.145, 2.131, 2.120, 2.110, 2.101, 2.093, 2.086, 2.080, 2.074, 2.069, 2.064, 2.060, 2.056, 2.052, 2.048, 2.045, 2.042];
export function pairedInterval(differences) {
  const d = differences.filter(Number.isFinite), m = mean(d);
  if (d.length < 2) return {difference: m, low: null, high: null, trials: d.length};
  const half = (T[d.length - 2] ?? 1.96) * sd(d) / Math.sqrt(d.length);
  return {difference: m, low: m - half, high: m + half, trials: d.length};
}
export const jain = a => a.length ? a.reduce((s, v) => s + v, 0) ** 2 / (a.length * a.reduce((s, v) => s + v * v, 0)) : null;
const quantile = (a, q) => a.length ? a.slice().sort((x, y) => x - y)[Math.ceil(q * a.length) - 1] : null;
export const isLong = r => r.promptTokens >= 400; // between the short prompts (all below 200) and the long ones (all above 600)

// Time to first visible text as the client saw it. A request that never showed any text has none: it is left out of the averages of
// times, but stays in the denominator of "on time", and the number of such requests is reported next to every average.
export function runMetrics(run, {goalMs, alone}) {
  const all = run.requests, seen = all.filter(r => Number.isFinite(r.clientFirst)), done = all.filter(r => r.state === 'done'), first = rs => rs.map(r => r.clientFirst);
  return {requests: all.length, done: done.length, firstMeanMs: mean(first(seen)), firstMedianMs: median(first(seen)), worstMs: Math.max(...first(seen)),
    onTimeRate: seen.filter(r => r.clientFirst <= goalMs).length / all.length, longFirstMeanMs: mean(first(seen.filter(isLong))), shortFirstMeanMs: mean(first(seen.filter(r => !isLong(r)))),
    totalMeanMs: mean(done.map(r => r.clientEnd)), maxPassed: Math.max(0, ...all.map(r => r.passed ?? 0)), tookMs: run.tookMs, answerTokens: done.reduce((s, r) => s + r.answerTokens, 0),
    jain: alone ? jain(done.map(r => Math.min(1, alone(r) / r.clientEnd))) : null, slowdownMean: alone ? mean(done.map(r => r.clientEnd / alone(r))) : null};
}
const COMPARED = ['firstMeanMs', 'firstMedianMs', 'longFirstMeanMs', 'shortFirstMeanMs', 'worstMs', 'totalMeanMs', 'onTimeRate', 'jain', 'answerTokens', 'tookMs'];

// shared: how much longer a request takes when all workers are busy than alone (1 with one worker). Load is work against what the machine can finish.
export function analyse(plan, runs, {alone, shared = 1, calibratedOn = null, categories = {}} = {}) {
  const problems = [];
  for (const r of runs) { const odd = r.requests.filter(q => q.state === 'done' && Number.isFinite(q.readTokens) && q.readTokens !== q.promptTokens).length; if (odd) problems.push(`${r.key}: the size the rule saw was not the size the model read, for ${odd} requests`); }
  const conditions = plan.conditions.map(c => {
    const names = plan.policies.map(p => p.name).filter(n => !c.policies || c.policies.includes(n));
    const mine = runs.filter(r => r.condition === c.id), trials = [...new Set(mine.map(r => r.trial))].sort((a, b) => a - b).filter(t => names.every(n => mine.some(r => r.trial === t && r.policy === n)));
    if (trials.length < c.trials) problems.push(`${c.id}: ${trials.length} of ${c.trials} planned trials are complete`);
    if (!trials.length) return null;
    const at = (t, n) => mine.find(r => r.trial === t && r.policy === n), m = Object.fromEntries(names.map(n => [n, trials.map(t => runMetrics(at(t, n), {goalMs: plan.goalMs, alone}))]));
    for (const t of trials) for (const n of names) { // the comparison is only fair if both rules got the same prompts at the same moments
      const a = at(t, 'fifo').requests, b = at(t, n).requests;
      if (a.length !== b.length || a.some((r, i) => r.id !== b[i].id)) problems.push(`${c.id}/${t}/${n}: different requests`);
      const late = Math.max(...a.map((r, i) => Math.abs(r.at - b[i].at))); if (late > 100) problems.push(`${c.id}/${t}/${n}: a request was sent ${Math.round(late)} ms apart from its twin`);
    }
    for (const t of trials) if (new Set(names.map(n => at(t, n).requests.filter(r => r.state === 'done').length)).size > 1) problems.push(`${c.id}/${t}: the rules did not finish the same number of requests, so averages of times are not comparable`);
    const loads = alone ? trials.map(t => { const q = at(t, 'fifo').requests, last = Math.max(...q.map(r => r.at)); return q.reduce((s, r) => s + (r.state === 'done' ? alone(r) * shared : 0), 0) / plan.workers / last; }) : [];
    const policies = Object.fromEntries(names.map(n => {
      const all = trials.flatMap(t => at(t, n).requests), avg = k => mean(m[n].map(x => x[k])), firsts = all.map(r => r.clientFirst).filter(Number.isFinite);
      return [n, {label: plan.policies.find(p => p.name === n).label, requests: all.length, done: all.filter(r => r.state === 'done').length, refused: all.filter(r => r.state !== 'done').length,
        firstMeanMs: avg('firstMeanMs'), firstMedianMs: avg('firstMedianMs'), firstP90Ms: quantile(firsts, 0.9), worstMs: avg('worstMs'), onTimeRate: avg('onTimeRate'), longFirstMeanMs: avg('longFirstMeanMs'), shortFirstMeanMs: avg('shortFirstMeanMs'),
        totalMeanMs: avg('totalMeanMs'), maxPassed: Math.max(...m[n].map(x => x.maxPassed)), jain: avg('jain'), slowdownMean: avg('slowdownMean'), answerTokens: avg('answerTokens'), tookMs: avg('tookMs'), perTrialFirstMeanMs: m[n].map(x => round(x.firstMeanMs, 0)), perTrialWorstMs: m[n].map(x => round(x.worstMs, 0))}];
    }));
    const versusFifo = Object.fromEntries(names.filter(n => n !== 'fifo').map(n => {
      const v = Object.fromEntries(COMPARED.map(k => { const i = pairedInterval(trials.map((_, j) => m[n][j][k] === null || m.fifo[j][k] === null ? NaN : m[n][j][k] - m.fifo[j][k])); return [k, {...i, percent: 100 * i.difference / mean(m.fifo.map(x => x[k]))}]; }));
      const pairs = trials.flatMap(t => at(t, n).requests.map((r, i) => r.clientFirst - at(t, 'fifo').requests[i].clientFirst)).filter(Number.isFinite);
      const f = v.firstMeanMs, margin = 0.1 * mean(m.fifo.map(x => x.firstMeanMs)), verdict = f.low === null ? 'undecided' : f.high < 0 ? 'sooner' : f.low > 0 ? 'later' : f.low > -margin && f.high < margin ? 'no difference that matters' : 'undecided';
      return [n, {...v, verdict, better: pairs.filter(d => d < -50).length, worse: pairs.filter(d => d > 50).length, same: pairs.filter(d => Math.abs(d) <= 50).length, trialsWithSoonerMean: trials.filter((_, j) => m[n][j].firstMeanMs < m.fifo[j].firstMeanMs).length}];
    }));
    const t = trials[0], example = {trial: t, note: 'the first trial, not a chosen one', runs: Object.fromEntries(names.map(n => [n, at(t, n).requests.map(r => ({id: r.id, category: categories[r.id], promptTokens: r.promptTokens, answerTokens: r.answerTokens, at: r.at, wait: r.wait, first: r.clientFirst, end: r.clientEnd, order: r.order, passed: r.passed, state: r.state}))]))};
    const machine = mine.map(r => r.machine), swaps = machine.map(x => x.swapMB).filter(Boolean);
    return {id: c.id, label: c.label, load: c.load ?? null, loadReached: loads.length && c.pattern !== 'burst' ? {mean: mean(loads), lowest: Math.min(...loads), highest: Math.max(...loads)} : null, pattern: c.pattern ?? 'poisson', trials: trials.length, requestsPerRun: at(t, 'fifo').requests.length, policies, versusFifo,
      machine: {gpuPercent: mean(machine.map(x => x.gpu).filter(Number.isFinite)), cpuCores: mean(machine.map(x => x.cpu).filter(Number.isFinite)), memoryFreeMinPercent: Math.min(...machine.map(x => x.memoryFreeMin).filter(Number.isFinite)), largestSwapChangeMB: swaps.length ? Math.max(...swaps.map(([a, b]) => Math.abs(b - a))) : null}, example};
  }).filter(Boolean);
  const states = new Set(runs.map(r => `${r.power}, low power mode ${r.lowPowerMode ? 'on' : 'off'}`)); if (states.size > 1) problems.push('runs were made in different power states: ' + [...states].join(' / '));
  if (calibratedOn && runs.some(r => r.power !== calibratedOn)) problems.push(`the speeds were calibrated on ${calibratedOn} power, the runs were made on ${[...new Set(runs.map(r => r.power))].join(' and ')}. This touches load, slowdown and the simulator, not the comparison of rules`);
  // Did the machine change while the experiment ran? Writing speed by rule and by place in the trial should be flat.
  // Only conditions that ran every rule: under light load fewer answers share the machine, and only two rules ran there.
  const everyRule = runs.filter(r => !plan.conditions.find(c => c.id === r.condition)?.policies), pace = rs => median(rs.flatMap(r => r.requests.filter(q => q.answerTokens > 20).map(q => q.writeMs / q.answerTokens))), by = k => Object.fromEntries([...new Set(everyRule.map(r => r[k]))].sort().map(v => [v, pace(everyRule.filter(r => r[k] === v))]));
  const drift = {what: 'median ms per written token, pauses while other prompts are read included, in the conditions that ran every rule', byPolicy: by('policy'), byPosition: by('position')};
  // Do the rules get the same answers? If not, a difference in answer length could look like an effect of the rule.
  let same = 0, pairs = 0, lengths = [];
  for (const r of runs.filter(x => x.policy !== 'fifo')) { const f = runs.find(x => x.condition === r.condition && x.trial === r.trial && x.policy === 'fifo'); f?.requests.forEach((a, i) => { const b = r.requests[i]; if (a.state === 'done' && b?.state === 'done') { pairs++; if (a.answer === b.answer) same++; lengths.push(b.answerTokens - a.answerTokens); } }); }
  return {conditions, problems, drift, sameAnswers: {share: pairs ? same / pairs : null, pairs, meanLengthDifference: mean(lengths), note: 'Share of requests whose answer was identical, character by character, to the one under arrival order.'}};
}
// A trial in which the machine was much slower for one rule than for another, whatever the reason. Part of it can be the rule itself: writing
// pauses while another prompt is read, and the order decides when that happens. So "uneven" does not prove interference from outside. The limit of 25% was fixed before any result was seen.
export function unevenTrials(runs, limit = 1.25) {
  const pace = r => median(r.requests.filter(q => q.answerTokens > 20).map(q => q.writeMs / q.answerTokens)), trials = Map.groupBy(runs, r => r.condition + '/' + r.trial);
  return [...trials].map(([key, rs]) => { const p = rs.map(pace); return {key, ratio: round(Math.max(...p) / Math.min(...p), 3), msPerToken: Object.fromEntries(rs.map((r, i) => [r.policy, round(p[i], 1)]))}; }).filter(x => x.ratio > limit);
}
const tidy = v => typeof v === 'number' ? round(v, Math.abs(v) < 10 ? 3 : 1) : Array.isArray(v) ? v.map(tidy) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, tidy(x)])) : v;
export const readRuns = name => fs.readFileSync(new URL(`data/${name}.jsonl`, import.meta.url), 'utf8').trim().split('\n').map(l => JSON.parse(l));
export const readJson = p => JSON.parse(fs.readFileSync(new URL(p, import.meta.url), 'utf8'));
// Time a request needs with the machine to itself, from the calibration. The denominator of "slowdown".
export const aloneFrom = c => r => c.overheadMs + r.promptTokens * c.readMsPerToken + (r.answerTokens - 1) * c.writeMsPerToken;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const {values: args} = parseArgs({options: {plan: {type: 'string'}, save: {type: 'boolean', default: false}, out: {type: 'string', default: 'real-policies'}}});
  const plan = JSON.parse(fs.readFileSync(args.plan, 'utf8')), runs = readRuns(plan.name), planHash = createHash('sha256').update(JSON.stringify(plan)).digest('hex').slice(0, 12);
  if (runs.some(r => r.planHash !== planHash)) throw new Error('these runs were made with a different plan');
  const cal = readJson('../research/results/real-calibration.json'), how = {alone: aloneFrom(cal.alone), shared: cal.workers > 1 && plan.workers > 1 ? cal.shared.meanServiceMs / cal.alone.meanServiceMs : 1, calibratedOn: cal.environment.power};
  const a = analyse(plan, runs, {...how, categories: Object.fromEntries(readWorkload(plan.workload).map(r => [r.id, r.category]))});
  const uneven = unevenTrials(runs), skip = new Set(uneven.map(x => x.key)), even = analyse(plan, runs.filter(r => !skip.has(r.condition + '/' + r.trial)), how);
  a.sensitivity = {what: 'The same comparison without trials in which the machine wrote more than 25% slower for one rule than for another', uneven, conditions: even.conditions.map(c => ({id: c.id, trials: c.trials, versusFifo: Object.fromEntries(Object.entries(c.versusFifo).map(([n, v]) => [n, {firstMeanMs: v.firstMeanMs, longFirstMeanMs: v.longFirstMeanMs, verdict: v.verdict}]))}))};
  for (const c of a.conditions) for (const [n, v] of Object.entries(c.versusFifo)) { const e = a.sensitivity.conditions.find(x => x.id === c.id)?.versusFifo[n]; v.conclusion = e && e.verdict === v.verdict ? v.verdict : 'undecided'; }
  for (const c of a.conditions) {
    console.log(`\n${c.label}: ${c.trials} trials of ${c.requestsPerRun} requests`);
    console.table(Object.fromEntries(Object.entries(c.policies).map(([n, p]) => [n, {'first text s': round(p.firstMeanMs / 1000), 'long prompts': round(p.longFirstMeanMs / 1000), 'short prompts': round(p.shortFirstMeanMs / 1000), 'worst': round(p.worstMs / 1000), 'on time %': round(100 * p.onTimeRate, 1), passed: p.maxPassed, jain: round(p.jain, 3), 'took s': round(p.tookMs / 1000, 1), done: `${p.done}/${p.requests}`}])));
    for (const [n, v] of Object.entries(c.versusFifo)) console.log(`${n.padEnd(8)} first text ${round(v.firstMeanMs.difference / 1000)} s (${round(v.firstMeanMs.low / 1000)} to ${round(v.firstMeanMs.high / 1000)}), long prompts ${round(v.longFirstMeanMs.difference / 1000)} s (${round(v.longFirstMeanMs.low / 1000)} to ${round(v.longFirstMeanMs.high / 1000)}), sooner ${v.better}, later ${v.worse}`);
  }
  console.log('\nsame answers', a.sameAnswers, 'problems', a.problems);
  if (args.save) save(args.out, tidy({kind: 'real model', what: 'Scheduling rules compared on real answers from a local language model', environment: {...runs[0].environment, power: [...new Set(runs.map(r => r.power))].join(' and ')}, runsByPower: Object.fromEntries([...Map.groupBy(runs, r => r.power)].map(([k, v]) => [k, v.length])), workload: {name: plan.workload, version: runs[0].corpus, sha256: readJson('../workloads/manifest.json').splits[plan.workload].sha256}, planHash, workers: plan.workers, goalMs: plan.goalMs, longPromptTokens: 400, ...a}));
}
