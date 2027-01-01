// The experiment with the real model is only worth something if its own code is right. No model is needed here.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {schedule, makeTrial, estimator, runOnce, onlyOne, trialJournal} from '../real/run.mjs';
import {analyse, pairedInterval, jain, aloneFrom, unevenTrials} from '../real/analyze.mjs';
import {serverFrom, simulateRun, agreement} from '../real/simulate.mjs';
import {leastSquares} from '../real/client.mjs';
import {facts} from '../real/lengths.mjs';
import {watchPauses} from '../real/system.mjs';
import {startFakeLlama} from '../testing/fake-llama.mjs';
const require = createRequire(import.meta.url), {createGateway} = require('../gateway.js'), {createLlamaWorker} = require('../llama-worker.js');

const rule = (name, policy = name, params = {}) => ({name, label: name, policy, params});
const RULES = [rule('fifo'), rule('short'), rule('capped', 'simple', {cap: 3}), rule('aging', 'aging', {credit: 0.2, usePrediction: 0})];
const cal = {workers: 1, alone: {overheadMs: 50, readMsPerToken: 2, writeMsPerToken: 20, meanServiceMs: 4000}, answers: {byShape: {SS: 10, SL: 250, LS: 10, LL: 250}}};
const near = (a, b, tolerance) => assert.ok(Math.abs(a - b) <= tolerance, `${a} is not within ${tolerance} of ${b}`);

test('every trial runs every rule once, and over four trials each rule takes every place and follows every other rule once', () => {
  const steps = schedule({seed: 1, policies: RULES, conditions: [{id: 'a', trials: 8}, {id: 'b', trials: 4, policies: ['fifo', 'short']}]});
  assert.equal(steps.length, 8 * 4 + 4 * 2); assert.equal(new Set(steps.map(s => s.key)).size, steps.length);
  assert.ok(steps.every((s, i) => i === 0 || s.trial >= steps[i - 1].trial), 'whole trials first');
  const a = steps.filter(s => s.condition === 'a');
  for (const r of RULES) assert.deepEqual([0, 1, 2, 3].map(p => a.filter(s => s.policy === r && s.position === p).length), [2, 2, 2, 2]);
  const follows = a.filter(s => s.position > 0).map(s => a.find(x => x.trial === s.trial && x.position === s.position - 1).policy.name + '>' + s.policy.name);
  assert.equal(new Set(follows).size, 12);
  assert.equal(new Set(a.filter(s => s.trial === 3).map(s => s.seed)).size, 1, 'one seed for all rules of a trial');
});

test('a trial is reproducible, balanced over the four shapes, and asks for the stated amount of work', () => {
  const o = {workload: 'evaluation', count: 24, seed: 5, load: 1.3, estimate: estimator(cal)}, a = makeTrial(o), b = makeTrial(o);
  assert.deepEqual(a, b); assert.notDeepEqual(a, makeTrial({...o, seed: 6}));
  for (const s of ['SS', 'SL', 'LS', 'LL']) assert.equal(a.filter(x => x.row.shape === s).length, 6);
  assert.equal(new Set(a.map(x => x.row.id)).size, 24); assert.equal(a[0].at, 0);
  near(a.reduce((s, x) => s + o.estimate(x.row), 0) / a.at(-1).at, 1.3, 1e-9);
  near(makeTrial({...o, workers: 4}).at(-1).at, a.at(-1).at / 4, 1e-6);
  assert.ok(makeTrial({...o, pattern: 'burst'}).at(-1).at < 500);
});

test('interval, fairness index and least squares agree with values worked out by hand', () => {
  const i = pairedInterval([1, 2, 3, 4]); assert.equal(i.difference, 2.5); near(i.high - 2.5, 3.182 * 1.29099 / 2, 1e-3); // sd 1.29099, n 4, t(3) 3.182
  assert.equal(pairedInterval([5]).low, null);
  assert.equal(jain([1, 1, 1]), 1); near(jain([1, 0]), 0.5, 1e-12);
  const [a, b, c] = leastSquares([[1, 2], [2, 1], [3, 5], [4, 0]], [1, 2, 3, 4].map((x, k) => 7 + 2 * x - 3 * [2, 1, 5, 0][k])); near(a, 7, 1e-9); near(b, 2, 1e-9); near(c, -3, 1e-9);
});

