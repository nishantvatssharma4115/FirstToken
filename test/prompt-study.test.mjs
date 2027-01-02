// The study of predicted work: how trials are dealt, what reaches the gateway, and whether the analysis finds what was put in. Made-up runs, no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {deal, lengthTrial, limitOf} from '../real/length-trials.mjs';
import {analyseValue} from '../real/length-value.mjs';
import {readLengths} from '../real/length-collect.mjs';
import {readWorkload, mean} from '../real/client.mjs';
import {readJson} from '../real/analyze.mjs';
const at = p => new URL('../' + p, import.meta.url);

test('a trial has at most one prompt of a family and half of it documents; no prompt is used twice in a condition', () => {
  const info = new Map(readWorkload('length/train').map(r => [r.id, r]));
  for (const [count, trials] of [[24, 8], [32, 6]]) for (let seed = 1; seed <= 20; seed++) {
    const all = deal({split: 'train', count, trials, seed}); assert.equal(new Set(all.flat().map(r => r.id)).size, count * trials);
    for (const t of all) { assert.equal(new Set(t.map(r => r.family)).size, count); assert.equal(t.filter(r => info.get(r.id).doc).length, count / 2); }
  }
  assert.deepEqual(deal({split: 'train', count: 24, trials: 8, seed: 5}), deal({split: 'train', count: 24, trials: 8, seed: 5}));
  assert.throws(() => deal({split: 'train', count: 32, trials: 9, seed: 1}), /not enough/);
});

test('what is sent holds prompt and limit only, never a measured length', () => {
  const t = lengthTrial({split: 'train', count: 24, trials: 8, seed: 3, trial: 0, limit: 'app', load: 1.3, cal: readJson('../research/results/real-calibration.json')});
  for (const {row} of t) assert.deepEqual(Object.keys(row).sort(), ['id', 'maxTokens', 'prompt']);
  assert.ok(t.every((x, i) => !i || x.at >= t[i - 1].at)); const row = readWorkload('length/train')[0]; assert.deepEqual(['equal', 'app', 'lot'].map(k => limitOf(row, k)), [1024, row.appLimit, row.lotLimit]);
});

// Four rules, trials with a known effect: `predicted` is exactly `gain` sooner than `capped`, and long prompts pay `harm` against fifo.
function runs({gain = 0.1, harm = 1, trials = 4, broken = null} = {}) {
  const ids = readWorkload('length/train').slice(0, 8).map(r => r.id), rules = ['fifo', 'short', 'capped', 'predicted'], out = [];
  for (let t = 0; t < trials; t++) for (const [position, policy] of rules.entries()) {
    const base = 10000 + 300 * t, level = {fifo: base, short: 0.7 * base, capped: 0.8 * base, predicted: 0.8 * base * (1 - gain)}[policy];
    out.push({key: `equal/${t}/${policy}`, condition: 'equal', trial: t, policy, position, power: 'battery', tookMs: 60000, requests: ids.map((id, i) => ({id, at: i * 100, promptTokens: i < 4 ? 50 : 800, answerTokens: 100, writeMs: 2000, finish: 'stop', state: broken === policy && i === 0 ? 'failed' : 'done', passed: 1, predicted: 90, low: 30, high: 200, predictedBy: 'model', answer: 'same' + i,
      clientFirst: i < 4 ? level : policy === 'predicted' ? base * harm : level, clientEnd: level + 2000}))});
  }
  return out;
}
const plan = {goalMs: 10000, split: 'train', count: 8, workers: 4, policies: ['fifo', 'short', 'capped', 'predicted'].map(name => ({name, label: name})), conditions: [{id: 'equal', label: 'x', limit: 'equal', trials: 4}]};

