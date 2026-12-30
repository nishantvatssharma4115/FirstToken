'use strict';
// The registry's champion drives live scheduling, and a repeated request creates one job. MOCK worker only.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const engine = require('../engine');
const {createQueue} = require('../queue');
const {createGateway} = require('../gateway');
const {createMockWorker} = require('../mock-worker');
const {createIdempotency} = require('../runtime/idempotency');
const {loadChampion} = require('../runtime/estimator');
const {appendEvent, emptyRegistry} = require('../mlops/registry.mjs');
const {loadModel} = require('../ml/runtime.mjs');
const {createFeatures} = require('../ml/features.mjs');

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, ms = 8000) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out: ' + fn); await sleep(5); } }
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const file = (root, ...p) => path.join(root, ...p);

// A small tree on log(prompt size): prompts below about 1,000 tokens get `small`, longer ones get `large`.
const sizeTree = (id, small, large, featureVersion = 'f1') => ({format: 1, id, kind: 'tree', featureVersion, space: 'tokens', interval: {mode: 'around', low: -.5, high: .5},
  params: {feature: [0, -2, -2], threshold: [Math.log1p(1000), -2, -2], left: [1, -1, -1], right: [2, -1, -1], value: [0, small, large]}});
const constant = (id, p50) => ({format: 1, id, kind: 'constant', featureVersion: 'f1', space: 'tokens', interval: null, params: {p50, low: p50 - 1, high: p50 + 1}});

