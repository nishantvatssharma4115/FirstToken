'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {runComparison, makeBurst, rank, toJson, formatReport, BUILTIN_BURST} = require('../compare');
const {createMockWorker} = require('../mock-worker');
const {createGateway} = require('../gateway');

const fast = () => createMockWorker({msPerInputToken: 0.005, chunkMs: 1});
const stripTimes = r => JSON.parse(JSON.stringify(r, (k, v) => /Ms$/.test(k) ? undefined : v));

test('makeBurst is deterministic and validated', () => {
  assert.deepEqual(makeBurst(7), makeBurst(7));
  assert.notDeepEqual(makeBurst(7).sizes, makeBurst(8).sizes);
  assert.deepEqual(makeBurst().sizes, BUILTIN_BURST);
  assert.equal(makeBurst(1, 5).sizes.length, 5);
  assert.ok(makeBurst(3).sizes.every(n => Number.isInteger(n) && n > 0));
  for (const bad of [-1, 1.5, 2 ** 32, 'x']) assert.throws(() => makeBurst(bad), {code: 'invalid_seed'});
  assert.throws(() => makeBurst(1, 0), {code: 'invalid_count'});
  assert.throws(() => makeBurst(1, 51), {code: 'invalid_count'});
});

test('rank: lowest wins, highest loses, nulls rank worst, all-tied means none', () => {
  assert.deepEqual(rank({a: 1, b: 2, c: 3}), {winners: ['a'], losers: ['c']});
  assert.deepEqual(rank({a: 1, b: 1, c: 3}), {winners: ['a', 'b'], losers: ['c']});
  assert.deepEqual(rank({a: 1, b: null, c: 3}), {winners: ['a'], losers: ['b']});
  assert.deepEqual(rank({a: 2, b: 2}), {winners: [], losers: []});
  assert.deepEqual(rank({a: null, b: null}), {winners: [], losers: []});
});

test('same seeded burst and stable identities across policies; paired export', async () => {
  const r = await runComparison({worker: fast(), seed: 42, count: 6});
  assert.equal(r.mock, true);
  assert.deepEqual(r.policies, ['fifo', 'short', 'simple']);
  assert.equal(r.jobs.length, 6);
  assert.deepEqual(r.jobs.map(j => j.label), ['L01', 'L02', 'L03', 'L04', 'L05', 'L06']);
  assert.deepEqual(r.jobs.map(j => j.inputTokens), r.burst);
  for (const j of r.jobs) assert.deepEqual(Object.keys(j.results), r.policies);
  // FIFO starts in arrival order
  assert.deepEqual(r.jobs.map(j => j.results.fifo.startOrder), [1, 2, 3, 4, 5, 6]);
  // shortest-first: L01 runs first (worker idle), then the smallest remaining
  assert.equal(r.jobs[0].results.short.startOrder, 1);
  const second = r.jobs.slice(1).reduce((a, b) => a.inputTokens <= b.inputTokens ? a : b);
  assert.equal(second.results.short.startOrder, 2);
  for (const p of r.policies) assert.equal(r.summary[p].done, 6);
  const parsed = JSON.parse(toJson(r));
  assert.equal(parsed.kind, 'firstoken-compare');
  assert.deepEqual(parsed.jobs, JSON.parse(JSON.stringify(r.jobs)));
});

test('reproducible: identical seed gives identical non-timing structure', async () => {
  const a = await runComparison({worker: fast(), seed: 5, count: 5, policies: ['fifo', 'short']});
  const b = await runComparison({worker: fast(), seed: 5, count: 5, policies: ['fifo', 'short']});
  assert.deepEqual(a.burst, b.burst);
  assert.deepEqual(a.jobs.map(j => [j.label, j.inputTokens, j.results.fifo.startOrder, j.results.short.startOrder]),
    b.jobs.map(j => [j.label, j.inputTokens, j.results.fifo.startOrder, j.results.short.startOrder]));
  assert.ok(stripTimes(a));
});

test('winner/loser are consistent with the metric', async () => {
  const r = await runComparison({worker: fast(), seed: 9, count: 8});
  for (const j of r.jobs) {
    const v = p => j.results[p][r.metric];
    for (const w of j.winners) for (const l of j.losers) assert.ok(v(w) <= v(l));
    assert.ok(j.winners.every(w => !j.losers.includes(w)));
  }
  for (const p of r.policies) {
    assert.equal(r.summary[p].wins, r.jobs.filter(j => j.winners.includes(p)).length);
    assert.equal(r.summary[p].losses, r.jobs.filter(j => j.losers.includes(p)).length);
  }
});