test('the analysis finds the effect that was put in, and reports who pays', () => {
  const {conditions: [c], problems} = analyseValue(plan, runs({gain: 0.1, harm: 1.2})); assert.deepEqual(problems, []);
  const s = c.against['predicted against capped'].shortFirstMeanMs; assert.ok(Math.abs(s.share + 0.1) < 1e-3 && s.high < 0 && s.trialsBelow === 4);
  assert.ok(Math.abs(c.against['predicted against fifo'].longFirstMeanMs.share - 0.2) < 1e-3); assert.ok(Math.abs(c.against['predicted against fifo'].worstMs.share - 0.2) < 1e-3);
  assert.deepEqual([c.people['predicted against fifo'].sooner, c.people['predicted against fifo'].later], [16, 16]); assert.equal(c.sameAnswers, 1);
});
test('an unfinished request, a missing rule and different requests do not pass silently', () => {
  assert.match(analyseValue(plan, runs({broken: 'predicted'})).problems.join(), /1 requests did not finish/); assert.match(analyseValue(plan, runs({trials: 3})).problems.join(), /3 of 4 planned/);
  assert.equal(analyseValue(plan, runs().filter(r => !(r.trial === 0 && r.policy === 'short'))).conditions[0].trials, 3, 'a trial counts only when it is whole');
  const r = runs(); r[1].requests[0].id = 'other'; assert.throws(() => analyseValue(plan, r), /different requests/);
});

test('the files of the study hold counts, never a prompt or an answer', () => {
  const words = readWorkload('length/train').concat(readWorkload('length/test')).map(r => r.prompt.slice(0, 40));
  for (const split of ['train', 'test']) for (const check of [false, true]) for (const r of readLengths(split, check)) for (const v of Object.values(r)) assert.ok(typeof v !== 'string' || v.length <= 30);
  for (const f of ['real/data/length-value.jsonl', 'real/data/fleet-real.jsonl', 'research/results/length-value.json']) if (fs.existsSync(at(f))) { const text = fs.readFileSync(at(f), 'utf8'); assert.ok(!words.some(w => text.includes(JSON.stringify(w).slice(1, -1))), f); }
});

const frozen = fs.existsSync(at('ml/length/frozen.json')) ? JSON.parse(fs.readFileSync(at('ml/length/frozen.json'))) : null;
if (frozen) test('the frozen model is the one that was tested and measured', () => {
  const sha = createHash('sha256').update(fs.readFileSync(at(`ml/length/artifacts/${frozen.model}/manifest.json`))).digest('hex'); assert.equal(sha, frozen.manifestSha256);
  for (const f of ['ml/length/results/test.json', 'research/results/length-value.json']) if (fs.existsSync(at(f))) { const j = JSON.parse(fs.readFileSync(at(f))); assert.equal(j.frozen?.manifestSha256 ?? j.manifestSha256, sha, f); }
});

