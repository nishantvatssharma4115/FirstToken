'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {createQueue, HttpError} = require('../queue');
const {createGateway} = require('../gateway');

const tick = () => new Promise(r => setImmediate(r));
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('waitFor timed out');
    await sleep(5);
  }
}

// Controllable worker: every run() call is recorded and settled manually.
function makeWorker() {
  const calls = [];
  return {
    calls,
    run(job, ctx) {
      return new Promise((resolve, reject) => calls.push({job, ctx, id: job.id, resolve, reject}));
    },
    get order() { return calls.map(c => c.job.inputTokens); },
    call: id => calls.find(c => c.id === id),
  };
}

function clockQueue(opts = {}) {
  const w = makeWorker();
  const clk = {t: 0};
  const q = createQueue({worker: w, now: () => clk.t, ...opts});
  return {w, q, clk};
}

const sub = (q, n) => q.submit({inputTokens: n, sizeSource: 'declared'});

// Submit a blocker, then the given sizes, then complete jobs one by one until all dispatched.
async function runContention(policy, cap, sizes) {
  const {w, q} = clockQueue({policy, cap, maxQueue: 50});
  sub(q, 1);
  const ids = sizes.map(n => sub(q, n).id);
  for (let i = 0; i < sizes.length + 1; i++) {
    await tick();
    w.calls[i].resolve();
    await tick();
  }
  return {w, q, ids};
}

const rejects = async (fn, status, code) => {
  try { await fn(); } catch (e) {
    assert.ok(e instanceof HttpError, 'expected HttpError, got ' + e);
    assert.equal(e.status, status);
    if (code) assert.equal(e.code, code);
    return;
  }
  assert.fail('expected rejection');
};
const throwsHttp = (fn, status, code) => {
  assert.throws(fn, e => e instanceof HttpError && e.status === status && (!code || e.code === code));
};

// ---------- scheduling ----------

test('fifo dispatches in arrival order and nothing is bypassed', async () => {
  const {w, q} = await runContention('fifo', 3, [9000, 300, 120, 60]);
  assert.deepEqual(w.order, [1, 9000, 300, 120, 60]);
  assert.equal(q.snapshot().summary.maxBypassed, 0);
});

test('policy simple with cap 0 behaves as FIFO', async () => {
  const {w, q} = await runContention('simple', 0, [9000, 300, 120, 800, 60]);
  assert.deepEqual(w.order, [1, 9000, 300, 120, 800, 60]);
  assert.equal(q.snapshot().summary.maxBypassed, 0);
});

test('policy short lets small jobs pass a long one repeatedly', async () => {
  const {w, q, ids} = await runContention('short', 2, [9000, 300, 120, 800, 60]);
  assert.deepEqual(w.order, [1, 60, 120, 300, 800, 9000]);
  assert.equal(q.get(ids[0]).bypassed, 4, 'cap is ignored by policy short');
});

test('policy simple with cap 2 stops bypassing the long job after two passes', async () => {
  const {w, q, ids} = await runContention('simple', 2, [9000, 300, 120, 800, 60]);
  assert.deepEqual(w.order, [1, 60, 120, 9000, 300, 800]);
  assert.equal(q.get(ids[0]).bypassed, 2);
  assert.equal(q.snapshot().summary.maxBypassed, 2);
});

test('bypassed count is reflected on dispatch and completion events', async () => {
  const {q, ids} = await runContention('simple', 2, [9000, 300, 120, 800, 60]);
  const d = q.eventsSince(0).find(e => e.type === 'dispatch' && e.id === ids[0]);
  assert.equal(d.bypassed, 2);
  const c = q.eventsSince(0).find(e => e.type === 'completion' && e.id === ids[0]);
  assert.equal(c.bypassed, 2);
});