const run = (policy, trial, first, extra = {}) => ({key: `c/${trial}/${policy}`, condition: 'c', trial, policy, position: 0, power: 'mains', lowPowerMode: false, tookMs: 9000, machine: {}, ...extra,
  requests: first.map((f, i) => ({id: 'p' + i, at: i * 10, state: f === null ? 'failed' : 'done', promptTokens: i ? 100 : 1000, answerTokens: 10, writeMs: 200, clientFirst: f ?? undefined, clientEnd: f === null ? 50 : f + 200, answer: 'x', passed: 0, order: i + 1}))});
const plan = {goalMs: 1000, workers: 1, policies: RULES.slice(0, 2), conditions: [{id: 'c', label: 'c', trials: 3}]};
test('the analysis pairs trials, names what is missing, and calls an unclear result undecided', () => {
  const runs = [[1000, 900], [1100, 800], [900, 1000]].flatMap(([a, b], t) => [run('fifo', t, [500, 2 * a - 500]), run('short', t, [600, 2 * b - 600])]);
  const r = analyse(plan, runs, {alone: aloneFrom(cal.alone)}), v = r.conditions[0].versusFifo.short;
  near(v.firstMeanMs.difference, -100, 1e-9); assert.equal(v.verdict, 'undecided'); near(v.longFirstMeanMs.difference, 100, 1e-9); assert.deepEqual(r.problems, []);
  assert.equal(r.sameAnswers.share, 1); assert.equal(v.better + v.worse + v.same, 6);
  const partial = analyse(plan, runs.slice(0, 5)); assert.equal(partial.conditions[0].trials, 2); assert.match(partial.problems.join(), /2 of 3 planned/);
  const other = structuredClone(runs); other[5].lowPowerMode = true; other[3].requests[0].id = 'other';
  assert.match(analyse(plan, other).problems.join(), /different requests.*power states/);
});
test('a trial in which the machine was much slower for one rule is named', () => {
  const at = (policy, trial, ms) => ({condition: 'c', trial, policy, requests: [30, 40, 50].map(n => ({answerTokens: n, writeMs: n * ms}))});
  const u = unevenTrials([at('fifo', 0, 20), at('short', 0, 24), at('fifo', 1, 20), at('short', 1, 26)]);
  assert.deepEqual(u, [{key: 'c/1', ratio: 1.3, msPerToken: {fifo: 20, short: 26}}]);
});
test('a request that never showed text stays in the denominator and makes the trial suspicious', () => {
  const r = analyse({...plan, conditions: [{id: 'c', label: 'c', trials: 1}]}, [run('fifo', 0, [500, 700]), run('short', 0, [500, null])]);
  assert.equal(r.conditions[0].policies.short.onTimeRate, 0.5); assert.equal(r.conditions[0].policies.short.refused, 1); assert.match(r.problems.join(), /did not finish the same number/);
});

test('the calibrated simulator reproduces a service time by hand, alone and shared', () => {
  const one = serverFrom(cal, 1), [r] = simulateRun([{at: 0, promptTokens: 100, answerTokens: 11}], 'fifo', {}, one);
  near(r.ttft, 50 + 200, 1e-6); near(r.total, 250 + 200, 1e-6);
  const two = serverFrom({...cal, workers: 2, shared: {stepBaseMs: 15, stepPerSeqMs: 5}}, 2), [a] = simulateRun([{at: 0, promptTokens: 100, answerTokens: 11}], 'fifo', {}, two); near(a.total, 450, 1e-6);
  assert.equal(agreement({a: 1, b: 2, c: 3}, {a: 10, b: 20, c: 30}), 1); assert.equal(agreement({a: 1, b: 2}, {a: 2, b: 1}), -1);
});