/* ---------- what the pages say ---------- */
const say = await import('../web/app/lib/prediction.mjs');
test('the pages never turn an undecided comparison into an effect, nor a missing decision into an approval', () => {
  const c = (difference, low, high) => ({difference, low, high, share: difference / 10000, shareCi: [low / 10000, high / 10000]});
  assert.match(say.effect(c(-900, -1500, -200)), /^0\.9 s \(9\.0%\) sooner, 95% interval −15\.0% to −2\.0%$/); assert.match(say.effect(c(-900, -1900, 100)), /^no difference shown \(−9\.0%/); assert.match(say.effect(c(900, 200, 1500)), /later/);
  assert.equal(say.decision(undefined).word, 'No candidate'); assert.equal(say.decision({id: 'a', status: 'candidate'}, 'b').word, 'Not tested');
  const tested = (verdict, result) => ({id: 'a', status: 'candidate', evaluation: {verdict, checks: [{id: 'P1', result, sentence: 'x'}, {id: 'P2', result: 'pass'}]}});
  assert.equal(say.decision(tested('inconclusive', 'not shown'), 'b').word, 'Not promoted'); assert.match(say.decision(tested('pass', 'pass'), 'b').text, /person has to promote/); assert.equal(say.decision({...tested('fail', 'fail'), status: 'rejected'}, 'b').word, 'Rejected');
});
test('the exported table holds every trial and rule, and no text of a request', () => {
  const {conditions} = analyseValue(plan, runs()), csv = say.toCsv({conditions}).trim().split('\n'); assert.equal(csv.length, 1 + 4 * 4); assert.ok(csv.every(l => l.split(',').length === 9));
  const w = say.winners(conditions[0], 'predicted', 'capped'); assert.equal(w.length, 32); assert.ok(w.filter(x => !x.long).every(x => x.delta < 0));
  assert.equal(say.within([{predicted: 10, served: 20}, {predicted: 10, served: 21}, {predicted: 50, served: 10}]), 1);
});

/* ---------- faults a reviewer found ---------- */
const {judge} = await import('../mlops/length.mjs'), policy = JSON.parse(fs.readFileSync(at('mlops/length/policy.json')));
const gatesOf = c => { const g = (x, k) => ({mean: x[k].share, ci: x[k].shareCi}), f = c.against['predicted against fifo']; return {trials: c.trials, plannedTrials: c.plannedTrials, P3: {p99Ms: 0.1}, S1: g(c.against['predicted against capped'], 'firstMeanMs'), S2: g(f, 'firstMeanMs'), H1: g(f, 'longFirstMeanMs'), H2: g(f, 'worstMs'), C1: {finished: c.rules.predicted.done, finishedReference: c.rules.fifo.done, totalTime: f.tookMs.share}}; };
const verdictOf = (list, p = plan) => { const a = analyseValue(p, list); return judge({id: 'm', manifestSha256: 'h', policy, predictor: {frozen: {model: 'm', manifestSha256: 'h'}, gates: {P1: {value: 0.2, ci: [0.1, 0.3]}, P2: {value: 0.8}}}, value: {model: 'm', manifestSha256: 'h', plan: {split: 'test'}, mainCondition: 'equal', problems: a.problems, gates: gatesOf(a.conditions[0])}}); };
const good = options => runs({gain: 0.15, harm: 0.8, ...options});
test('a missing time never looks like a gain', () => {
  assert.equal(verdictOf(good()).verdict, 'pass');
  for (const who of [['predicted'], ['fifo'], ['fifo', 'short', 'capped', 'predicted']]) for (const state of ['done', 'failed']) {
    const list = good(); for (const r of list) if (who.includes(r.policy) && r.trial === 1) Object.assign(r.requests[5], {clientFirst: null, state});
    const v = verdictOf(list); assert.notEqual(v.verdict, 'pass', who + state); assert.ok(v.checks.filter(c => ['S2', 'H1', 'H2'].includes(c.id)).every(c => c.result === 'not shown'), who + state); assert.ok(v.checks.every(c => !/NaN|null/.test(c.sentence)), JSON.stringify(v.checks));
  }
});
test('a study that is not whole decides nothing', () => {
  const v = verdictOf(good({trials: 3})); assert.equal(v.verdict, 'inconclusive'); assert.match(v.reasons.join(), /3 of 4 planned trials/);
});
test('one trial has a difference and no interval', () => {
  const c = analyseValue({...plan, conditions: [{...plan.conditions[0], trials: 1}]}, runs({trials: 1})).conditions[0].against['predicted against capped'].shortFirstMeanMs; assert.ok(c.share < 0); assert.deepEqual(c.shareCi, [null, null]);
  assert.equal(verdictOf(good({trials: 1}), {...plan, conditions: [{...plan.conditions[0], trials: 1}]}).verdict, 'inconclusive');
});
test('the interval with a varying reference is right: compared with resampled trials', () => {
  const y = [9000, 14000, 8000, 12000, 10000, 15000, 7000, 11000], x = y.map((v, i) => v * (0.9 + 0.02 * (i % 3))), list = runs({trials: 8}); for (const r of list) for (const q of r.requests) q.clientFirst = (r.policy === 'fifo' ? y : x)[r.trial];
  const c = analyseValue({...plan, conditions: [{...plan.conditions[0], trials: 8}]}, list).conditions[0].against['predicted against fifo'].firstMeanMs, mid = mean(x) / mean(y) - 1;
  let s = 3; const r = () => (s = (s * 16807) % 2147483647) / 2147483647, boot = Array.from({length: 4000}, () => { const k = y.map(() => Math.floor(r() * 8)); return mean(k.map(i => x[i])) / mean(k.map(i => y[i])) - 1; }).sort((a, b) => a - b), half = (c.ratioCi[1] - c.ratioCi[0]) / 2, resampled = (boot[3900] - boot[100]) / 2;
  assert.ok(Math.abs((c.ratioCi[0] + c.ratioCi[1]) / 2 - mid) < 1e-3); assert.ok(half > resampled && half < 1.6 * resampled, `${half} ${resampled}`); assert.ok(c.ratioCi[1] - c.ratioCi[0] < c.shareCi[1] - c.shareCi[0], 'here the two rules move together');
});