test('multiple workers run concurrently up to the limit', async () => {
  const {w, q} = clockQueue({workers: 2});
  sub(q, 5); sub(q, 6); sub(q, 7);
  await tick();
  assert.equal(w.calls.length, 2);
  assert.deepEqual(q.counts.running, 2);
  assert.equal(q.counts.queued, 1);
  w.calls[0].resolve();
  await tick();
  assert.equal(w.calls.length, 3);
});

// ---------- overflow and validation ----------

test('overflow returns 429 when workers busy and waiting queue is full', async () => {
  const {q} = clockQueue({maxQueue: 2});
  sub(q, 1); sub(q, 2); sub(q, 3);
  assert.equal(q.counts.queued, 2);
  throwsHttp(() => sub(q, 4), 429, 'queue_full');
  assert.equal(q.counts.queued, 2);
  assert.equal(q.counts.jobs, 3, 'rejected job is not retained');
});

test('maxQueue 0 accepts one running job and rejects the next', () => {
  const {q} = clockQueue({maxQueue: 0});
  sub(q, 1);
  throwsHttp(() => sub(q, 2), 429, 'queue_full');
  assert.equal(q.counts.queued, 0);
});

test('capacity returns after a job finishes', async () => {
  const {q, w} = clockQueue({maxQueue: 0});
  sub(q, 1);
  w.calls[0].resolve();
  await tick();
  assert.doesNotThrow(() => sub(q, 2));
});

test('invalid config is rejected with 400', () => {
  const w = makeWorker();
  for (const bad of [{policy: 'bogus'}, {policy: 'free'}, {cap: -1}, {cap: 1.5}, {cap: 1001}, {maxQueue: -1},
    {maxQueue: 1001}, {workers: 0}, {workers: 9}, {timeoutMs: 0}, {timeoutMs: 600001}, {maxEvents: 0}, {maxDone: 0},
    {cap: '3'}]) {
    throwsHttp(() => createQueue({worker: w, ...bad}), 400);
  }
  assert.throws(() => createQueue({}), /worker/);
  assert.throws(() => createQueue({worker: {}}), /worker/);
});

test('invalid inputTokens is rejected with 400 and creates no job', () => {
  const {q} = clockQueue();
  for (const bad of [0, -5, 1.5, '5', null, undefined, NaN, Infinity, 1e6 + 1]) {
    throwsHttp(() => q.submit({inputTokens: bad, sizeSource: 'declared'}), 400, 'invalid_inputTokens');
  }
  assert.equal(q.counts.jobs, 0);
  assert.doesNotThrow(() => sub(q, 1e6));
});

// ---------- cancel ----------

test('cancel of a queued job removes it without dispatching', async () => {
  const {q, w} = clockQueue();
  sub(q, 1); const b = sub(q, 2); const c = sub(q, 3);
  const v = q.cancel(b.id);
  assert.equal(v.state, 'cancelled');
  assert.equal(q.counts.queued, 1);
  w.calls[0].resolve();
  await tick();
  assert.deepEqual(w.order, [1, 3]);
  assert.equal(q.get(c.id).state, 'running');
  const ev = q.eventsSince(0).find(e => e.type === 'cancellation');
  assert.equal(ev.wasRunning, false);
});

test('cancel of a running job aborts its signal, frees the slot and dispatches the next', async () => {
  const {q, w} = clockQueue();
  const a = sub(q, 1); const b = sub(q, 2);
  assert.equal(w.calls[0].ctx.signal.aborted, false);
  const v = q.cancel(a.id);
  assert.equal(v.state, 'cancelled');
  assert.equal(w.calls[0].ctx.signal.aborted, true);
  assert.equal(q.get(b.id).state, 'running', 'next job dispatched synchronously');
  assert.equal(q.counts.running, 1);
  assert.equal(q.eventsSince(0).find(e => e.type === 'cancellation').wasRunning, true);
  // Late worker settlement must not resurrect or double-finish the job.
  w.calls[0].reject(Object.assign(new Error('aborted'), {code: 'aborted'}));
  await tick();
  assert.equal(q.get(a.id).state, 'cancelled');
  assert.equal(q.eventsSince(0).filter(e => e.id === a.id && e.type === 'error').length, 0);
});

