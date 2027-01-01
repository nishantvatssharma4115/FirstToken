import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const {STRATEGIES, createRouter, expectedMs} = require('../fleet/router.js');

const RATES = {inputRate: 1000, outputRate: 100};
const worker = (workerId, more) => ({workerId, places: 2, active: 0, rates: RATES, observed: null, outstandingWorkMs: 0, lastAssigned: 0, ...more});
// Reading a true length fails the test that did it.
function job(more) {
  const j = {id: 'job-1', inputTokens: 100, predictedOutput: 50, ...more};
  for (const k of ['output', 'outputTokens', 'y']) Object.defineProperty(j, k, {enumerable: true, get() { throw new Error(`the router read ${k}`); }});
  return j;
}
// Chooses n times and, like the registry, remembers who was used last.
function run(router, list, n, j = job()) {
  const picks = [];
  for (let i = 1; i <= n; i++) { const {worker: id} = router.choose(list, j); picks.push(id); list.find(c => c.workerId === id).lastAssigned = i; }
  return picks;
}

test('the five strategies, with least_work as the default', () => {
  assert.deepEqual([...STRATEGIES].sort(), ['least_outstanding', 'least_work', 'power_of_two', 'round_robin', 'weighted_round_robin']);
  assert.equal(createRouter().strategy, 'least_work');
  for (const s of ['random', undefined, null, 'toString']) assert.throws(() => createRouter().set(s), e => e.status === 400 && e.code === 'invalid_strategy');
  assert.throws(() => createRouter({strategy: 'x'}), e => e.code === 'invalid_strategy');
});

test('round_robin goes in a circle, also when a worker is missing for a while', () => {
  const router = createRouter({strategy: 'round_robin'}), all = [worker('a'), worker('b'), worker('c')];
  assert.deepEqual(run(router, all, 4), ['a', 'b', 'c', 'a']);
  assert.equal(router.choose([all[0], all[2]], job()).worker, 'c');
  assert.deepEqual(run(router, all, 2), ['a', 'b']);
});

test('weighted_round_robin shares by places and spreads the shares', () => {
  const picks = run(createRouter({strategy: 'weighted_round_robin'}), [worker('a', {places: 3}), worker('b', {places: 1})], 40);
  for (let i = 0; i < 40; i += 4) assert.equal(picks.slice(i, i + 4).filter(id => id === 'a').length, 3, 'each round of four');
  const even = run(createRouter({strategy: 'weighted_round_robin'}), [worker('a'), worker('b')], 10);
  for (let i = 0; i < 10; i += 2) assert.notEqual(even[i], even[i + 1]);
});

test('least_outstanding compares the share of places in use, not the number', () => {
  const {worker: id, why} = createRouter({strategy: 'least_outstanding'}).choose([worker('a', {places: 2, active: 1}), worker('b', {places: 8, active: 2})], job());
  assert.equal(id, 'b');
  assert.deepEqual(why.values, {a: 0.5, b: 0.25});
});

test('least_work weighs the speed of a worker against the work it has', () => {
  const router = createRouter(), fast = worker('fast', {rates: {inputRate: 1000, outputRate: 100}}), slow = worker('slow', {rates: {inputRate: 1000, outputRate: 50}});
  const long = job({inputTokens: 0, predictedOutput: 100});
  assert.deepEqual(router.choose([slow, fast], long).why.values, {fast: 1000, slow: 2000});
  assert.equal(router.choose([slow, fast], long).worker, 'fast');
  fast.outstandingWorkMs = 3000; // shared by two places: 1,500 + 1,000 is later than 2,000
  assert.equal(router.choose([slow, fast], long).worker, 'slow');
  fast.observed = {inputRate: null, outputRate: 400}; // what was measured counts more than what was promised
  assert.equal(router.choose([slow, fast], long).worker, 'fast');
});