test('the runner sends real prompts through the gateway, hides the labels, and records every time', async () => {
  const fake = await startFakeLlama({slots: 2, readMsPerToken: 0.02, tokenMs: 8}), worker = createLlamaWorker({baseUrl: fake.url, rates: {inputRate: 500, outputRate: 50}}); await worker.health();
  const gw = createGateway({port: 0, worker, workers: 2, maxQueue: 100}), port = await gw.listen();
  try {
    const trial = makeTrial({workload: 'development', count: 8, seed: 3, pattern: 'burst'});
    for (const p of [RULES[0], RULES[3]]) {
      const {rows} = await runOnce({port, trial, policy: p.policy, params: p.params, workers: 2});
      assert.deepEqual(rows.map(r => r.id), trial.map(t => t.row.id));
      for (const r of rows) {
        assert.equal(r.state, 'done'); assert.equal(r.readTokens, r.promptTokens); assert.equal(r.finish, 'stop'); assert.match(r.answer, /^[0-9a-f]{12}$/);
        assert.ok(r.wait <= r.reading && r.reading <= r.first && r.first <= r.last && r.last <= r.released, JSON.stringify(r)); assert.ok(r.clientFirst >= r.first - r.received - 1 && r.clientFirst <= r.clientEnd);
      }
      assert.deepEqual(rows.map(r => r.order).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8]);
    }
    assert.equal(fake.state.waiting.length, 0); assert.equal(fake.state.peak, 2);
    const allowed = ['messages', 'stream', 'stream_options', 'max_tokens', 'temperature', 'seed', 'cache_prompt', 'return_progress', 'timings_per_token'];
    for (const b of fake.state.bodies) assert.deepEqual(Object.keys(b).filter(k => !allowed.includes(k)), []);
    assert.ok(!JSON.stringify(gw.queue.state()).includes(trial[0].row.prompt.slice(0, 40)), 'no prompt text in the state');
  } finally { await gw.close(); await fake.close(); }
});

test('a computer that slept during a run is noticed, once', async () => {
  const p = watchPauses({every: 10, limit: 100}), wait = ms => new Promise(r => setTimeout(r, ms));
  await wait(40); assert.equal(p.longest(), 0);
  for (const end = performance.now() + 200; performance.now() < end;); // nothing runs, as when the lid is closed
  await wait(20); assert.ok(p.longest() >= 150); assert.equal(p.longest(), 0); p.stop();
});

test('facts about a prompt come from its text alone', () => {
  const f = facts('What is 364 divided by 14? Answer with the number.'); assert.equal(f.brief, 1); assert.equal(f.targetWords, 0);
  assert.equal(facts('Write an explanation of about 200 words on tides.').targetWords, 200);
});

test('only one measurement runs at a time, and a lock whose program is gone is taken over', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-lock-')), file = path.join(dir, 'sub', 'measuring');
  try {
    const free = onlyOne(file); assert.throws(() => onlyOne(file), /another measurement is running \(process \d+\)/);
    free(); assert.equal(fs.existsSync(file), false);
    fs.writeFileSync(file, '99999999'); onlyOne(file)(); // no process has this number
    fs.writeFileSync(file, ''); onlyOne(file)(); assert.equal(fs.existsSync(file), false);
  } finally { fs.rmSync(dir, {recursive: true}); }
});

test('a finished run is on the disk at once, and a trial that was cut off is set aside, without its torn last line', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-journal-')), file = path.join(dir, 'x.jsonl'), read = f => fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8') : null;
  try {
    const j = trialJournal(file); j.add({key: 'a/0/fifo'}); assert.match(read('x.open.jsonl'), /a\/0\/fifo/); assert.equal(read('x.jsonl'), null);
    j.add({key: 'a/0/short'}); assert.equal(j.keep(), 2); assert.equal(read('x.jsonl').trim().split('\n').length, 2); assert.equal(read('x.open.jsonl'), null);
    j.add({key: 'a/1/fifo'}); fs.appendFileSync(path.join(dir, 'x.open.jsonl'), '{"key":"a/1/sh'); // the power went out here
    assert.equal(trialJournal(file).setAside(), 1); assert.deepEqual(read('x.set-aside.jsonl').trim().split('\n').map(l => JSON.parse(l).key), ['a/1/fifo']);
    assert.equal(read('x.jsonl').trim().split('\n').length, 2); assert.equal(j.setAside(), 0);
  } finally { fs.rmSync(dir, {recursive: true}); }
});
