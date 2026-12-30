import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {createFeatures, traceFeatures, FEATURES} from '../ml/features.mjs';
import {FEATURE_COUNT} from '../ml/runtime.mjs';

const engine = createRequire(import.meta.url)('../engine.js');
const rows = engine.parse(readFileSync(new URL('../data/code.csv', import.meta.url), 'utf8')).slice(0, 1500);
const finishAt = engine.replay(rows, engine.defaults, 'fifo', {type: 'constant', value: 1}).map(j => j.finish + rows[0][0]);

test('f1 equals engine.history, so v1 models see the features they were trained on', () => {
  const ours = createFeatures('f1'), theirs = engine.history();
  for (const [t, x] of rows) assert.deepEqual(ours.arrive(t, x), theirs(t, x));
});

test('feature names, groups and the runtime agree', () => {
  for (const [version, {names, groups}] of Object.entries(FEATURES)) {
    assert.equal(names.length, FEATURE_COUNT[version]);
    assert.deepEqual(Object.values(groups).flat().sort((a, b) => a - b), names.map((_, i) => i));
  }
  for (const f of traceFeatures(rows, finishAt, 'f2')) assert.ok(f.length === FEATURE_COUNT.f2 && f.every(Number.isFinite));
});

// For request k, change the output of every request that has not finished when k arrives, and of k itself. A feature
// that moves has looked at something the server could not know yet.
function leaks(build) {
  const honest = build(rows, finishAt);
  let found = 0, tried = 0;
  for (let k = 40; k < rows.length; k += 7) {
    const now = rows[k][0], unknown = i => i >= k || finishAt[i] > now;
    if (!rows.slice(0, k).some((_, i) => unknown(i))) continue;
    tried++;
    const changed = rows.slice(0, k + 1).map(([t, x, y], i) => [t, x, unknown(i) ? y + 5000 : y]);
    if (build(changed, finishAt)[k].some((v, i) => v !== honest[k][i])) found++;
  }
  assert.ok(tried >= 30, 'the check needs requests that arrive while others are running, got ' + tried);
  return found;
}

test('no feature uses the output of a request that has not finished', () => {
  assert.equal(leaks((r, done) => traceFeatures(r, done, 'f2')), 0);
});

test('the leakage check catches a builder that is told outputs on arrival', () => {
  assert.ok(leaks(r => traceFeatures(r, r.map(([t]) => t), 'f2')) > 0);
});

test('an output reported early is held back until its finish time', () => {
  const f = createFeatures('f2'), done = FEATURES.f2.names.indexOf('same_done'), open = FEATURES.f2.names.indexOf('same_unfinished');
  f.arrive(0, 500);
  f.finish(900, 500, 80);                            // reported at once, finishes at 900 ms
  assert.equal(f.arrive(899, 500)[done], 0);
  const later = f.arrive(900, 500);
  assert.equal(later[done], 1);
  assert.equal(later[open], 1);                      // the second request is still running
  f.drop(500); f.drop(500);
  assert.equal(f.arrive(901, 500)[open], 0);
});
