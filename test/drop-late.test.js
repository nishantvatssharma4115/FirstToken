'use strict';
// dropLate: a request that can no longer be on time gives its turn to one that still can.
const test = require('node:test');
const assert = require('node:assert/strict');
const {createQueue} = require('../queue');

const sleep = ms => new Promise(r => setTimeout(r, ms));
// Reads 1 token per ms and needs 20 ms for each piece of text.
const worker = (rates = {inputRate: 1000, outputRate: 50}) => ({mock: true, rates, async run(job, ctx) { await sleep(job.inputTokens + 20); ctx.text('ok'); }});
const settled = async q => { for (const end = Date.now() + 8000; q.state().queued.length + q.state().running.length;) { if (Date.now() > end) throw new Error('not finished'); await sleep(4); } };
const outcome = (q, ids) => ids.map(id => { const j = q.inspect(id); return j.error ?? j.state; });

test('requests that cannot be on time are refused, the rest are served, and nobody without a deadline is touched', async () => {
  const q = createQueue({worker: worker(), workers: 1, dropLate: true});
  const ids = [q.submit({inputTokens: 200}).id,                    // holds the worker for 220 ms
    q.submit({inputTokens: 10, deadlineMs: 100}).id,               // already late when its turn comes
    q.submit({inputTokens: 300, deadlineMs: 400}).id,              // not late yet, but reading alone would take too long
    q.submit({inputTokens: 10, deadlineMs: 2000}).id,
    q.submit({inputTokens: 10}).id];
  await settled(q);
  assert.deepEqual(outcome(q, ids), ['done', 'too_late', 'too_late', 'done', 'done']);
  const {totals, summary} = q.state();
  assert.deepEqual([totals.done, totals.failed], [3, 2]);
  assert.deepEqual([summary.deadlines, summary.deadlinesMet], [3, 1]); // a refused request still counts as missed
  assert.equal(q.inspect(ids[1]).dispatchedAt, null);
});

test('it is off unless asked for, and only true or false is accepted', async () => {
  const q = createQueue({worker: worker(), workers: 1});
  assert.equal(q.config().dropLate, false);
  const ids = [q.submit({inputTokens: 100}).id, q.submit({inputTokens: 1, deadlineMs: 5}).id];
  await settled(q);
  assert.deepEqual(outcome(q, ids), ['done', 'done']);
  assert.throws(() => q.configure({dropLate: 'yes'}), {code: 'invalid_dropLate'});
  assert.equal(q.configure({dropLate: true}).dropLate, true);
});

test('without a known speed only a deadline that has already passed counts', async () => {
  const q = createQueue({worker: worker(null), workers: 1, dropLate: true});
  const ids = [q.submit({inputTokens: 60}).id, q.submit({inputTokens: 1, deadlineMs: 20}).id, q.submit({inputTokens: 200, deadlineMs: 150}).id];
  await settled(q);
  assert.deepEqual(outcome(q, ids), ['done', 'too_late', 'done']);
});

test('a refused request costs its tenant nothing under fair sharing', async () => {
  const q = createQueue({worker: worker(), workers: 1, policy: 'wfq', dropLate: true}), order = [];
  q.subscribe(e => { if (e.type === 'dispatch') order.push(e.id); });
  q.submit({inputTokens: 60, tenant: 'other'});
  for (let n = 0; n < 5; n++) q.submit({inputTokens: 500, tenant: 'a', deadlineMs: 10}); // every one is too late
  const a = q.submit({inputTokens: 10, tenant: 'a'}).id, b = [1, 2, 3].map(() => q.submit({inputTokens: 10, tenant: 'b'}).id);
  await settled(q);
  assert(order.indexOf(a) < order.indexOf(b[1]), 'tenant a waited behind work it never received');
});