test('least_work: a worker that does not know its speed counts as average, and nothing becomes NaN', () => {
  const router = createRouter(), odd = [null, undefined, {}, {inputRate: 0, outputRate: -1}, {inputRate: NaN, outputRate: Infinity}, {inputRate: '9'}];
  for (const rates of odd) {
    const {worker: id, why} = router.choose([worker('a', {lastAssigned: 5}), worker('b', {rates, observed: rates, lastAssigned: 2})], job());
    assert.equal(why.values.a, why.values.b);
    assert.equal(id, 'b', 'a tie, so the one that was used longest ago');
    assert.ok(Number.isFinite(router.choose([worker('a', {rates})], job()).why.values.a));
  }
  for (const j of [undefined, {}, {inputTokens: NaN, predictedOutput: null}, job({predictedOutput: undefined})]) assert.ok(Number.isFinite(router.choose([worker('a'), worker('b')], j).why.values.a));
});

test('an expected length is never longer than the limit of the answer', () => {
  const ms = more => Math.round(expectedMs(worker('a'), job(more)));
  assert.equal(ms({predictedOutput: 50}), 100 + 500);
  assert.equal(ms({predictedOutput: 50, maxTokens: 10}), 100 + 100);
  assert.equal(ms({predictedOutput: undefined}), 100 + 130, 'without a prediction: the usual length, 13');
});

test('power_of_two looks at two of them and takes the less loaded', () => {
  const list = [0, 1, 2, 3, 4].map(i => worker('w' + i, {places: 10, active: i})), router = createRouter({strategy: 'power_of_two', seed: 7}), seen = new Set();
  for (let i = 0; i < 300; i++) {
    const {worker: id, why} = router.choose(list, job()), ids = Object.keys(why.values);
    assert.equal(ids.length, 2); assert.equal(why.considered, 5);
    assert.equal(id, ids.sort()[0], 'here the lower name has the lower load');
    seen.add(ids.join());
  }
  assert.equal(seen.size, 10, 'every pair comes up');
  assert.equal(router.choose(list.slice(3), job()).worker, 'w3');
});

test('the same seed gives the same choices, whatever the order of the candidates', () => {
  for (const strategy of STRATEGIES) {
    const make = () => ['a', 'b', 'c', 'd'].map((id, i) => worker(id, {places: 1 + i, active: i % 2, outstandingWorkMs: 100 * (i % 3)}));
    const one = run(createRouter({strategy, seed: 3}), make(), 50), two = run(createRouter({strategy, seed: 3}), make().reverse(), 50);
    assert.deepEqual(one, two, strategy);
  }
  const big = () => Array.from({length: 9}, (_, i) => worker('w' + i));
  assert.notDeepEqual(run(createRouter({strategy: 'power_of_two', seed: 1}), big(), 30), run(createRouter({strategy: 'power_of_two', seed: 2}), big(), 30));
});

test('a tie goes to the worker that was used longest ago, then to the first name', () => {
  for (const strategy of ['least_outstanding', 'least_work', 'weighted_round_robin', 'power_of_two']) {
    assert.equal(createRouter({strategy}).choose([worker('a', {lastAssigned: 9}), worker('b', {lastAssigned: 4})], job()).worker, 'b', strategy);
    assert.equal(createRouter({strategy}).choose([worker('b'), worker('a')], job()).worker, 'a', strategy);
  }
});

test('why: strategy, number considered, who was left out, and a number for each', () => {
  const list = Object.defineProperty([worker('a')], 'excluded', {value: {busy: 2, model: 1}});
  for (const strategy of STRATEGIES) {
    const {why} = createRouter({strategy}).choose(list, job());
    assert.deepEqual([why.strategy, why.considered, why.excluded], [strategy, 1, {busy: 2, model: 1}]);
    assert.ok(Number.isFinite(why.values.a));
    assert.deepEqual(JSON.parse(JSON.stringify(why)), why, 'it goes into an event');
  }
  assert.deepEqual(createRouter().choose([], job()), {worker: null, why: {strategy: 'least_work', considered: 0, excluded: {}, values: {}}});
});

test('candidates are not changed, and the strategy can be changed while running', () => {
  const list = Object.freeze([Object.freeze(worker('b')), Object.freeze(worker('a'))]), router = createRouter();
  for (const s of STRATEGIES) { assert.equal(router.set(s), s); assert.equal(router.strategy, s); assert.equal(router.choose(list, job()).why.strategy, s); }
  assert.deepEqual(list.map(c => c.workerId), ['b', 'a']);
});
