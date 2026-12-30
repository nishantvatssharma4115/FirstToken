import test from 'node:test';
import assert from 'node:assert/strict';
import {advise, calibrate, characterize, fromJobs, MIN_REQUESTS} from '../advisor/index.mjs';

const server = {workers: 1, inputRate: 4000, outputRate: 40};
// One huge request, then a crowd of tiny ones: the case where arrival order hurts most.
const convoy = Array.from({length: 60}, (_, i) => ({id: 'r' + i, arrival: i * 150, input: i % 15 === 0 ? 9000 : 80, output: 4}));

test('says nothing until there is enough evidence', () => {
  const a = advise(convoy.slice(0, MIN_REQUESTS - 1), {server});
  assert.equal(a.recommendation.change, false);
  assert.match(a.recommendation.sentence, /At least 30/);
});
test('recommends a change on a convoy, and only one that passes the guard', () => {
  const a = advise(convoy, {server, current: {id: 'fifo', params: {}}});
  const fifo = a.outcomes[0], short = a.outcomes.find(o => o.policy === 'short');
  assert.equal(fifo.meanChangeMs, 0);
  assert.ok(short.meanTtft < fifo.meanTtft && short.meanChangeMs < 0, 'a negative change means sooner');
  for (const o of a.outcomes.slice(1)) assert.ok(o.low <= o.high);
  if (a.recommendation.change) {
    const o = a.outcomes.find(x => x.policy === a.recommendation.policy && JSON.stringify(x.params) === JSON.stringify(a.recommendation.params));
    assert.deepEqual(o.costs, []); assert.ok(o.high < 0, 'even the cautious end of the interval is an improvement');
  } else assert.match(a.recommendation.sentence, /Keep the current rule/);
});
test('keeps the current rule when every request is the same size', () => {
  const same = Array.from({length: 60}, (_, i) => ({id: i, arrival: i * 100, input: 500, output: 5}));
  assert.equal(advise(same, {server}).recommendation.change, false);
});
test('is deterministic and does not change its input', () => {
  const before = JSON.stringify(convoy);
  assert.deepEqual(advise(convoy, {server}), advise(convoy, {server}));
  assert.equal(JSON.stringify(convoy), before);
});
test('calibration recovers known worker speeds from finished jobs', () => {
  const jobs = Array.from({length: 40}, (_, i) => { const inputTokens = 100 + i * 50, waitMs = i * 3, visibleChunks = 5 + i % 4, firstTextMs = waitMs + inputTokens * 0.25 + 30; return {id: 'j' + i, state: 'done', inputTokens, waitMs, firstTextMs, visibleChunks, totalMs: firstTextMs + 30 * (visibleChunks - 1), arrivedAt: i * 10}; });
  const c = calibrate([...jobs, {state: 'failed', firstTextMs: null, waitMs: null, inputTokens: 1}]);
  assert.equal(c.samples, 40); assert.ok(Math.abs(c.msPerInputToken - 0.25) < 1e-9); assert.ok(Math.abs(c.msPerOutputToken - 30) < 1e-9);
  const r = fromJobs(jobs.slice().reverse()); assert.equal(r[0].arrival, 0); assert.equal(r.length, 40);
  assert.ok(characterize(r, {...server}).load > 0);
});
