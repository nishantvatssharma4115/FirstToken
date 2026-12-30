'use strict';
// The mock worker: repeatable output lengths, usage reporting, injected faults and prompt cancellation.
const test = require('node:test');
const assert = require('node:assert/strict');
const {createMockWorker, plan} = require('../mock-worker');

const fast = opts => createMockWorker({msPerInputToken: 0, chunkMs: 1, ...opts});
// Runs one job and records everything the worker reports.
function start(worker, job = {}, ac = new AbortController()) {
  const seen = {text: [], usage: [], packets: 0, ac};
  const ctx = {signal: ac.signal, upstream: () => seen.packets++, text: c => seen.text.push(c), usage: u => seen.usage.push(u)};
  seen.done = worker.run({id: 'job-000001', inputTokens: 10, ...job}, ctx).then(() => 'done', e => e);
  return seen;
}
const run = async (...args) => { const s = start(...args); s.result = await s.done; return s; };
const settledWithin = (p, ms) => Promise.race([p.then(() => true), new Promise(r => setTimeout(r, ms, false))]);

test('planKey fixes the output length whatever the job id is', async () => {
  const lengths = ids => ids.map((id, i) => plan({id, inputTokens: 100 + i, planKey: 'burst:' + i}).chunks);
  const first = Array.from({length: 40}, (_, i) => 'job-' + String(i + 1).padStart(6, '0'));
  const later = first.map((_, i) => 'job-' + String(i + 501).padStart(6, '0'));
  assert.deepEqual(lengths(first), lengths(later));
  assert.ok(new Set(lengths(first)).size >= 5, 'keys spread over the range rather than collapsing to one length');
  assert.ok(lengths(first).every(n => n >= 6 && n <= 14));

  const a = await run(fast(), {id: 'job-000003', planKey: 'L03'}), b = await run(fast(), {id: 'job-000777', planKey: 'L03'});
  assert.deepEqual(a.text, b.text);
});

test('without a planKey the length still comes from the id and size, as before', () => {
  for (const [id, inputTokens] of [['job-000001', 4000], ['job-000002', 9000], ['job-000017', 60]]) {
    const n = Number(id.slice(4));
    assert.equal(plan({id, inputTokens}).chunks, 6 + ((inputTokens + n * 7) % 9));
  }
});

test('maxTokens cuts the output short and never lengthens it', () => {
  const job = {id: 'job-000001', inputTokens: 5, planKey: 'k'};
  assert.equal(plan({...job, maxTokens: 2}).chunks, 2);
  assert.equal(plan({...job, maxTokens: 5000}).chunks, plan(job).chunks);
  assert.equal(plan({...job, maxTokens: null}).chunks, plan(job).chunks);
});

test('usage is reported once, at the end, and matches what was streamed', async () => {
  const s = await run(createMockWorker({msPerInputToken: 2, chunkMs: 3}), {inputTokens: 20, planKey: 'k'});
  assert.equal(s.result, 'done');
  assert.equal(s.usage.length, 1);
  const u = s.usage[0];
  assert.equal(u.promptTokens, 20); assert.equal(u.outputTokens, s.text.length); assert.equal(u.loadMs, 0);
  assert.ok(u.promptEvalMs >= 35 && u.evalMs >= 2 * s.text.length, JSON.stringify(u));
  assert.equal(s.packets, s.text.length);
});

test('works with a queue that offers neither usage nor upstream', async () => {
  const got = [];
  await fast().run({id: 'job-000001', inputTokens: 1}, {signal: new AbortController().signal, text: c => got.push(c)});
  assert.ok(got.length >= 6);
});

test('crash hits exactly the next N jobs, before any text, and is marked safe to retry', async () => {
  const w = fast();
  assert.deepEqual(w.injectFault({kind: 'crash', count: 2}).pending, [{kind: 'crash', remaining: 2}]);
  const [a, b, c] = [await run(w), await run(w), await run(w)];
  for (const s of [a, b]) {
    assert.equal(s.result.code, 'worker_crash'); assert.equal(s.result.retryable, true);
    assert.deepEqual([s.text, s.usage], [[], []]);
  }
  assert.equal(c.result, 'done');
  assert.deepEqual(w.faultState(), {pending: [], applied: {crash: 2, slow: 0, hang: 0}});
});

