'use strict';
// Defects found by the independent review of 30 December 2026. Every test here failed on the code before the fix.
const test = require('node:test');
const assert = require('node:assert/strict');
const {createQueue} = require('../queue');
const {createGateway} = require('../gateway');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (ok, ms = 8000) => { for (const end = Date.now() + ms; !ok();) { if (Date.now() > end) throw new Error('waited too long for ' + ok); await sleep(3); } };
const quick = (ms = 0, chunks = ['ok']) => ({mock: true, async run(job, ctx) { if (ms) await sleep(ms); for (const c of chunks) ctx.text(c); }});
const never = {mock: true, run: (job, ctx) => new Promise((_, no) => ctx.signal.addEventListener('abort', () => no(Object.assign(new Error('stopped'), {code: 'aborted'}))))};
async function serve(t, options) {
  const gw = createGateway({port: 0, dbFile: null, ...options}), port = await gw.listen();
  t.after(() => gw.close());
  return {gw, base: `http://127.0.0.1:${port}`};
}
// Reads an event stream until enough(text) is true.
async function read(url, enough) {
  const stop = new AbortController(), r = await fetch(url, {signal: stop.signal}), decoder = new TextDecoder();
  let text = '';
  try { for await (const part of r.body) { text += decoder.decode(part, {stream: true}); if (enough(text)) return text; } } finally { stop.abort(); }
  throw new Error(`the stream ended after ${text.length} characters`);
}

test('a large first snapshot does not get normal listeners disconnected', async t => {
  const {gw, base} = await serve(t, {worker: never, maxQueue: 500});
  const ids = Array.from({length: 500}, () => gw.queue.submit({inputTokens: 100}).id);
  let k = ids.length;
  const busy = setInterval(() => gw.queue.cancel(ids[--k]), 4); // something happens while the snapshots are on their way
  t.after(() => clearInterval(busy));
  const seen = await Promise.all(Array.from({length: 12}, () => read(base + '/v1/events', s => s.includes('event: cancellation'))));
  assert(seen.every(s => s.startsWith('id: ') && s.includes('event: snapshot') && s.length > 256 * 1024));
});

test('somebody who opens a long answer late still gets all of it', async t => {
  const {gw, base} = await serve(t, {worker: quick(0, Array(4096).fill('twenty characters ..'))});
  const {id} = gw.queue.submit({inputTokens: 10});
  await until(() => gw.queue.get(id)?.state === 'done');
  const text = await read(`${base}/v1/jobs/${id}/stream`, s => s.includes('event: end'));
  assert.equal(text.match(/event: text/g).length, 4096);
});

test('HEAD on an event stream answers and leaves no listener behind', async t => {
  const {gw, base} = await serve(t, {worker: quick()}), before = gw.queue.counts.listeners;
  const r = await fetch(base + '/v1/events', {method: 'HEAD', signal: AbortSignal.timeout(2000)});
  assert.equal(r.status, 200);
  assert.equal(gw.queue.counts.listeners, before);
});

test('a long job that was submitted first can still be looked up when it ends', async () => {
  let release;
  const worker = {mock: true, run: (job, ctx) => job.inputTokens === 9 ? new Promise(r => { release = () => { ctx.text('ok'); r(); }; }) : quick().run(job, ctx)};
  const q = createQueue({worker, workers: 2, maxDone: 20, maxQueue: 64});
  const long = q.submit({inputTokens: 9}).id;
  for (let n = 0; n < 60; n++) q.submit({inputTokens: 1});
  await until(() => q.totals().done === 60);
  release();
  await until(() => q.totals().done === 61);
  assert.equal(q.get(long)?.state, 'done');
  assert.equal(q.state().jobs.length, 20);
});

