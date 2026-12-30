'use strict';
// v1 API, static files, storage, faults, retry and breaker over real loopback sockets. MOCK worker only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const {createGateway, configFromEnv} = require('../gateway');
const {createQueue} = require('../queue');
const {createMockWorker} = require('../mock-worker');
const {openStore, MIGRATIONS} = require('../runtime/store');
const {transition} = require('../runtime/lifecycle');

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, ms = 8000) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out: ' + fn); await sleep(5); } }
const fast = () => createMockWorker({msPerInputToken: 0.002, chunkMs: 2});
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ft-run-')), 'sub', 'e.sqlite');
function raw(port, method, p, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, method, path: p, headers}, res => { let s = ''; res.on('data', c => { s += c; }); res.on('end', () => { let json; try { json = JSON.parse(s); } catch { /* text */ } resolve({status: res.statusCode, headers: res.headers, text: s, json}); }); });
    req.on('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
async function withGw(opts, fn) {
  const gw = createGateway({port: 0, worker: fast(), retryBaseMs: 5, ...opts}), port = await gw.listen();
  try { await fn({gw, port, api: (m, p, b, h) => raw(port, m, p, b, h)}); } finally { await gw.close(); }
}

test('v1 core routes: job lifecycle, state, explain, config, burst scenarios and consistent errors', async () => {
  await withGw({}, async ({gw, api}) => {
    const j = await api('POST', '/v1/jobs', {inputTokens: 50, tenant: 'chat', priority: 0, deadlineMs: 5000, maxTokens: 3});
    assert.equal(j.status, 202); assert.ok(j.headers['x-request-id']);
    const end = await waitFor(async () => { const r = (await api('GET', '/v1/jobs/' + j.json.id)).json; return r.state === 'done' && r; });
    assert.deepEqual(end.lifecycle.map(l => l.state), ['queued', 'running', 'streaming', 'done']);
    assert.equal(end.outputTokens, 3); assert.equal(end.worker, 'w1'); assert.equal(end.attempts, 1); assert.equal(end.metDeadline, true);
    for (const scenario of ['mixed', 'long-first', 'tenants', 'deadlines']) {
      const b = await api('POST', '/v1/demo/burst', {scenario, policy: 'edf'});
      assert.equal(b.status, 202, b.text); assert.equal(b.json.ids.length, 10);
      const x = (await api('GET', '/v1/explain')).json;
      assert.equal(x.policy, 'edf'); assert.ok(x.order.every(o => o.reason));
      const s = (await api('GET', '/v1/state')).json;
      assert.equal(s.mode, 'mock'); assert.equal(s.workers.length, 1); assert.equal(s.queued.length + s.running.length + s.summary.done, 10);
    }
    assert.equal((await api('POST', '/v1/config', {workers: 2})).json.error, 'busy');
    assert.equal((await api('POST', '/v1/reset')).json.jobs.length, 0);
    assert.equal((await api('POST', '/v1/config', {policy: 'simple', params: {cap: 5}, workers: 2})).json.params.cap, 5);
    assert.equal((await api('GET', '/v1/state')).json.workers.length, 2);
    for (const [m, p, b, status, code] of [['POST', '/v1/config', {policy: 'srpt'}, 400, 'policy_not_live'], ['POST', '/v1/config', {policy: 'fifo', params: {cap: 1}}, 400, 'invalid_params'],
      ['POST', '/v1/jobs', {inputTokens: 5, nope: 1}, 400, 'unknown_field'], ['POST', '/v1/jobs', {inputTokens: 5, tenant: 'a b'}, 400, 'invalid_tenant'], ['GET', '/v1/jobs/job-999999', undefined, 404, 'not_found'],
      ['PUT', '/v1/jobs', {}, 405, 'method_not_allowed'], ['GET', '/v1/nope', undefined, 404, 'not_found'], ['POST', '/v1/demo/burst', {scenario: 'x'}, 400, 'invalid_scenario']]) {
      const r = await api(m, p, b, {'x-request-id': 'abc'});
      assert.equal(r.status, status, p + ' ' + r.text); assert.equal(r.json.error, code); assert.equal(r.json.requestId, 'abc'); assert.ok(r.json.message);
    }
    assert.equal(gw.queue.config().policy, 'simple', 'refused settings change nothing');
  });
});

test('every live policy runs a burst; preemptive ones say why they cannot', async () => {
  await withGw({}, async ({gw, api}) => {
    const {policies} = (await api('GET', '/v1/policies')).json;
    assert.equal(policies.length, 12);
    assert.deepEqual(policies.filter(p => !p.live).map(p => p.id), ['srpt']); assert.match(policies.find(p => !p.live).liveReason, /pause/);
    for (const p of policies.filter(x => x.live)) {
      assert.equal((await api('POST', '/v1/demo/burst', {policy: p.id, scenario: 'tenants'})).status, 202, p.id);
      await waitFor(() => gw.queue.idle());
      assert.equal(gw.queue.summary().done, 10, p.id);
    }
  });
});

test('job stream carries all text in order, and text appears nowhere else', async () => {
  await withGw({}, async ({gw, api}) => {
    const {json} = await api('POST', '/v1/jobs', {prompt: 'SECRET prompt words'});
    const live = await api('GET', `/v1/jobs/${json.id}/stream`), late = await api('GET', `/v1/jobs/${json.id}/stream`);
    for (const s of [live, late]) {
      assert.match(s.headers['content-type'], /event-stream/);
      const idx = [...s.text.matchAll(/event: text\ndata: (.*)/g)].map(m => JSON.parse(m[1]));
      assert.ok(idx.length >= 6); assert.deepEqual(idx.map(t => t.i), idx.map((_, i) => i));
      assert.match(s.text, /event: usage/); assert.match(s.text, /event: end\ndata: \{"state":"done"/);
    }
    const seen = JSON.stringify([gw.queue.eventsSince(0), gw.queue.state(), (await api('GET', '/metrics')).text]);
    assert.ok(!seen.includes('[mock') && !seen.includes('SECRET'));
  });
});

test('v1 events: snapshot first, then job events that carry the job', async () => {
  await withGw({}, async ({port, api}) => {
    let buf = ''; const req = http.get({host: '127.0.0.1', port, path: '/v1/events'}, r => r.on('data', c => { buf += c; }));
    await waitFor(() => /event: snapshot/.test(buf));
    await api('POST', '/v1/jobs', {inputTokens: 5});
    await waitFor(() => /event: completion/.test(buf)); req.destroy();
    assert.deepEqual([...buf.matchAll(/^event: (\w+)/gm)].map(m => m[1]), ['snapshot', 'arrival', 'dispatch', 'first_text', 'completion']);
    assert.equal(JSON.parse(/event: completion\ndata: (.*)/.exec(buf)[1]).job.state, 'done');
  });
});

test('static files: right types and policy, nothing outside the published folders', async () => {
  await withGw({}, async ({api}) => {
    const app = await api('GET', '/app/');
    assert.equal(app.status, 200); assert.match(app.headers['content-type'], /text\/html/);
    assert.match(app.headers['content-security-policy'], /default-src 'none'/); assert.doesNotMatch(app.headers['content-security-policy'], /unsafe/);
    assert.equal((await api('GET', '/app')).headers.location, '/app/');
    for (const p of ['/lib/scheduler/index.mjs', '/lib/ml/runtime.mjs']) { const r = await api('GET', p); assert.equal(r.status, 200, p); assert.match(r.headers['content-type'], /text\/javascript/); }
    for (const p of ['/app/../queue.js', '/app/%2e%2e/%2e%2e/queue.js', '/app/..%2f..%2fqueue.js', '/lib/scheduler/..%5c..%5cqueue.js', '/lib/ml/train.py', '/lib/ml/../ml/data.py', '/app//etc/passwd', '/app/%00', '/app/%zz', '/lib/', '/app/.env', '/app/views'])
      assert.equal((await api('GET', p)).status, 404, p);
    assert.equal((await api('POST', '/app/', {})).status, 405);
  });
});

test('experiments: stored in SQLite, survive a restart, replay deterministically, export and delete', async () => {
  const dbFile = tmp(); let id;
  await withGw({dbFile}, async ({gw, api}) => {
    const e = await api('POST', '/v1/experiments', {policies: ['fifo', 'simple', 'edf'], seed: 5, count: 6, params: {cap: 2}, label: 'first'});
    assert.equal(e.status, 201, e.text); id = e.json.id;
    assert.equal(gw.store.kind, 'sqlite'); assert.deepEqual(e.json.params, {fifo: {}, simple: {cap: 2}, edf: e.json.params.edf});
    assert.equal(e.json.summary.simple.done, 6); assert.equal(gw.queue.snapshot().jobs.length, 0);
  });
  await withGw({dbFile}, async ({api}) => {
    assert.deepEqual((await api('GET', '/v1/experiments')).json.experiments.map(e => [e.id, e.label]), [[id, 'first']]);
    const r = (await api('POST', `/v1/experiments/${id}/replay`)).json;
    assert.equal(r.replay.deterministicMatch, true); assert.equal(r.parentId, id);
    const csv = await api('GET', `/v1/experiments/${id}/export?format=csv`);
    assert.equal(csv.text.trim().split('\r\n').length, 1 + 6 * 3); assert.match(csv.headers['content-disposition'], /attachment/);
    assert.equal((await api('GET', `/v1/experiments/${id}/export?format=xml`)).status, 400);
    assert.equal((await api('DELETE', '/v1/experiments/' + id)).status, 200); assert.equal((await api('GET', '/v1/experiments/' + id)).status, 404);
  });
  assert.ok(!fs.readFileSync(dbFile).includes('[mock '), 'no generated text on disk');
});

test('storage: old schema is migrated with its data; unusable or newer files are left alone', () => {
  const v1 = tmp(); fs.mkdirSync(path.dirname(v1), {recursive: true});
  const {DatabaseSync} = require('node:sqlite'); let db = new DatabaseSync(v1);
  db.exec(MIGRATIONS[0]); db.exec("PRAGMA user_version = 1; INSERT INTO experiments (created_at, label, body) VALUES ('2026-12-30T00:00:00Z', 'kept', '{\"seed\":7}')"); db.close();
  const s = openStore(v1); assert.equal(s.kind, 'sqlite'); assert.equal(s.get('exp-000001').label, 'kept'); assert.equal(s.get('exp-000001').parentId, null); s.close();
  db = new DatabaseSync(v1); assert.equal(db.prepare('PRAGMA user_version').get().user_version, MIGRATIONS.length); db.exec('PRAGMA user_version = 99'); db.close();
  assert.deepEqual([openStore(v1).kind, openStore(v1).reason], ['memory', 'newer_schema']);
  const junk = tmp(); fs.mkdirSync(path.dirname(junk), {recursive: true}); fs.writeFileSync(junk, 'not a database, but long enough to be read as one'.repeat(40));
  const before = fs.readFileSync(junk, 'utf8'); assert.equal(openStore(junk).kind, 'memory'); assert.equal(fs.readFileSync(junk, 'utf8'), before);
});

test('faults: a crash is retried before any text, a crash after text is not', async () => {
  await withGw({}, async ({gw, api}) => {
    assert.equal((await api('POST', '/v1/faults', {kind: 'nope'})).json.error, 'invalid_fault');
    await api('POST', '/v1/faults', {kind: 'crash', count: 1});
    assert.equal((await api('POST', '/v1/experiments', {seed: 1, count: 2, policies: ['fifo', 'short']})).json.error, 'faults_armed');
    const a = (await api('POST', '/v1/jobs', {inputTokens: 5})).json.id;
    const done = await waitFor(() => { const j = gw.queue.inspect(a); return j.state === 'done' && j; });
    assert.equal(done.attempts, 2); assert.equal(done.fault, 'crash'); assert.deepEqual(done.lifecycle.map(l => l.state), ['queued', 'running', 'queued', 'running', 'streaming', 'done']);
    await api('POST', '/v1/faults', {kind: 'crash', count: 1, afterChunks: 2});
    const b = (await api('POST', '/v1/jobs', {inputTokens: 5})).json.id;
    const failed = await waitFor(() => { const j = gw.queue.inspect(b); return j.state === 'failed' && j; });
    assert.equal(failed.attempts, 1, 'visible text must never be repeated'); assert.equal(failed.error, 'worker_crash');
    assert.ok(gw.queue.eventsSince(0).some(e => e.type === 'retry'));
  });
});

test('circuit breaker opens after repeated failures, blocks dispatch, then recovers', async () => {
  let fail = true, calls = 0;
  const q = createQueue({worker: {mock: true, async run(_, ctx) { calls++; if (fail) throw new Error('down'); ctx.text('ok'); }}, breakerThreshold: 3, breakerCooldownMs: 120, maxQueue: 20});
  for (let i = 0; i < 6; i++) q.submit({inputTokens: 1});
  await waitFor(() => q.state().workers[0].state === 'open');
  assert.equal(calls, 3); assert.deepEqual(q.readiness(), {ready: false, reasons: ['breaker_open', 'no_worker']});
  fail = false;
  await waitFor(() => q.idle());
  assert.equal(calls, 6); assert.equal(q.summary().done, 3); assert.equal(q.readiness().ready, true); q.close();
});

test('illegal lifecycle moves throw', () => {
  const j = {state: 'done', lifecycle: []};
  assert.throws(() => transition(j, 'running', 0), /illegal/); assert.throws(() => transition({state: 'streaming', lifecycle: []}, 'queued', 0), /illegal/);
});

test('health, readiness, metrics, models, registry and research answer; shutdown drains', async () => {
  const gw = createGateway({port: 0, worker: fast()}), port = await gw.listen(), api = (m, p, b) => raw(port, m, p, b);
  assert.equal((await api('GET', '/v1/health')).json.ok, true); assert.deepEqual((await api('GET', '/v1/ready')).json, {ready: true, reasons: []});
  assert.equal((await api('GET', '/v1/models')).json.mode, 'mock'); assert.equal((await api('GET', '/v1/registry')).status, 200);
  assert.ok(Array.isArray((await api('GET', '/v1/research')).json.reports)); assert.equal((await api('GET', '/v1/research/..%2f..%2fpackage')).status, 404);
  const id = (await api('POST', '/v1/jobs', {inputTokens: 5})).json.id;
  const closing = gw.shutdown(5000);
  assert.equal((await api('POST', '/v1/jobs', {inputTokens: 5})).json.error, 'shutting_down');
  const m = (await api('GET', '/metrics')).text; assert.match(m, /^firsttoken_jobs_submitted_total 1$/m); assert.match(m, /firsttoken_wait_seconds_bucket\{le="\+Inf"\} 1/);
  assert.equal(await closing, true); assert.ok(id);
});

test('bind address: loopback by default, extra host names only when listed, wildcards refused', async () => {
  assert.equal(configFromEnv({}).bind, '127.0.0.1');
  for (const env of [{FIRSTTOKEN_BIND: 'example.com'}, {FIRSTTOKEN_ALLOWED_HOSTS: '*'}, {FIRSTTOKEN_ALLOWED_HOSTS: 'a.example:80'}]) assert.throws(() => configFromEnv(env), /FIRSTTOKEN_/);
  await withGw({bind: '0.0.0.0', allowedHosts: configFromEnv({FIRSTTOKEN_ALLOWED_HOSTS: 'gw.test, Other.test'}).allowedHosts}, async ({port, api}) => {
    for (const [host, status] of [['127.0.0.1:' + port, 200], ['gw.test:' + port, 200], ['OTHER.test', 200], ['evil.example', 403], ['gw.test.evil.example', 403], ['0.0.0.0:' + port, 403]])
      assert.equal((await api('GET', '/v1/health', undefined, {host})).status, status, host);
    assert.equal((await api('POST', '/v1/reset', {}, {host: 'gw.test', origin: 'http://evil.example'})).status, 403);
  });
});

test('a real prompt reaches a non-mock worker, is dropped when the job ends, and is never shown', async () => {
  const seen = [];
  const worker = {mock: false, modelId: 'stub-model', health: async () => ({ok: false, reason: 'model_not_installed'}), listModels: async () => ({available: [{name: 'stub-model', sizeBytes: 5}], reason: null}),
    async run(job, ctx) { seen.push(job); ctx.text('answer'); ctx.usage({promptTokens: 4, outputTokens: 1}); }};
  await withGw({worker}, async ({gw, api}) => {
    const {json} = await api('POST', '/v1/jobs', {prompt: 'PRIVATE question', maxTokens: 9, model: 'stub-model'});
    await waitFor(() => gw.queue.inspect(json.id).state === 'done');
    assert.equal(seen[0].prompt, 'PRIVATE question'); assert.equal(seen[0].maxTokens, 9); assert.equal(seen[0].model, 'stub-model');
    assert.ok(!JSON.stringify([gw.queue.state(), gw.queue.eventsSince(0), (await api('GET', '/v1/jobs/' + json.id)).json]).includes('PRIVATE'));
    const ready = await api('GET', '/v1/ready'); assert.equal(ready.status, 503); assert.deepEqual(ready.json.reasons, ['model_not_installed']);
    assert.deepEqual((await api('GET', '/v1/models')).json, {mode: 'ollama', selected: 'stub-model', available: [{name: 'stub-model', sizeBytes: 5}], reason: null});
    assert.equal((await api('POST', '/v1/faults', {kind: 'crash'})).json.error, 'not_mock');
  });
});

test('an experiment whose caller disconnects is stopped, not stored, and live jobs run again', async () => {
  await withGw({worker: createMockWorker({msPerInputToken: 0.05, chunkMs: 20})}, async ({gw, port, api}) => {
    const req = http.request({host: '127.0.0.1', port, method: 'POST', path: '/v1/experiments'}); req.on('error', () => {});
    req.end(JSON.stringify({seed: 1, count: 20, policies: ['fifo', 'short', 'simple']})); // would take well over ten seconds
    await waitFor(() => gw.queue.state().held);
    const {json} = await api('POST', '/v1/jobs', {inputTokens: 5});
    assert.equal(json.state, 'queued'); assert.equal((await api('POST', '/v1/config', {policy: 'short'})).json.error, 'busy');
    req.destroy();
    await waitFor(() => gw.queue.inspect(json.id).state === 'done', 4000);
    assert.equal(gw.queue.state().held, null); assert.equal((await api('GET', '/v1/experiments')).json.experiments.length, 0);
  });
});

test('the scheduler weighs work with the speeds of the worker in use', () => {
  const ask = rates => {
    const q = createQueue({policy: 'sjf', worker: {mock: true, rates, run: (_, ctx) => new Promise((_ok, no) => ctx.signal.addEventListener('abort', () => no(new Error('stopped'))))},
      estimator: {predict: t => ({p50: t.inputTokens === 100 ? 50 : 5, low: 1, high: 99}), finish() {}, drop() {}, reset() {}}});
    for (const inputTokens of [1, 100, 8000]) q.submit({inputTokens});
    const first = q.inspect(q.explain().chosen).inputTokens; q.close(); return first;
  };
  assert.equal(ask(undefined), 100, 'speeds unknown: the defaults, 0.51 s against 0.72 s');
  assert.equal(ask({inputRate: 100000, outputRate: 20}), 8000, 'slow at writing: 2.50 s against 0.33 s');
  assert.equal(ask({inputRate: NaN, outputRate: 0}), 100, 'unusable speeds are ignored');
  const q = createQueue({policy: 'short', worker: createMockWorker()}); q.submit({inputTokens: 4000}); q.submit({inputTokens: 60});
  assert.match(q.explain().order[0].reason, /about 15 ms to read/, 'what this mock worker really takes'); q.close();
});

test('worker numbers are reused, but not while the old call is still stopping', async () => {
  const slow = {mock: true, run: (_, ctx) => new Promise((_ok, no) => ctx.signal.addEventListener('abort', () => setTimeout(() => no(new Error('stopped')), 30)))};
  const q = createQueue({worker: slow, workers: 2}), ids = () => q.state().workers.map(w => w.id);
  for (let round = 0; round < 4; round++) {
    const first = q.submit({inputTokens: 1}).id; q.submit({inputTokens: 2});
    q.cancel(first); await waitFor(() => q.state().workers[0].state === 'idle');
    q.reset(); q.configure({workers: 1});
    assert.deepEqual(ids(), ['w2'], 'its call has not ended, so it keeps its number');
    await waitFor(() => !q.slots.active); assert.deepEqual(ids(), ['w1']);
    q.configure({workers: 2}); assert.deepEqual(ids(), ['w1', 'w2']);
  }
  q.close();
});
