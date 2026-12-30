'use strict';
// Regression tests for confirmed runtime defects. Each one failed against the code as it was on
// 30 December 2026 before the fix. Every worker here is a scripted mock; no model is contacted.
const test = require('node:test');
const assert = require('node:assert/strict');
const {createQueue} = require('../queue');
const {createGateway} = require('../gateway');
const {createMockWorker} = require('../mock-worker');

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('waitFor timed out: ' + fn); await sleep(5); }
}
const finished = s => ['done', 'failed', 'cancelled'].includes(s);

// Counts how many run() calls are executing at once. lagMs: how long a call keeps going after abort
// (Infinity = it never stops). workMs: how long an undisturbed call takes.
function countingWorker({lagMs = 60, workMs = 10} = {}) {
  const w = {mock: true, active: 0, maxActive: 0, calls: 0, jobs: [], release: [],
    run(job, ctx) {
      w.calls++; w.active++; w.maxActive = Math.max(w.maxActive, w.active); w.jobs.push({...job});
      return new Promise((resolve, reject) => {
        const end = f => { w.active--; f(); };
        const t = workMs === Infinity ? null : setTimeout(() => { if (ctx.signal.aborted) return; ctx.text('ok'); end(resolve); }, workMs);
        w.release.push(() => end(resolve));
        ctx.signal.addEventListener('abort', () => {
          clearTimeout(t);
          if (lagMs !== Infinity) setTimeout(() => end(() => reject(Object.assign(new Error('late'), {code: 'aborted'}))), lagMs);
        }, {once: true});
      });
    }};
  return w;
}
const sub = (q, n = 10) => q.submit({inputTokens: n, sizeSource: 'declared'});

// ---------- (a) a slot is reused only after worker.run has settled ----------

test('defect a: timed-out jobs do not free the slot while worker.run is still executing', async () => {
  const w = countingWorker({lagMs: 60, workMs: Infinity});
  const q = createQueue({worker: w, workers: 1, timeoutMs: 20});
  const ids = [1, 2, 3, 4].map(() => sub(q).id);
  await waitFor(() => ids.every(id => finished(q.get(id).state)));
  assert.equal(w.calls, 4, 'every job did reach the worker');
  assert.equal(w.maxActive, 1, 'never more run() calls than configured workers');
  q.close();
});

test('defect a: cancelling a running job does not free the slot while worker.run is still executing', async () => {
  const w = countingWorker({lagMs: 80, workMs: Infinity});
  const q = createQueue({worker: w, workers: 1});
  const a = sub(q), b = sub(q);
  assert.equal(q.cancel(a.id).state, 'cancelled', 'the job itself is reported finished at once');
  await sleep(20);
  assert.equal(w.calls, 1, 'the next call waits for the old one to stop');
  await waitFor(() => w.calls === 2);
  assert.equal(w.maxActive, 1);
  assert.equal(w.jobs[1].id, b.id);
  q.close();
});

test('defect a: reset followed by new work does not overlap the aborted calls', async () => {
  const w = countingWorker({lagMs: 80, workMs: Infinity});
  const q = createQueue({worker: w, workers: 2});
  sub(q); sub(q); sub(q);
  q.reset();
  sub(q); sub(q);
  await sleep(20);
  assert.equal(w.calls, 2, 'new jobs wait for the aborted calls');
  await waitFor(() => w.calls === 4);
  assert.equal(w.maxActive, 2);
  q.close();
});

test('defect a: a worker that never stops takes its slot out of service instead of being over-committed', async () => {
  const w = countingWorker({lagMs: Infinity, workMs: Infinity});
  const q = createQueue({worker: w, workers: 1, timeoutMs: 20, stopGraceMs: 40});
  const ids = [1, 2, 3].map(() => sub(q).id);
  await waitFor(() => q.get(ids[0]).state === 'failed');
  await waitFor(() => q.state().workers[0].stuck === true);
  await sleep(60);
  assert.equal(w.calls, 1, 'nothing else is sent to the stuck slot');
  assert.equal(q.inspect(ids[1]).state, 'queued', 'waiting jobs stay queued, they are not failed or lost');
  assert.equal(q.state().workers[0].state, 'stopping');
  assert.equal(q.readiness().ready, false);
  assert.ok(q.readiness().reasons.includes('worker_stuck'));
  w.release[0](); // the call finally returns: the slot comes back by itself
  await waitFor(() => w.calls === 2);
  assert.equal(w.maxActive, 1);
  assert.equal(q.readiness().ready, true);
  q.close();
});

// ---------- (b) comparisons have the worker to themselves ----------