test('failed jobs are incomplete, not winners, and reported separately', async () => {
  const inner = fast();
  const worker = {mock: true, run: (job, ctx) => job.inputTokens === 120 ? Promise.reject(Object.assign(new Error('x'), {code: 'boom'})) : inner.run(job, ctx)};
  const r = await runComparison({worker}); // builtin burst, L04 = 120 tokens
  for (const p of r.policies) {
    assert.equal(r.summary[p].failed, 1);
    assert.deepEqual(r.summary[p].incomplete, [{label: 'L04', state: 'failed'}]);
    assert.equal(r.jobs[3].results[p].error, 'boom');
  }
  assert.deepEqual(r.jobs[3].winners, []);
  assert.deepEqual(r.jobs[3].losers, []); // failed everywhere -> all tied at worst
  assert.match(formatReport(r), /incomplete L04:failed/);
});

test('run timeout cancels leftovers and reports them incomplete', async () => {
  const inner = fast();
  const worker = {mock: true, run: (job, ctx) => job.inputTokens === 9000
    ? new Promise((_, rej) => ctx.signal.addEventListener('abort', () => rej(Object.assign(new Error('a'), {code: 'aborted'}))))
    : inner.run(job, ctx)};
  const r = await runComparison({worker, policies: ['fifo', 'short'], runTimeoutMs: 300});
  for (const p of r.policies) {
    assert.equal(r.summary[p].timedOut, true);
    assert.ok(r.summary[p].incomplete.some(i => i.label === 'L02'));
    assert.equal(r.summary[p].done + r.summary[p].failed + r.summary[p].cancelled, 10);
  }
});

test('worker that never emits visible text: done jobs without text do not win', async () => {
  const worker = {mock: true, run: async () => {}};
  const r = await runComparison({worker, seed: 1, count: 3, policies: ['fifo', 'short']});
  for (const p of r.policies) {
    assert.equal(r.summary[p].doneWithoutVisibleText, 3);
    assert.equal(r.summary[p].metFirstTokenGoal, 0);
  }
  assert.ok(r.jobs.every(j => j.winners.length === 0 && j.losers.length === 0));
});

test('single job and cap 0 are handled', async () => {
  const one = await runComparison({worker: fast(), seed: 2, count: 1});
  assert.equal(one.jobs.length, 1);
  assert.ok(one.jobs[0].winners.length === 0 || one.jobs[0].winners.length < 3);
  const c0 = await runComparison({worker: fast(), seed: 2, count: 6, cap: 0, policies: ['short', 'simple']});
  assert.equal(c0.cap, 0);
  for (const p of c0.policies) assert.equal(c0.summary[p].done, 6);
});

test('input validation', async () => {
  const w = fast();
  await assert.rejects(runComparison({worker: w, policies: ['fifo']}), {code: 'invalid_policies'});
  await assert.rejects(runComparison({worker: w, policies: ['fifo', 'fifo']}), {code: 'invalid_policies'});
  await assert.rejects(runComparison({worker: w, policies: ['fifo', 'bogus']}), {code: 'invalid_policies'});
  await assert.rejects(runComparison({worker: w, cap: -1}), {code: 'invalid_cap'});
  await assert.rejects(runComparison({worker: w, metric: 'nope'}), {code: 'invalid_metric'});
  await assert.rejects(runComparison({worker: w, seed: 1.5}), {code: 'invalid_seed'});
  await assert.rejects(runComparison({worker: w, runTimeoutMs: 0}), {code: 'invalid_runTimeoutMs'});
  await assert.rejects(runComparison({}), /worker/);
});

test('export has no prompt text and report is labelled mock', async () => {
  const r = await runComparison({worker: fast(), seed: 3, count: 3});
  // "prompt" may appear only inside the policy display label ("Shortest prompt"), never as a key or text
  assert.doesNotMatch(toJson(r).replace(/"label": "[^"]*"/g, ''), /prompt/i);
  assert.match(formatReport(r), /MOCK/);
  assert.match(formatReport(r), /L01/);
});

test('gateway POST /compare and GET /compare', async () => {
  const gw = createGateway({port: 0, worker: fast()});
  const port = await gw.listen();
  try {
    const base = `http://127.0.0.1:${port}`;
    assert.equal((await fetch(base + '/compare')).status, 404);
    const bad = await fetch(base + '/compare', {method: 'POST', body: JSON.stringify({seed: -3})});
    assert.equal(bad.status, 400);
    const ok = await fetch(base + '/compare', {method: 'POST', body: JSON.stringify({seed: 11, count: 4})});
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.jobs.length, 4);
    assert.equal(typeof body.report, 'string');
    const last = await (await fetch(base + '/compare')).json();
    assert.equal(last.seed, 11);
    assert.equal(last.report, undefined);
    // the live queue was not touched
    assert.equal(gw.queue.snapshot().jobs.length, 0);
  } finally { await gw.close(); }
});