test('a crash after text was shown is not marked safe to retry', async () => {
  const w = fast();
  w.injectFault({kind: 'crash', afterChunks: 3});
  const s = await run(w);
  assert.equal(s.result.code, 'worker_crash'); assert.equal(s.result.retryable, false); assert.equal(s.text.length, 3);
});

test('slow stretches one job and then the worker is back to normal', async () => {
  const w = createMockWorker({msPerInputToken: 0, chunkMs: 2});
  w.injectFault({kind: 'slow', factor: 10});
  const timed = async () => { const t = performance.now(); const s = await run(w, {planKey: 'k'}); return {s, ms: performance.now() - t}; };
  const slow = await timed();
  assert.equal(slow.s.result, 'done');
  assert.ok(slow.ms >= 0.9 * 20 * slow.s.text.length, `slow run took ${slow.ms} ms`); // lower bound only: safe on a busy machine
  assert.equal(w.faultState().pending.length, 0);
  assert.equal((await timed()).s.text.length, slow.s.text.length, 'the fault changes the pace, not the work');
});

test('hang makes no progress until aborted, then settles at once', async () => {
  const w = fast();
  w.injectFault({kind: 'hang'});
  const s = start(w);
  assert.equal(await settledWithin(s.done, 60), false);
  assert.deepEqual(s.text, []);
  s.ac.abort();
  assert.equal(await settledWithin(s.done, 500), true);
  assert.equal((await s.done).code, 'aborted');
});

test('stopMs keeps the slot busy for a while after an abort', async () => {
  const w = fast();
  w.injectFault({kind: 'hang', stopMs: 80});
  const s = start(w), t = performance.now();
  s.ac.abort();
  assert.equal((await s.done).code, 'aborted');
  assert.ok(performance.now() - t >= 70);
});

test('abort settles promptly in prefill, between chunks and under a slow fault', async () => {
  const cases = [
    [createMockWorker({msPerInputToken: 1000}), 0, null],
    [createMockWorker({msPerInputToken: 0, chunkMs: 5000}), 0, null],
    [createMockWorker({msPerInputToken: 10, chunkMs: 1000}), 0, {kind: 'slow', factor: 50}],
  ];
  for (const [w, , fault] of cases) {
    if (fault) w.injectFault(fault);
    const s = start(w);
    await new Promise(r => setTimeout(r, 15));
    s.ac.abort();
    assert.equal(await settledWithin(s.done, 500), true);
    assert.equal((await s.done).code, 'aborted');
    assert.deepEqual(s.usage, [], 'an aborted job reports no usage');
  }
});

test('an already cancelled job does not use up a fault; clearFaults drops the rest', async () => {
  const w = fast(), ac = new AbortController();
  ac.abort();
  w.injectFault({kind: 'crash', count: 3});
  assert.equal((await run(w, {}, ac)).result.code, 'aborted');
  assert.equal(w.faultState().pending[0].remaining, 3);
  assert.deepEqual(w.clearFaults().pending, []);
  assert.equal((await run(w)).result, 'done');
});

test('faults run in the order they were injected, and bad requests are refused without side effects', async () => {
  const w = fast();
  w.injectFault({kind: 'slow', factor: 1}); w.injectFault({kind: 'crash'});
  for (const bad of [undefined, {}, {kind: 'explode'}, {kind: 'toString'}, {kind: 'crash', count: 0}, {kind: 'crash', count: 1.5},
    {kind: 'crash', count: 1001}, {kind: 'crash', count: 1000}, {kind: 'crash', count: '2'}, {kind: 'slow', factor: NaN}, {kind: 'slow', factor: 0.5},
    {kind: 'hang', stopMs: Infinity}, {kind: 'crash', afterChunks: -1}])
    assert.throws(() => w.injectFault(bad), {code: 'invalid_fault'}, JSON.stringify(bad));
  assert.deepEqual(w.faultState().pending, [{kind: 'slow', remaining: 1}, {kind: 'crash', remaining: 1}]);
  assert.equal((await run(w)).result, 'done');
  assert.equal((await run(w)).result.code, 'worker_crash');
});