test('cancel of finished job is 409 and unknown job is 404', async () => {
  const {q, w} = clockQueue();
  const a = sub(q, 1);
  w.calls[0].resolve();
  await tick();
  throwsHttp(() => q.cancel(a.id), 409, 'already_finished');
  throwsHttp(() => q.cancel('job-999999'), 404, 'not_found');
  const b = sub(q, 1); q.cancel(b.id);
  throwsHttp(() => q.cancel(b.id), 409);
});

// ---------- failure, timeout, blank text ----------

test('worker failure marks the job failed and the next job runs', async () => {
  const {q, w} = clockQueue();
  const a = sub(q, 1); const b = sub(q, 2);
  w.calls[0].reject(Object.assign(new Error('x'), {code: 'out_of_memory'}));
  await tick();
  assert.equal(q.get(a.id).state, 'failed');
  assert.equal(q.get(a.id).error, 'out_of_memory');
  assert.equal(q.get(b.id).state, 'running');
  w.calls[1].reject(new Error('secret internal detail'));
  await tick();
  assert.equal(q.get(b.id).error, 'worker_error', 'free-form messages are not exposed');
  assert.equal(q.get(b.id).metFirstTokenGoal, false);
});

test('worker that throws synchronously is a failure, not a crash', async () => {
  const q = createQueue({worker: {run() { throw new Error('sync'); }}});
  const a = sub(q, 1);
  await tick();
  assert.equal(q.get(a.id).state, 'failed');
  assert.equal(q.counts.running, 0);
});

test('error code with unsafe characters is replaced by worker_error', async () => {
  const {q, w} = clockQueue();
  const a = sub(q, 1);
  w.calls[0].reject(Object.assign(new Error('x'), {code: 'has space <b>'}));
  await tick();
  assert.equal(q.get(a.id).error, 'worker_error');
});

test('timeout fails the job with "timeout", aborts the worker, and frees the slot', async () => {
  const {q, w} = clockQueue({timeoutMs: 20});
  const a = sub(q, 1); const b = sub(q, 2);
  await waitFor(() => q.get(a.id).state === 'failed');
  assert.equal(q.get(a.id).error, 'timeout');
  assert.equal(w.calls[0].ctx.signal.aborted, true);
  assert.equal(q.get(b.id).state, 'running');
  assert.equal(q.counts.running, 1);
  // late text from the timed-out job is ignored
  w.calls[0].ctx.text('late');
  assert.equal(q.get(a.id).visibleChunks, 0);
  w.calls[0].resolve();
  await tick();
  assert.equal(q.get(a.id).state, 'failed');
  await waitFor(() => q.get(b.id).state === 'failed'); // b times out too
  assert.equal(q.counts.running, 0);
});

test('blank-only text completes the job but never meets the first-token goal', async () => {
  const {q, w} = clockQueue();
  const a = sub(q, 1);
  w.calls[0].ctx.text('');
  w.calls[0].ctx.text('   ');
  w.calls[0].ctx.text('\n\t');
  w.calls[0].ctx.text(null);
  w.calls[0].ctx.text(42);
  w.calls[0].resolve();
  await tick();
  const v = q.get(a.id);
  assert.equal(v.state, 'done');
  assert.equal(v.firstTextMs, null);
  assert.equal(v.visibleChunks, 0);
  assert.equal(v.metFirstTokenGoal, false);
  const s = q.summary();
  assert.equal(s.done, 1);
  assert.equal(s.doneWithoutVisibleText, 1);
  assert.equal(s.metFirstTokenGoal, 0);
  assert.equal(s.medianFirstTextMs, null);
  assert.equal(q.eventsSince(0).some(e => e.type === 'first_text'), false);
});