async function withGateway(opts, fn) {
  const gw = createGateway({port: 0, ...opts});
  const port = await gw.listen();
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, path, body) => {
    const r = await fetch(base + path, {method, body: body === undefined ? undefined : JSON.stringify(body)});
    return {status: r.status, json: await r.json()};
  };
  try { await fn({gw, base, call}); } finally { await gw.close(); }
}

test('defect b: a comparison never shares the worker with live jobs', async () => {
  const w = countingWorker({workMs: 15});
  await withGateway({worker: w, workers: 1}, async ({gw, call}) => {
    const cmp = call('POST', '/compare', {seed: 1, count: 4, policies: ['fifo', 'short']});
    await waitFor(() => w.active === 1);
    const live = await call('POST', '/jobs', {inputTokens: 5});
    assert.equal(live.status, 202, 'live jobs are still admitted');
    await sleep(10);
    assert.equal(gw.queue.inspect(live.json.id).state, 'queued', 'and held until the comparison is over');
    const r = await cmp;
    assert.equal(r.status, 200);
    assert.equal(r.json.summary.fifo.done, 4);
    await waitFor(() => gw.queue.get(live.json.id).state === 'done');
    assert.equal(w.maxActive, 1, 'configured concurrency was never exceeded');
  });
});

test('defect b: a comparison is refused with 409 while live jobs are running', async () => {
  const w = countingWorker({workMs: 80});
  await withGateway({worker: w, workers: 1}, async ({gw, call}) => {
    await call('POST', '/jobs', {inputTokens: 5});
    const r = await call('POST', '/compare', {seed: 1, count: 2, policies: ['fifo', 'short']});
    assert.equal(r.status, 409);
    assert.equal(r.json.error, 'busy');
    assert.match(r.json.message, /live/);
    await waitFor(() => gw.queue.idle());
    assert.equal(w.maxActive, 1);
  });
});

test('defect d: two simultaneous comparisons cannot both start', async () => {
  const w = countingWorker({workMs: 15});
  await withGateway({worker: w, workers: 1}, async ({base}) => {
    // All three requests are open before any body arrives, so a check made before reading the body lets them all in.
    const open = [1, 2, 3].map(seed => {
      const req = require('node:http').request(base + '/compare', {method: 'POST'}); req.flushHeaders();
      const answer = new Promise((ok, no) => { req.on('error', no); req.on('response', r => { let s = ''; r.on('data', c => { s += c; }); r.on('end', () => ok({status: r.statusCode, json: JSON.parse(s)})); }); });
      return {answer, go: () => req.end(JSON.stringify({seed, count: 3, policies: ['fifo', 'short']}))};
    });
    await sleep(60);
    for (const o of open) o.go();
    const rs = await Promise.all(open.map(o => o.answer));
    assert.deepEqual(rs.map(r => r.status).sort(), [200, 409, 409]);
    assert.ok(rs.filter(r => r.status === 409).every(r => r.json.error === 'compare_running'));
    assert.equal(w.maxActive, 1);
  });
});

test('defect e: live jobs admitted during a comparison still respect the queue limit', async () => {
  const w = countingWorker({workMs: 25});
  await withGateway({worker: w, workers: 1, maxQueue: 2}, async ({call}) => {
    const cmp = call('POST', '/compare', {seed: 1, count: 4, policies: ['fifo', 'short']});
    await waitFor(() => w.active === 1);
    const rs = [];
    for (let i = 0; i < 4; i++) rs.push((await call('POST', '/jobs', {inputTokens: 5})).status);
    assert.deepEqual(rs, [202, 202, 429, 429], 'held jobs must not pile up without limit');
    assert.equal((await cmp).status, 200);
  });
});

// ---------- (c) the same workload produces the same mock output ----------

test('defect c: repeating a demo burst repeats every mock output length', async () => {
  await withGateway({worker: createMockWorker({msPerInputToken: 0.001, chunkMs: 1})}, async ({gw, call}) => {
    const run = async () => {
      const r = await call('POST', '/demo/burst', {policy: 'fifo'});
      await waitFor(() => gw.queue.idle(), 15000);
      return r.json.ids.map(id => gw.queue.get(id).visibleChunks);
    };
    const first = await run(), second = await run();
    assert.equal(first.length, 10);
    assert.deepEqual(second, first);
  });
});

test('defect c: planKey is the position in the workload since reset', async () => {
  const w = countingWorker({workMs: 1});
  const q = createQueue({worker: w, workers: 1});
  sub(q); sub(q); await waitFor(() => q.idle());
  q.reset();
  sub(q); sub(q); await waitFor(() => q.idle());
  const keys = w.jobs.map(j => String(j.planKey));
  assert.deepEqual(keys.slice(2), keys.slice(0, 2));
  assert.notEqual(keys[0], keys[1]);
  assert.equal(new Set(w.jobs.map(j => j.id)).size, 4, 'ids stay unique');
  q.close();
});
