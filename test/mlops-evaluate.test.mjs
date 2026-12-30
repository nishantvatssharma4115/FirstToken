import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import {createEstimator, loadTrace} from '../mlops/artifacts.mjs';
import {evaluate, replayWith} from '../mlops/evaluate.mjs';

const require = createRequire(import.meta.url), E = require('../engine.js'), M = require('../models.json');
const read = id => JSON.parse(fs.readFileSync(new URL(`../ml/artifacts/${id}/model.json`, import.meta.url)));
const policy = JSON.parse(fs.readFileSync(new URL('../mlops/policy.json', import.meta.url)));
const quick = {...policy, uncertainty: {...policy.uncertainty, iterations: 300, sensitivityBlockRows: [50]}};
const trace = loadTrace(), rows = trace.val;
// A made-up estimator for these tests only: a rule instead of a trained model.
const rule = fn => () => ({predict: (id, arrival, x) => ({p50: fn(x, id)}), observe() {}});

test('the replay is identical to engine.replay for all three original models', () => {
  for (const name of ['constant', 'tree', 'mlp']) for (const [workers, speed] of [[1, 1], [4, 1], [2, 2], [8, .5]]) {
    const cfg = {...E.defaults, workers, speed};
    assert.deepEqual(replayWith(rows, cfg, 'guarded', createEstimator(read(name + '-v1'))), E.replay(rows, cfg, 'guarded', M.models[name]));
  }
});

test('the evaluation can only reach training and validation rows', () => {
  assert.deepEqual(Object.keys(trace).sort(), ['count', 'sha256', 'split', 'train', 'val']);
  assert.deepEqual([trace.train.length, trace.val.length, trace.count], [5291, 1764, 8819]);
  const all = E.parse(fs.readFileSync(new URL('../data/code.csv', import.meta.url), 'utf8'));
  assert.deepEqual(trace.val, all.slice(5291, 7055));
});

test('an estimator learns an output length only after that request has finished', () => {
  // Outputs are delivered just before the next prediction, so they are compared with that request's arrival.
  const cfg = {...E.defaults, workers: 2}, known = new Map(), arrivals = [];
  const result = replayWith(rows.slice(0, 300), cfg, 'guarded', {
    predict(id, arrival) { arrivals[id] = {arrival, known: new Set(known.keys())}; return {p50: 13}; },
    observe(id, finish, y) { known.set(id, {finish, y}); },
  });
  assert(known.size > 200);
  for (const [id, k] of known) assert.deepEqual([k.finish, k.y], [result[id].finish, result[id].y]);
  for (const a of arrivals)
    assert.deepEqual([...a.known].sort((x, y) => x - y), result.filter(j => j.finish <= a.arrival).map(j => j.id));
});

test('a candidate that repeats the champion does not pass: it brings no gain', () => {
  const r = evaluate({rows, policy: quick, champion: read('constant-v1'), candidate: read('constant-v1')});
  assert.equal(r.verdict, 'fail');
  const c = Object.fromEntries(r.checks.map(x => [x.id, x]));
  assert.equal(c.onTime.result, 'fail');
  assert.deepEqual([c.onTime.change, c.onTime.low, c.onTime.high, c.mae.change, c.longP95.change], [0, 0, 0, 0, 0]);
  assert.equal(c.singleCondition.result, 'pass');
});

test('a rule that serves large prompts first is rejected for the harm it does', () => {
  const r = evaluate({rows, policy: quick, estimators: {champion: rule(() => 13), candidate: rule(x => Math.max(1, 4096 - x))}});
  assert.equal(r.verdict, 'fail');
  assert(r.checks.find(c => c.id === 'onTime').high < 0, 'the loss of on-time requests is shown, not only estimated');
  assert(r.conditions.some(c => c.harm.length), 'at least one condition shows harm');
  assert.match(r.reasons.join(' '), /Harm is shown in \d+ of 12 conditions/);
});

test('knowing the true output length in advance is recognised as an improvement', () => {
  // An upper bound for tests, impossible in practice: the rule looks the answer up.
  const oracle = evaluate({rows, policy: quick, estimators: {champion: rule(() => 13), candidate: rule((x, id) => rows[id][2])}});
  const c = Object.fromEntries(oracle.checks.map(x => [x.id, x]));
  assert.equal(c.mae.change, -1);
  assert.equal(c.mae.result, 'pass');
  assert(c.onTime.change > 0);
});

test('evaluation is deterministic and the interval contains the measured change', () => {
  const go = () => evaluate({rows, policy: quick, champion: read('constant-v1'), candidate: read('mlp-v1')});
  const a = go();
  assert.deepEqual(a, go());
  for (const c of a.checks) assert(c.low <= c.change && c.change <= c.high, `${c.id}: ${c.low} ${c.change} ${c.high}`);
  assert.equal(a.conditions.length, 12);
  assert.equal(a.rows.long, rows.filter(r => r[1] >= 4096).length);
});

test('every threshold in the policy states its reason', () => {
  for (const k of ['rows', 'scheduler', 'grid', 'uncertainty', 'singleCondition', 'inconclusive', 'drift']) assert(policy[k].reason.length > 40, k);
  for (const group of ['accuracy', 'scheduling']) for (const [k, v] of Object.entries(policy[group])) assert(v.reason.length > 40 && Number.isFinite(v.value), k);
});