test('first-token goal uses the injected clock (met at 50ms, missed at 1500ms)', async () => {
  const {q, w, clk} = clockQueue();
  const a = sub(q, 1); const b = sub(q, 2);
  clk.t = 100;
  w.calls[0].resolve(); await tick(); // b dispatched at 100
  assert.equal(q.get(b.id).waitMs, 100);
  clk.t = 150;
  w.calls[1].ctx.text('hello');
  w.calls[1].ctx.text('world');
  assert.equal(q.get(b.id).firstTextMs, 150, 'measured from arrival');
  assert.equal(q.get(b.id).visibleChunks, 2);
  w.calls[1].resolve(); await tick();
  assert.equal(q.get(b.id).metFirstTokenGoal, true);
  assert.equal(q.get(b.id).totalMs, 150);

  clk.t = 200;
  const c = sub(q, 3);
  clk.t = 1700;
  w.calls[2].ctx.text('slow');
  w.calls[2].resolve(); await tick();
  assert.equal(q.get(c.id).firstTextMs, 1500);
  assert.equal(q.get(c.id).state, 'done');
  assert.equal(q.get(c.id).metFirstTokenGoal, false);
  assert.equal(q.get(a.id).state, 'done');
  assert.equal(q.summary().metFirstTokenGoal, 1);
});

// ---------- events and retention ----------

test('event order is arrival, dispatch, first_text, completion with increasing seq', async () => {
  const {q, w} = clockQueue();
  const a = sub(q, 1);
  w.calls[0].ctx.text('a');
  w.calls[0].ctx.text('b');
  w.calls[0].resolve();
  await tick();
  const evs = q.eventsSince(0).filter(e => e.id === a.id);
  assert.deepEqual(evs.map(e => e.type), ['arrival', 'dispatch', 'first_text', 'completion']);
  const all = q.eventsSince(0);
  for (let i = 1; i < all.length; i++) assert.equal(all[i].seq, all[i - 1].seq + 1);
  assert.deepEqual(q.eventsSince(all[1].seq).map(e => e.seq), all.slice(2).map(e => e.seq));
});

test('subscribers get live events; unsubscribe and throwing listeners are dropped', async () => {
  const {q} = clockQueue();
  const got = [];
  const off = q.subscribe(e => got.push(e.type));
  q.subscribe(() => { throw new Error('bad listener'); });
  assert.equal(q.counts.listeners, 2);
  sub(q, 1);
  assert.deepEqual(got, ['arrival', 'dispatch']);
  assert.equal(q.counts.listeners, 1, 'throwing listener removed');
  off();
  sub(q, 2);
  assert.deepEqual(got, ['arrival', 'dispatch']);
  assert.equal(q.counts.listeners, 0);
});

test('finished jobs are capped at maxDone, oldest dropped, active jobs kept', async () => {
  const {q, w} = clockQueue({maxDone: 2, maxQueue: 20});
  for (let i = 0; i < 5; i++) sub(q, i + 1);
  for (let i = 0; i < 4; i++) { await tick(); w.calls[i].resolve(); await tick(); }
  // 4 finished, 1 running
  assert.equal(q.get('job-000001'), null);
  assert.equal(q.get('job-000002'), null);
  assert.equal(q.get('job-000003').state, 'done');
  assert.equal(q.get('job-000004').state, 'done');
  assert.equal(q.get('job-000005').state, 'running');
  assert.equal(q.counts.jobs, 3);
});

test('retained events are capped at maxEvents and keep the newest', () => {
  const {q} = clockQueue({maxEvents: 3, maxQueue: 20});
  for (let i = 0; i < 10; i++) sub(q, i + 1);
  assert.equal(q.counts.events, 3);
  const evs = q.eventsSince(0);
  assert.equal(evs.length, 3);
  assert.equal(evs.at(-1).seq, q.snapshot().lastSeq);
  assert.equal(evs[0].seq, evs.at(-1).seq - 2);
});