test('fair sharing charges a tenant for work that timed out', async () => {
  // At these speeds a request is expected to take 18 ms. Those of tenant b take 6 ms and finish. Those of tenant a hang and hold the
  // worker until the time limit of 60 ms. Charged at the expected 18 ms, tenant a would get more than three times its share.
  const held = {a: 0, b: 0};
  const worker = {mock: true, rates: {inputRate: 20000, outputRate: 1000}, async run(job, ctx) {
    const t = performance.now(), tenant = job.inputTokens === 101 ? 'a' : 'b'; // a worker is not told whose request it is
    try { if (tenant === 'a') await never.run(job, ctx); else { await sleep(5); ctx.text('ok'); } } finally { held[tenant] += performance.now() - t; }
  }};
  const q = createQueue({worker, workers: 1, policy: 'wfq', timeoutMs: 60, maxQueue: 400});
  for (let n = 0; n < 40; n++) q.submit({inputTokens: 101, tenant: 'a'});
  for (let n = 0; n < 300; n++) q.submit({inputTokens: 100, tenant: 'b'});
  await until(() => held.a + held.b > 1300);
  q.reset();
  assert(held.a < 1.7 * held.b, `tenant a held the worker for ${Math.round(held.a)} ms and tenant b for ${Math.round(held.b)} ms`);
});

test('jobs dropped by a reset are counted as cancelled, and totals cover every job since then', async () => {
  const q = createQueue({worker: never, workers: 1});
  for (let n = 0; n < 5; n++) q.submit({inputTokens: 10});
  q.reset();
  const t = q.totals();
  assert.equal(t.submitted, t.done + t.failed + t.cancelled);
  const many = createQueue({worker: quick(), workers: 4, maxDone: 20, maxQueue: 64});
  many.submit({inputTokens: 1}); await until(() => many.totals().done === 1); many.reset();
  for (let n = 0; n < 50; n++) many.submit({inputTokens: 1});
  await until(() => many.totals().done === 51);
  assert.deepEqual(many.state().totals, {submitted: 50, done: 50, failed: 0, cancelled: 0});
  assert.equal(many.state().summary.jobs, 20); // only the jobs still listed
});

test('an interval that ends exactly at an answer length includes it', () => {
  const {loadModel} = require('../ml/runtime.mjs');
  const fs = require('node:fs'), path = require('node:path');
  const constant = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'ml/artifacts/constant-v1/model.json'), 'utf8'));
  assert.notEqual(Math.expm1(Math.log1p(7)), 7); // the rounding this is about
  for (const mode of ['around', 'widen']) {
    const m = loadModel({...constant, params: {...constant.params, ...Object.fromEntries(Object.entries(constant.params).filter(([, v]) => typeof v === 'number').map(([k]) => [k, 7]))}, interval: {mode, low: 0, high: 0}});
    const features = Array(require('../ml/runtime.mjs').FEATURE_COUNT[constant.featureVersion]).fill(1), {p50, low, high} = m.predict(features);
    assert.deepEqual([p50, low, high], [7, 7, 7]);
  }
});

// Seen once on GitHub's test machine: the queue stood still for good after its only worker had rested.
test('the queue wakes up even if a breaker finishes its rest between two looks at the clock', async () => {
  const stuck = [];
  await Promise.all(Array.from({length: 16}, (_, k) => 10 + k).map(async step => {
    let fail = true, calls = 0, t = 0;
    const worker = {mock: true, async run(job, ctx) { calls++; if (fail) throw new Error('down'); ctx.text('ok'); }};
    // This clock moves only when it is read. So in about half of these runs the rest ends exactly between the two looks.
    const q = createQueue({worker, now: () => (t += step / 1000), breakerThreshold: 3, breakerCooldownMs: 1, maxQueue: 20});
    for (let n = 0; n < 6; n++) q.submit({inputTokens: 1});
    await until(() => calls === 3);
    fail = false;
    for (const end = Date.now() + 2500; !q.idle() && Date.now() < end;) await sleep(5);
    if (!q.idle()) stuck.push(step);
    q.close();
  }));
  assert.deepEqual(stuck, []);
});