// Writes a consistent registry whose champion is the last model, promoted in the order given.
function makeRoot(models, root = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-reg-'))) {
  const reg = emptyRegistry(); fs.mkdirSync(file(root, 'mlops'), {recursive: true});
  for (const m of models) {
    const dir = file(root, 'ml', 'artifacts', m.id); fs.mkdirSync(dir, {recursive: true});
    const body = JSON.stringify(m); fs.writeFileSync(file(dir, 'model.json'), body);
    const manifest = JSON.stringify({id: m.id, kind: m.kind, task: 'output_tokens', featureVersion: m.featureVersion, sha256: {'model.json': sha(body)}}); fs.writeFileSync(file(dir, 'manifest.json'), manifest);
    for (const old of reg.models) if (old.status === 'champion') old.status = 'retired';
    reg.models.push({id: m.id, kind: m.kind, status: 'champion', manifest: `ml/artifacts/${m.id}/manifest.json`, manifestSha256: sha(manifest), featureVersion: m.featureVersion});
    for (const type of ['registered', 'promoted']) appendEvent(reg, {at: '2026-12-30T00:00:00Z', type, model: m.id, note: 'test'});
    reg.previous = reg.champion; reg.champion = m.id;
  }
  fs.writeFileSync(file(root, 'mlops', 'registry.json'), JSON.stringify(reg));
  return root;
}
function call(port, method, p, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, method, path: p, headers}, res => { let s = ''; res.on('data', c => { s += c; }); res.on('end', () => resolve({status: res.statusCode, headers: res.headers, json: JSON.parse(s)})); });
    req.on('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
async function withGw(opts, fn) {
  const gw = createGateway({port: 0, worker: createMockWorker({msPerInputToken: 0.002, chunkMs: 2}), ...opts}), port = await gw.listen();
  try { await fn({gw, port, api: (m, p, b, h) => call(port, m, p, b, h)}); } finally { await gw.close(); }
}

/* ---------- estimator ---------- */

test('the champion\'s prediction reaches the scheduler and changes who goes next', async () => {
  const ask = async modelRoot => {
    let out;
    await withGw({modelRoot, policy: 'sjf', worker: createMockWorker({msPerInputToken: 1, chunkMs: 5})}, async ({api}) => {
      await api('POST', '/v1/jobs', {inputTokens: 900}); // keeps the only worker busy
      const small = (await api('POST', '/v1/jobs', {inputTokens: 100})).json, large = (await api('POST', '/v1/jobs', {inputTokens: 1100})).json;
      out = {small, large, state: (await api('GET', '/v1/state')).json, explain: (await api('GET', '/v1/explain')).json, registry: (await api('GET', '/v1/registry')).json};
    });
    return out;
  };
  const on = await ask(makeRoot([sizeTree('talkative-small', 500, 5)])), off = await ask(null);
  assert.deepEqual(on.state.estimator, {id: 'talkative-small', source: 'registry', reason: null});
  assert.deepEqual([on.small.predictedOutput, on.large.predictedOutput], [500, 5]);
  assert.ok(on.small.predictedLow < 500 && on.small.predictedHigh > 500, 'the interval travels too');
  assert.equal(on.state.nextId, on.large.id, 'the short prompt is expected to write a long answer, so it waits');
  assert.equal(on.explain.chosen, on.large.id); assert.match(on.explain.order[0].reason, /\b5 output tokens/, 'the explanation names the predicted length');
  assert.equal(on.registry.champion, 'talkative-small'); assert.deepEqual(on.registry.estimator, on.state.estimator);
  assert.equal(off.state.nextId, off.small.id); assert.equal(off.small.predictedOutput, null); assert.equal(off.state.estimator.source, 'fallback');
});

test('changing the champion changes predictions after a restart', async () => {
  const root = makeRoot([constant('model-a', 20)]);
  const predicted = async () => { let v; await withGw({modelRoot: root}, async ({gw, api}) => { v = [gw.estimator.id, (await api('POST', '/v1/jobs', {inputTokens: 50})).json.predictedOutput]; }); return v; };
  assert.deepEqual(await predicted(), ['model-a', 20]);
  makeRoot([constant('model-a', 20), constant('model-b', 90)], root);
  assert.deepEqual(await predicted(), ['model-b', 90]);
});

test('a tampered, missing or inconsistent model falls back, says why, and serving goes on', async () => {
  const broken = [
    [r => fs.appendFileSync(file(r, 'ml/artifacts/m/model.json'), ' '), /m was refused: model\.json does not match its recorded hash/],
    [r => { const p = file(r, 'ml/artifacts/m/'), body = JSON.stringify(constant('m', 1)); fs.writeFileSync(p + 'model.json', body); const mf = JSON.parse(fs.readFileSync(p + 'manifest.json')); mf.sha256['model.json'] = sha(body); fs.writeFileSync(p + 'manifest.json', JSON.stringify(mf)); }, /manifest\.json has changed since/],
    [r => fs.rmSync(file(r, 'ml'), {recursive: true}), /manifest\.json is missing/],
    [r => fs.writeFileSync(file(r, 'mlops/registry.json'), '{"champion": '), /not valid JSON/],
    [r => fs.writeFileSync(file(r, 'mlops/registry.json'), 'null'), /not consistent/],
    [r => fs.rmSync(file(r, 'mlops/registry.json')), /cannot be read/],
    [r => { const p = file(r, 'mlops/registry.json'), reg = JSON.parse(fs.readFileSync(p)); reg.champion = 'other'; fs.writeFileSync(p, JSON.stringify(reg)); }, /not consistent/],
  ];
  for (const [damage, reason] of broken) {
    const root = makeRoot([constant('other', 3), constant('m', 40)]); damage(root);
    await withGw({modelRoot: root}, async ({gw, api}) => {
      const s = (await api('GET', '/v1/state')).json;
      assert.equal(s.estimator.source, 'fallback'); assert.match(s.estimator.reason, reason);
      assert.deepEqual((await api('GET', '/v1/registry')).json.estimator, s.estimator);
      const {json} = await api('POST', '/v1/jobs', {inputTokens: 20});
      assert.equal(json.predictedOutput, null);
      await waitFor(() => gw.queue.inspect(json.id).state === 'done');
    });
  }
});

test('features match the training code for both versions, and only finished answers are learned from', () => {
  const rows = [[0, 700], [40, 700], [900, 3000], [2500, 710]];
  for (const version of ['f1', 'f2']) {
    const json = sizeTree('t', 9, 99, version); json.params.feature[0] = version === 'f1' ? 1 : 21; json.params.threshold[0] = version === 'f1' ? 5 : .5; // gap; same size still running
    const est = loadChampion(makeRoot([json])).create(), model = loadModel(json), f1 = engine.history(), f2 = createFeatures('f2'), seen = new Set();
    rows.forEach(([t, x], i) => {
      const got = est.predict({id: 'j' + i, arrival: t, inputTokens: x}); seen.add(got.p50);
      assert.deepEqual(got, model.predict(version === 'f1' ? f1(t, x) : f2.arrive(t, x)), version + ' row ' + i);
      if (i === 1) { est.finish('j0', t, 30); est.drop('j1'); f2.finish(t, 700, 30); f2.drop(700); }
    });
    assert.equal(seen.size, 2, 'both branches were used');
  }
  const line = {coef: Array(5).fill(0), intercept: Math.log1p(10)};
  const online = {format: 1, id: 'learner', kind: 'online', featureVersion: 'f1', space: 'log1p', interval: null, params: {mean: Array(5).fill(0), scale: Array(5).fill(1), rate: .2, low: line, p50: line, high: line}};
  const est = loadChampion(makeRoot([online])).create(), ask = id => est.predict({id, arrival: 0, inputTokens: 100}).p50;
  const first = ask('a'); est.drop('a'); assert.equal(ask('b'), first, 'a cancelled job teaches nothing');
  est.finish('b', 5, 400); assert.ok(ask('c') > first, 'a finished one does');
  est.reset(); assert.equal(ask('d'), first, 'a repeated workload starts from the same model');
});

test('the queue teaches the estimator with finished, uncut answers only; maxTokens bounds a prediction', async () => {
  const log = [];
  const estimator = {predict: t => { assert.deepEqual(Object.keys(t).sort(), ['arrival', 'id', 'inputTokens']); return {p50: 50, low: 20, high: 90}; },
    finish: (id, now, n) => log.push(['finish', id, n]), drop: id => log.push(['drop', id]), reset: () => log.push(['reset'])};
  const q = createQueue({estimator, worker: {mock: true, async run(job, ctx) { if (job.inputTokens === 3) throw new Error('x'); ctx.text('a'); ctx.usage({outputTokens: job.maxTokens ?? 7}); }}});
  const cut = q.submit({inputTokens: 1, maxTokens: 30}); assert.deepEqual([cut.predictedLow, cut.predictedOutput, cut.predictedHigh], [20, 30, 30]);
  q.submit({inputTokens: 2}); q.submit({inputTokens: 3}); q.cancel(q.submit({inputTokens: 4}).id);
  await waitFor(() => q.idle());
  assert.deepEqual(log.sort(), [['drop', 'job-000001'], ['drop', 'job-000003'], ['drop', 'job-000004'], ['finish', 'job-000002', 7]]);
  q.close();
  const bad = createQueue({estimator: {predict() { throw new Error('broken model'); }}, worker: {run: async () => {}}});
  const id = bad.submit({inputTokens: 1}).id; await waitFor(() => bad.get(id).state === 'done'); bad.close();
});

test('the shipped registry loads, and experiments use and record the estimator', async () => {
  const root = path.join(__dirname, '..'), named = JSON.parse(fs.readFileSync(file(root, 'mlops', 'registry.json'), 'utf8')).champion;
  assert.deepEqual(loadChampion(root).info, {id: named, source: 'registry', reason: null});
  await withGw({modelRoot: makeRoot([sizeTree('talkative-small', 500, 5)])}, async ({api}) => {
    const {json, status} = await api('POST', '/v1/experiments', {policies: ['short', 'sjf'], seed: 3, count: 6});
    assert.equal(status, 201); assert.equal(json.estimator, 'talkative-small');
    const order = p => json.jobs.map(j => j.results[p].startOrder);
    assert.notDeepEqual(order('short'), order('sjf'), 'predictions reach comparisons too');
  });
});

/* ---------- Idempotency-Key ---------- */

test('one key and one body make one job, also when two requests arrive together', async () => {
  await withGw({}, async ({gw, port, api}) => {
    const open = [1, 2].map(() => {
      const req = http.request({host: '127.0.0.1', port, method: 'POST', path: '/v1/jobs', headers: {'idempotency-key': 'k1'}}); req.flushHeaders();
      return {req, answer: new Promise((ok, no) => { req.on('error', no); req.on('response', r => { let s = ''; r.on('data', c => { s += c; }); r.on('end', () => ok({status: r.statusCode, headers: r.headers, json: JSON.parse(s)})); }); })};
    });
    await sleep(40); // both are being handled before either body arrives
    for (const o of open) o.req.end('{"inputTokens":40,"priority":2}');
    const rs = await Promise.all(open.map(o => o.answer));
    assert.deepEqual(rs.map(r => r.status), [202, 202]); assert.equal(rs[0].json.id, rs[1].json.id);
    assert.equal(rs.filter(r => r.headers['idempotency-replayed'] === 'true').length, 1);
    const again = await api('POST', '/v1/jobs', {priority: 2, inputTokens: 40}, {'idempotency-key': 'k1'});
    assert.equal(again.json.id, rs[0].json.id, 'the order of fields does not matter');
    assert.equal(gw.queue.totals().submitted, 1);
    const other = await api('POST', '/v1/jobs', {inputTokens: 41}, {'idempotency-key': 'k1'});
    assert.equal(other.status, 409); assert.equal(other.json.error, 'idempotency_conflict'); assert.ok(other.json.requestId);
    assert.equal((await api('POST', '/v1/jobs', {inputTokens: 40}, {'idempotency-key': 'has space'})).json.error, 'invalid_idempotency_key');
    assert.equal(gw.queue.totals().submitted, 1);
    assert.notEqual((await api('POST', '/v1/jobs', {inputTokens: 40, priority: 2})).json.id, rs[0].json.id, 'without a key every request is new');
  });
});

test('the original job is returned after the queue has forgotten it, and after a reset', async () => {
  await withGw({maxDone: 1}, async ({gw, api}) => {
    const first = (await api('POST', '/v1/jobs', {inputTokens: 5}, {'idempotency-key': 'a'})).json.id;
    await api('POST', '/v1/jobs', {inputTokens: 6}); await waitFor(() => gw.queue.idle());
    assert.equal(gw.queue.inspect(first), null, 'pruned');
    const r = await api('POST', '/v1/jobs', {inputTokens: 5}, {'idempotency-key': 'a'});
    assert.equal(r.json.id, first); assert.equal(r.json.state, 'done');
    await api('POST', '/v1/faults', {kind: 'hang'});
    const hung = (await api('POST', '/v1/jobs', {inputTokens: 7}, {'idempotency-key': 'b'})).json.id; await api('POST', '/v1/reset');
    const after = (await api('POST', '/v1/jobs', {inputTokens: 7}, {'idempotency-key': 'b'})).json;
    assert.equal(after.id, hung); assert.equal(after.state, 'cancelled'); assert.equal(gw.queue.snapshot().jobs.length, 0);
  });
});

test('a refused request does not use up its key; keys are bounded in number and age', async () => {
  await withGw({maxQueue: 0, worker: createMockWorker({msPerInputToken: 1})}, async ({gw, api}) => {
    const busy = (await api('POST', '/v1/jobs', {inputTokens: 5000})).json.id;
    assert.equal((await api('POST', '/v1/jobs', {inputTokens: 1}, {'idempotency-key': 'k'})).status, 429);
    gw.queue.cancel(busy);
    assert.equal((await api('POST', '/v1/jobs', {inputTokens: 1}, {'idempotency-key': 'k'})).status, 202);
  });
  let t = 0, n = 0; const make = () => ({id: 'job-' + ++n, state: 'queued'}), box = createIdempotency({maxKeys: 3, ttlMs: 100, now: () => t});
  for (const k of ['a', 'b', 'c', 'd', 'e']) box.once(k, {x: 1}, make);
  assert.equal(box.size, 3); assert.equal(box.once('e', {x: 1}, make).replayed, true); assert.equal(box.once('a', {x: 1}, make).replayed, false, 'the oldest keys made room');
  t = 99; assert.equal(box.once('e', {x: 1}, make).replayed, true); t = 100; assert.equal(box.once('e', {x: 2}, make).replayed, false, 'an expired key is free again'); assert.equal(box.size, 1);
});