// ---------- reset and configure ----------

test('reset releases running and queued jobs, timers, and keeps ids unique', async () => {
  const {q, w} = clockQueue({timeoutMs: 30, maxQueue: 10});
  const a = sub(q, 1); sub(q, 2); sub(q, 3);
  q.reset();
  assert.equal(w.calls[0].ctx.signal.aborted, true);
  assert.equal(q.counts.running, 0);
  assert.equal(q.counts.queued, 0);
  assert.equal(q.counts.jobs, 0);
  assert.equal(q.get(a.id), null);
  assert.equal(q.eventsSince(0).at(-1).type, 'reset');
  assert.ok(q.idle());
  const before = q.snapshot().lastSeq;
  await sleep(80); // old timeout must not fire into the new epoch
  assert.equal(q.snapshot().lastSeq, before);
  w.calls[0].resolve(); await tick(); // late settlement ignored
  assert.equal(q.snapshot().lastSeq, before);
  assert.equal(sub(q, 9).id, 'job-000004', 'ids keep counting after reset');
  assert.equal(w.calls.length, 2, 'queued jobs from before reset never dispatched');
  q.close();
});

test('close releases timers and listeners', async () => {
  const {q} = clockQueue({timeoutMs: 20});
  q.subscribe(() => {});
  sub(q, 1);
  q.close();
  assert.equal(q.counts.listeners, 0);
  assert.equal(q.counts.running, 0);
});

test('configure is refused while busy and applies when idle', async () => {
  const {q, w} = clockQueue();
  sub(q, 1);
  throwsHttp(() => q.configure({policy: 'short'}), 409, 'busy');
  assert.equal(q.config().policy, 'fifo');
  w.calls[0].resolve(); await tick();
  const c = q.configure({policy: 'simple', cap: 5});
  assert.equal(c.policy, 'simple');
  assert.equal(c.cap, 5);
  assert.equal(q.eventsSince(0).at(-1).type, 'config');
  throwsHttp(() => q.configure({maxEvents: 5}), 400, 'invalid_setting');
  throwsHttp(() => q.configure({policy: 'nope'}), 400, 'invalid_policy');
  assert.equal(q.config().policy, 'simple', 'failed configure keeps old settings');
});

test('configure is refused while one job runs and another waits', async () => {
  const {q} = clockQueue();
  sub(q, 1); sub(q, 2);
  throwsHttp(() => q.configure({cap: 1}), 409);
});

// ---------- HTTP ----------

let socketsOk;
async function canListen() {
  if (socketsOk === undefined) {
    const s = http.createServer();
    socketsOk = await new Promise(res => {
      s.once('error', () => res(false));
      s.listen(0, '127.0.0.1', () => s.close(() => res(true)));
    });
  }
  return socketsOk;
}

async function withGateway(t, opts, fn) {
  if (!(await canListen())) { t.skip('sockets unavailable (EPERM); HTTP tests skipped'); return; }
  const worker = makeWorker();
  const gw = createGateway({port: 0, worker, ...opts});
  const port = await gw.listen();
  try { await fn({gw, worker, port, base: `http://127.0.0.1:${port}`}); }
  finally { await gw.close(); }
}

function raw(port, {method = 'GET', path = '/', headers = {}, body} = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, method, path, headers}, res => {
      const parts = [];
      res.on('data', c => parts.push(c));
      res.on('end', () => {
        const text = Buffer.concat(parts).toString('utf8');
        let json; try { json = JSON.parse(text); } catch { /* not json */ }
        resolve({status: res.statusCode, headers: res.headers, text, json});
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
const post = (port, path, obj, headers) => raw(port, {method: 'POST', path, headers, body: typeof obj === 'string' ? obj : JSON.stringify(obj)});

async function openSse(base) {
  const ac = new AbortController();
  const res = await fetch(base + '/events', {signal: ac.signal});
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  return {
    res, get buf() { return buf; },
    async until(re, ms = 3000) {
      const timer = setTimeout(() => ac.abort(), ms);
      try {
        while (!re.test(buf)) {
          const r = await reader.read();
          if (r.done) throw new Error('sse ended early: ' + buf);
          buf += dec.decode(r.value, {stream: true});
        }
      } finally { clearTimeout(timer); }
      return buf;
    },
    close() { ac.abort(); },
  };
}

test('HTTP: POST /jobs with prompt estimates size and never leaks prompt text', async t => {
  await withGateway(t, {}, async ({port, base}) => {
    const secret = 'TOPSECRET-' + 'z'.repeat(30); // 40 chars -> 10 tokens
    const sse = await openSse(base);
    await sse.until(/event: snapshot/);
    const r = await post(port, '/jobs', {prompt: secret});
    assert.equal(r.status, 202);
    assert.equal(r.json.inputTokens, 10);
    assert.equal(r.json.sizeSource, 'estimate_chars_div_4');
    assert.equal(r.json.state, 'running');
    assert.equal(r.json.mock, true);
    assert.ok(!r.text.includes('TOPSECRET'));

    const d = await post(port, '/jobs', {inputTokens: 77});
    assert.equal(d.status, 202);
    assert.equal(d.json.sizeSource, 'declared');
    assert.equal(d.json.state, 'queued');

    const tiny = await post(port, '/jobs', {prompt: 'a'});
    assert.equal(tiny.json.inputTokens, 1);

    await sse.until(/event: arrival[\s\S]*event: arrival[\s\S]*event: arrival/);
    const outputs = [
      (await raw(port, {path: '/jobs'})).text,
      (await raw(port, {path: '/state'})).text,
      (await raw(port, {path: '/health'})).text,
      (await raw(port, {path: '/jobs/' + r.json.id})).text,
      sse.buf,
    ];
    sse.close();
    for (const o of outputs) { assert.ok(!o.includes('TOPSECRET'), 'prompt leaked'); assert.ok(!o.includes('zzzz')); }
    const list = JSON.parse(outputs[0]);
    assert.equal(list.jobs.length, 3);
    assert.ok(list.summary);
  });
});

test('HTTP: POST /jobs size validation', async t => {
  await withGateway(t, {}, async ({port}) => {
    for (const body of [{}, {prompt: 'x', inputTokens: 5}, {prompt: ''}, {prompt: 5}, {inputTokens: 0},
      {inputTokens: 1.5}, {inputTokens: '3'}, {prompt: 'a'.repeat(200001)}]) {
      const r = await post(port, '/jobs', body);
      assert.equal(r.status, 400, JSON.stringify(body).slice(0, 40));
      assert.ok(r.json.error);
    }
    const ok = await post(port, '/jobs', {prompt: 'a'.repeat(200000)});
    assert.equal(ok.status, 202);
    assert.equal(ok.json.inputTokens, 50000);
  });
});

test('HTTP: GET and DELETE /jobs/:id', async t => {
  await withGateway(t, {}, async ({port, worker}) => {
    const a = (await post(port, '/jobs', {inputTokens: 5})).json;
    const b = (await post(port, '/jobs', {inputTokens: 6})).json;
    const g = await raw(port, {path: '/jobs/' + a.id});
    assert.equal(g.status, 200);
    assert.equal(g.json.id, a.id);
    assert.equal((await raw(port, {path: '/jobs/job-000099'})).status, 404);

    const d = await raw(port, {method: 'DELETE', path: '/jobs/' + a.id});
    assert.equal(d.status, 200);
    assert.equal(d.json.state, 'cancelled');
    assert.equal(worker.calls[0].ctx.signal.aborted, true);
    assert.equal((await raw(port, {path: '/jobs/' + b.id})).json.state, 'running');
    assert.equal((await raw(port, {method: 'DELETE', path: '/jobs/' + a.id})).status, 409);
    assert.equal((await raw(port, {method: 'DELETE', path: '/jobs/job-000099'})).status, 404);
    const q = await raw(port, {method: 'DELETE', path: '/jobs/' + b.id});
    assert.equal(q.json.state, 'cancelled');
  });
});

test('HTTP: overflow returns 429 queue_full', async t => {
  await withGateway(t, {maxQueue: 1}, async ({port}) => {
    assert.equal((await post(port, '/jobs', {inputTokens: 1})).status, 202);
    assert.equal((await post(port, '/jobs', {inputTokens: 2})).status, 202);
    const r = await post(port, '/jobs', {inputTokens: 3});
    assert.equal(r.status, 429);
    assert.equal(r.json.error, 'queue_full');
  });
  await withGateway(t, {maxQueue: 0}, async ({port}) => {
    assert.equal((await post(port, '/jobs', {inputTokens: 1})).status, 202);
    assert.equal((await post(port, '/jobs', {inputTokens: 2})).status, 429);
  });
});

test('HTTP: /health reports counters and listener cleanup after SSE disconnect', async t => {
  await withGateway(t, {}, async ({port, base}) => {
    const h = await raw(port, {path: '/health'});
    assert.equal(h.status, 200);
    assert.equal(h.json.ok, true);
    assert.equal(h.json.mock, true);
    assert.equal(h.json.listeners, 0);
    assert.equal(h.json.config.policy, 'fifo');
    const sse = await openSse(base);
    await sse.until(/event: snapshot/);
    assert.equal((await raw(port, {path: '/health'})).json.listeners, 1);
    sse.close();
    await waitFor(async () => (await raw(port, {path: '/health'})).json.listeners === 0);
  });
});

test('HTTP: /events sends a snapshot first, then live events in order', async t => {
  await withGateway(t, {}, async ({port, base, worker}) => {
    await post(port, '/jobs', {inputTokens: 5}); // exists before subscribing
    const sse = await openSse(base);
    assert.match(sse.res.headers.get('content-type'), /text\/event-stream/);
    await sse.until(/event: snapshot\ndata: .*\n\n/);
    assert.ok(sse.buf.startsWith('id: ') && sse.buf.includes('event: snapshot'), 'snapshot is first');
    const snapJson = JSON.parse(/event: snapshot\ndata: (.*)\n/.exec(sse.buf)[1]);
    assert.equal(snapJson.running.length, 1);
    assert.equal(snapJson.mock, true);

    const j2 = (await post(port, '/jobs', {inputTokens: 6})).json;
    worker.calls[0].ctx.text('hi');
    worker.calls[0].resolve();
    await sse.until(/event: completion[\s\S]*event: dispatch/);
    const types = [...sse.buf.matchAll(/^event: (\w+)$/gm)].map(m => m[1]);
    assert.deepEqual(types.slice(0, 5), ['snapshot', 'arrival', 'first_text', 'completion', 'dispatch']);
    assert.ok(sse.buf.includes(j2.id));
    // ids on the stream are monotonically increasing
    const ids = [...sse.buf.matchAll(/^id: (\d+)$/gm)].map(m => +m[1]);
    for (let i = 1; i < ids.length; i++) assert.ok(ids[i] > ids[i - 1]);
    sse.close();
  });
});

test('HTTP: bad Host is 403, bad Origin on writes is 403, same origin allowed', async t => {
  await withGateway(t, {}, async ({port}) => {
    for (const host of ['evil.example', 'evil.example:80', '127.0.0.1.evil.example', '10.0.0.1:' + port]) {
      const r = await raw(port, {path: '/health', headers: {host}});
      assert.equal(r.status, 403, host);
      assert.equal(r.json.error, 'bad_host');
    }
    assert.equal((await raw(port, {path: '/health', headers: {host: 'localhost:' + port}})).status, 200);

    const bad = await post(port, '/jobs', {inputTokens: 1}, {origin: 'http://evil.example'});
    assert.equal(bad.status, 403);
    assert.equal(bad.json.error, 'bad_origin');
    const badDel = await raw(port, {method: 'DELETE', path: '/jobs/job-000001', headers: {origin: 'http://evil.example'}});
    assert.equal(badDel.status, 403);
    const ok = await post(port, '/jobs', {inputTokens: 1}, {origin: `http://127.0.0.1:${port}`});
    assert.equal(ok.status, 202);
    const getOther = await raw(port, {path: '/health', headers: {origin: 'http://evil.example'}});
    assert.equal(getOther.status, 200, 'reads are not origin-restricted');
  });
});

test('HTTP: bad JSON is 400, non-object JSON is 400, oversized body is 413', async t => {
  await withGateway(t, {}, async ({port}) => {
    for (const body of ['{nope', '[1,2]', '"str"', 'null', '123']) {
      const r = await post(port, '/jobs', body);
      assert.equal(r.status, 400, body);
      assert.equal(r.json.error, 'bad_json');
    }
    const big = JSON.stringify({prompt: 'a'.repeat(256 * 1024 + 10)});
    let status;
    try { status = (await post(port, '/jobs', big)).status; }
    catch (e) { status = 'reset:' + e.code; }
    assert.equal(status, 413, 'oversized body must be answered with 413');
    // server still healthy afterwards
    assert.equal((await raw(port, {path: '/health'})).status, 200);
    // exactly at limit is parsed (not 413)
    const pad = 256 * 1024 - '{"inputTokens":1,"x":""}'.length;
    const edge = await post(port, '/jobs', `{"inputTokens":1,"x":"${'a'.repeat(pad)}"}`);
    assert.equal(edge.status, 202);
  });
});

test('HTTP: unknown routes and methods', async t => {
  await withGateway(t, {}, async ({port}) => {
    assert.equal((await raw(port, {path: '/nope'})).status, 404);
    assert.equal((await raw(port, {method: 'PUT', path: '/jobs'})).status, 405);
    assert.equal((await raw(port, {method: 'POST', path: '/health'})).status, 405);
  });
});

test('HTTP: config and reset endpoints respect idle rule', async t => {
  await withGateway(t, {}, async ({port}) => {
    const ok = await post(port, '/config', {policy: 'simple', cap: 2});
    assert.equal(ok.status, 200);
    assert.equal(ok.json.policy, 'simple');
    await post(port, '/jobs', {inputTokens: 1});
    assert.equal((await post(port, '/config', {policy: 'short'})).status, 409);
    const rs = await post(port, '/reset', {});
    assert.equal(rs.status, 200);
    assert.equal(rs.json.jobs.length, 0);
    assert.equal((await post(port, '/config', {policy: 'short'})).status, 200);
  });
});

test('HTTP: demo burst under simple policy bypasses the long job at most cap times', async t => {
  await withGateway(t, {}, async ({port, worker}) => {
    const r = await post(port, '/demo/burst', {policy: 'simple', cap: 2});
    assert.equal(r.status, 202);
    assert.equal(r.json.ids.length, 10);
    for (let i = 0; i < 10; i++) {
      await waitFor(() => worker.calls.length > i);
      worker.calls[i].resolve();
    }
    await waitFor(async () => (await raw(port, {path: '/state'})).json.summary.done === 10);
    const s = (await raw(port, {path: '/state'})).json;
    assert.ok(s.summary.maxBypassed <= 2, 'cap enforced end to end');
    assert.equal(s.summary.failed, 0);
  });
});

test('smoke() completes the burst with ok true', async t => {
  if (!(await canListen())) return t.skip('sockets unavailable (EPERM)');
  const r = await require('../serve').smoke();
  assert.equal(r.ok, true);
  assert.equal(r.mock, true);
  assert.equal(r.summary.done, 10);
  assert.equal(r.summary.failed, 0);
});
