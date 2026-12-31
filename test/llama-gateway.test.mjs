// The whole gateway over HTTP with the llama.cpp adapter.
// SYNTHETIC SERVER (testing/fake-llama.mjs): no llama-server process and no model is involved in any result here.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import v8 from 'node:v8';
import {createRequire} from 'node:module';
import {startFakeLlama} from '../testing/fake-llama.mjs';
const require = createRequire(import.meta.url);
const {createLlamaWorker} = require('../llama-worker.js');
const {createGateway} = require('../gateway.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const neverConnects = () => Object.assign(new net.Socket(), {connecting: true});
async function until(what, ok, ms = 4000) {
  for (const end = Date.now() + ms; ;) {
    const v = await ok();
    if (v) return v;
    if (Date.now() > end) assert.fail('timed out waiting for ' + what);
    await sleep(5);
  }
}
const FINAL = ['done', 'failed', 'cancelled'];

async function setup(t, {server = {}, adapter = {}, gateway = {}, probe = true} = {}) {
  const fake = await startFakeLlama({tokenMs: 1, ...server});
  const worker = createLlamaWorker({baseUrl: fake.url, healthTtlMs: 0, ...adapter});
  if (probe) await worker.health(); // as serve.js does before it starts
  const gw = createGateway({port: 0, worker, workers: 1, retryBaseMs: 5, ...gateway});
  const base = 'http://127.0.0.1:' + await gw.listen();
  t.after(async () => { await gw.close(); await fake.close().catch(() => {}); });
  const call = async (method, path, body) => {
    const r = await fetch(base + path, {method, ...(body === undefined ? {} : {body: JSON.stringify(body)})});
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return {status: r.status, body: json, text};
  };
  const post = async body => { const r = await call('POST', '/v1/jobs', body); assert.equal(r.status, 202, r.text); return r.body.id; };
  const job = async id => (await call('GET', '/v1/jobs/' + id)).body;
  const ended = id => until(id + ' to end', async () => { const j = await job(id); return FINAL.includes(j.state) && j; });
  const run = async body => ended(await post(body));
  // Everything the stream sends until the job ends.
  const stream = async id => (await call('GET', `/v1/jobs/${id}/stream`)).text.split('\n\n').filter(b => b.includes('event: ')).map(b =>
    ({type: /event: (\w+)/.exec(b)[1], data: JSON.parse(/data: (.*)/.exec(b)[1])}));
  const answer = events => events.filter(e => e.type === 'text').map(e => e.data.text).join('');
  return {fake, worker, gw, base, call, post, job, ended, run, stream, answer};
}

test('a job over HTTP: one upstream request, the answer, exact size, engine numbers', async t => {
  const g = await setup(t);
  const id = await g.post({prompt: 'say something', temperature: 0.2, seed: 9});
  const events = await g.stream(id), j = await g.job(id);
  assert.equal(j.state, 'done');
  assert.equal(j.mock, false);
  assert.deepEqual([j.inputTokens, j.sizeSource, j.attempts, j.outputTokens, j.engine.finishReason], [32, 'tokenizer', 1, 12, 'stop']);
  assert.equal(g.answer(events).split(' ').length, 12);
  assert.ok(j.timing.released >= j.timing.generated);
  assert.equal(g.fake.state.bodies.length, 1);
});

test('model server not running: the job fails after its retries, readiness says why, nothing falls back to the mock', async t => {
  const g = await setup(t);
  await g.fake.close();
  const j = await g.run({prompt: 'anyone there'});
  assert.deepEqual([j.state, j.error, j.attempts, j.mock], ['failed', 'upstream_unreachable', 3, false]);
  const ready = await g.call('GET', '/v1/ready');
  assert.equal(ready.status, 503);
  assert.ok(ready.body.reasons.includes('unreachable') && ready.body.reasons.includes('breaker_open'), ready.text);
  const state = (await g.call('GET', '/v1/state')).body, models = (await g.call('GET', '/v1/models')).body;
  assert.deepEqual([state.mode, state.mock, models.mode, models.available], ['llama', false, 'llama', []]);
  assert.equal((await g.call('POST', '/v1/faults', {kind: 'error'})).body.error, 'not_mock');
});

test('loading (503), then ready', async t => {
  const g = await setup(t, {probe: false, gateway: {breakerThreshold: 0}});
  g.fake.state.loading = true;
  const ready = await g.call('GET', '/v1/ready');
  assert.deepEqual([ready.status, ready.body.reasons], [503, ['model_loading']]);
  const j = await g.run({prompt: 'too early'});
  assert.deepEqual([j.state, j.error, j.attempts, j.sizeSource], ['failed', 'model_loading', 3, 'estimate_chars_div_4']);
  g.fake.state.loading = false;
  assert.equal((await g.call('GET', '/v1/ready')).status, 200);
  assert.equal((await g.run({prompt: 'now'})).state, 'done');
});

test('a server that dies and comes back at the same port: breaker, readiness, recovery', async t => {
  const g = await setup(t, {gateway: {breakerCooldownMs: 150, maxRetries: 0}});
  await g.fake.close();
  for (let i = 0; i < 3; i++) assert.equal((await g.run({prompt: 'lost ' + i})).error, 'upstream_unreachable');
  assert.equal((await g.call('GET', '/v1/state')).body.workers[0].breaker, 'open');
  const held = await g.post({prompt: 'waits for the server'}); // admitted while the breaker rests
  const again = await startFakeLlama({port: g.fake.port, tokenMs: 1});
  t.after(() => again.close());
  assert.equal((await g.ended(held)).state, 'done');
  assert.equal((await g.call('GET', '/v1/ready')).status, 200);
  assert.equal((await g.call('GET', '/v1/state')).body.workers[0].breaker, 'closed');
  assert.equal(again.state.bodies.length, 1);
});

test('after the server has been away, a wrong model name and too long a prompt are still caught', async t => {
  const g = await setup(t, {server: {context: 500}, gateway: {maxRetries: 0}});
  await g.fake.close();
  assert.equal((await g.run({prompt: 'lost'})).state, 'failed');
  const again = await startFakeLlama({port: g.fake.port, tokenMs: 1, context: 500});
  t.after(() => again.close());
  const long = await g.call('POST', '/v1/jobs', {prompt: 'w '.repeat(600)});
  assert.deepEqual([long.status, long.body.error], [400, 'prompt_too_long']);
  const wrong = await g.run({prompt: 'hello', model: 'another-model'});
  assert.deepEqual([wrong.state, wrong.error, wrong.attempts], ['failed', 'model_not_found', 1]);
});

test('hangs at connect, before the first packet, and after progress', async t => {
  const a = await setup(t, {adapter: {connect: neverConnects, connectTimeoutMs: 30}});
  const c = await a.run({prompt: 'x y'});
  assert.deepEqual([c.state, c.error, c.attempts], ['failed', 'connect_timeout', 3]);
  const g = await setup(t, {adapter: {firstTokenTimeoutMs: 40, stallTimeoutMs: 40}, gateway: {breakerThreshold: 0}});
  for (const [fault, code] of [['silent', 'first_token_timeout'], ['stall', 'stall_timeout']]) {
    const j = await g.run({prompt: 'FAULT:' + fault});
    assert.deepEqual([j.state, j.error, j.attempts], ['failed', code, 3]);
  }
  await until('every connection to be closed', () => g.fake.state.active === 0 && g.fake.state.closedEarly === 6);
});

test('retry only for passing failures, and never after visible text', async t => {
  const g = await setup(t, {gateway: {breakerThreshold: 0}});
  const flaky = await g.post({prompt: 'FAULT:flaky'}), events = await g.stream(flaky), j = await g.job(flaky);
  assert.deepEqual([j.state, j.attempts, g.fake.state.bodies.length], ['done', 2, 2]);
  assert.equal(g.answer(events).split(' ').length, 12, 'the answer is not doubled');
  for (const [fault, error, attempts] of [['cut-early', 'upstream_read_failed', 3], ['crash', 'upstream_read_failed', 1], ['cut', 'truncated_stream', 1],
    ['not-json', 'bad_upstream_json', 1], ['http-500', 'upstream_http_500', 1], ['refused-midway', 'upstream_error', 1]]) {
    const before = g.fake.state.bodies.length, r = await g.run({prompt: 'FAULT:' + fault});
    assert.deepEqual([fault, r.state, r.error, r.attempts, g.fake.state.bodies.length - before], [fault, 'failed', error, attempts, attempts]);
  }
});

test('an error that quotes the prompt: the prompt appears nowhere', async t => {
  const said = [];
  for (const k of ['log', 'info', 'warn', 'error', 'debug']) t.mock.method(console, k, (...a) => said.push(a.join(' ')));
  t.mock.method(process.stderr, 'write', s => { said.push(String(s)); return true; });
  const g = await setup(t);
  g.gw.queue.subscribe(ev => said.push(JSON.stringify(ev)));
  const watch = new AbortController(), events = await fetch(g.base + '/v1/events', {signal: watch.signal});
  const reader = events.body.getReader();
  (async () => { for (let r; !(r = await reader.read()).done;) said.push(Buffer.from(r.value).toString()); })().catch(() => {});
  const id = await g.post({prompt: 'PRIVATE-7351 FAULT:refused-midway'});
  said.push(JSON.stringify(await g.stream(id)));
  assert.equal((await g.ended(id)).error, 'upstream_error');
  for (const p of ['/v1/jobs/' + id, '/v1/state', '/state', '/jobs', '/metrics', '/v1/explain', '/health', '/v1/ready']) said.push((await g.call('GET', p)).text);
  await until('the event to arrive', () => said.some(s => s.includes('job_error')));
  watch.abort();
  assert.ok(!said.join('\n').includes('PRIVATE-7351'));
});

test('empty, blank, split emoji, cut at maxTokens, longer than the context', async t => {
  const g = await setup(t, {server: {context: 500}});
  const empty = await g.run({prompt: 'FAULT:empty'});
  assert.deepEqual([empty.state, empty.outputTokens, empty.firstTextMs, empty.visibleChunks], ['done', 0, null, 0]);
  const blank = await g.post({prompt: 'FAULT:blank'}), b = await g.stream(blank), bj = await g.job(blank);
  assert.deepEqual([bj.state, bj.firstTextMs, bj.visibleChunks, g.answer(b).length], ['done', null, 0, 12]);
  const emoji = await g.stream(await g.post({prompt: 'FAULT:split-utf8'}));
  assert.ok(g.answer(emoji).includes('🌍') && !g.answer(emoji).includes('�'));
  const cut = await g.run({prompt: 'ANSWER:40', maxTokens: 5});
  assert.deepEqual([cut.state, cut.engine.finishReason, cut.outputTokens], ['done', 'length', 5]);
  const long = await g.call('POST', '/v1/jobs', {prompt: 'w '.repeat(600)});
  assert.deepEqual([long.status, long.body.error], [400, 'prompt_too_long']);
});

test('a prompt is refused when the answer limit leaves no room at all', async t => {
  const g = await setup(t, {server: {context: 1000}});
  const r = await g.call('POST', '/v1/jobs', {prompt: 'no room for this', maxTokens: 992}); // 1000 - 992 - 8 kept free = 0
  assert.deepEqual([r.status, r.body.error], [400, 'prompt_too_long']);
});

test('requests that are wrong in themselves do not open the circuit breaker for everyone else', async t => {
  const g = await setup(t, {gateway: {breakerCooldownMs: 60000}});
  for (let i = 0; i < 3; i++) assert.equal((await g.run({prompt: 'hello', model: 'no-such-model'})).error, 'model_not_found');
  assert.equal((await g.call('GET', '/v1/state')).body.workers[0].breaker, 'closed');
  assert.equal((await g.call('GET', '/v1/ready')).status, 200);
});

test('cancel while waiting, while reading and while writing', async t => {
  const g = await setup(t, {server: {slots: 1, tokenMs: 3}});
  const reading = await g.post({prompt: 'FAULT:stall'}), waiting = await g.post({prompt: 'waits'});
  await until('reading', async () => (await g.job(reading)).phase === 'reading');
  assert.equal((await g.call('DELETE', '/v1/jobs/' + waiting)).body.state, 'cancelled');
  const writing = await g.post({prompt: 'ANSWER:200'});
  assert.equal((await g.call('DELETE', '/v1/jobs/' + reading)).body.state, 'cancelled');
  await until('the slot to be given back', async () => (await g.job(reading)).timing.released !== undefined);
  await until('writing', async () => (await g.job(writing)).phase === 'writing');
  assert.equal(g.fake.state.closedEarly, 1);
  await g.call('DELETE', '/v1/jobs/' + writing);
  const next = await g.run({prompt: 'after'});
  assert.equal(next.state, 'done');
  const w = await g.job(writing), r = await g.job(reading);
  assert.ok(w.timing.released >= w.totalMs && r.timing.released >= r.totalMs);
  assert.ok(next.dispatchedAt >= w.arrivedAt + w.timing.released, 'the slot is reused only after the old call let go');
  assert.equal(g.fake.state.closedEarly, 2);
  assert.equal((await g.job(waiting)).attempts, 0);
  assert.equal(g.fake.state.bodies.length, 3, 'the job cancelled while waiting never reached the server');
});

test('many cancellations at once leave every slot free and the server idle', async t => {
  const g = await setup(t, {server: {slots: 4, tokenMs: 3}, gateway: {workers: 4}});
  const ids = await Promise.all(Array.from({length: 30}, (_, i) => g.post({prompt: 'ANSWER:200 n' + i})));
  await until('four to be writing', () => g.fake.state.active === 4);
  await Promise.all(ids.map(id => g.call('DELETE', '/v1/jobs/' + id)));
  await until('all to be released', async () => (await g.call('GET', '/v1/state')).body.workers.every(w => w.state === 'idle') && g.fake.state.active === 0);
  const state = (await g.call('GET', '/v1/state')).body;
  assert.deepEqual([state.totals.cancelled, state.queued.length, state.running.length], [30, 0, 0]);
  assert.equal(state.workers[0].breaker, 'closed');
  assert.equal((await g.run({prompt: 'still works'})).state, 'done');
});

test('no more workers than slots, and then the model server never queues', async t => {
  const g = await setup(t, {server: {slots: 2}});
  const three = await g.call('POST', '/v1/config', {workers: 3});
  assert.deepEqual([three.status, three.body.error], [400, 'too_many_workers']);
  assert.equal((await g.call('POST', '/config', {workers: 3})).body.error, 'too_many_workers');
  assert.equal((await g.call('POST', '/v1/config', {workers: 2})).status, 200);
  await Promise.all(Array.from({length: 10}, (_, i) => g.run({prompt: 'n' + i})));
  assert.deepEqual([g.fake.state.peak, g.fake.state.waitPeak], [2, 0]);
  await g.fake.close();
  await g.call('GET', '/v1/ready'); // notices that the server is away
  assert.equal((await g.call('POST', '/v1/config', {workers: 3})).body.error, 'too_many_workers');
});

test('a full queue answers 429, and a job that runs too long is stopped', async t => {
  const g = await setup(t, {gateway: {maxQueue: 1, timeoutMs: 400}});
  const first = await g.post({prompt: 'FAULT:stall'}), second = await g.post({prompt: 'next in line'});
  const third = await g.call('POST', '/v1/jobs', {prompt: 'one too many'});
  assert.deepEqual([third.status, third.body.error], [429, 'queue_full']);
  const j = await g.ended(first);
  assert.deepEqual([j.state, j.error, j.attempts], ['failed', 'timeout', 1]);
  assert.equal((await g.ended(second)).state, 'done');
  assert.equal(g.fake.state.closedEarly, 1);
});

test('leaving the stream does not cancel the job, and a very slow reader is dropped without holding it up', async t => {
  const g = await setup(t, {server: {tokenMs: 2}});
  const id = await g.post({prompt: 'ANSWER:40'}), leave = new AbortController();
  const res = await fetch(`${g.base}/v1/jobs/${id}/stream`, {signal: leave.signal});
  await res.body.getReader().read();
  leave.abort();
  const j = await g.ended(id);
  assert.deepEqual([j.state, j.outputTokens, g.fake.state.closedEarly], ['done', 40, 0]); // by design: the job goes on

  const big = await g.post({prompt: 'FAULT:big ANSWER:250'});
  let received = 0, closed = false;
  const req = http.get(`${g.base}/v1/jobs/${big}/stream`, r => { r.on('data', d => { received += d.length; }); r.pause(); r.on('error', () => {}); r.on('close', () => { closed = true; }); setTimeout(() => r.resume(), 1500).unref(); });
  req.on('error', () => {});
  t.after(() => req.destroy());
  assert.equal((await g.ended(big)).state, 'done');
  await until('the slow reader to be cut off', () => closed);
  assert.ok(received < 250 * 20000, 'not everything was buffered for it: ' + received);
});

test('shutting down in the middle of an answer: it is finished if there is time, dropped cleanly if not', async t => {
  for (const [grace, clean] of [[3000, true], [20, false]]) {
    const g = await setup(t, {server: {tokenMs: 3}});
    const id = await g.post({prompt: clean ? 'ANSWER:40' : 'ANSWER:2000', maxTokens: 2000});
    const seen = g.stream(id).catch(() => null);
    await until('writing', async () => (await g.job(id)).phase === 'writing');
    assert.equal(await g.gw.shutdown(grace), clean);
    const events = await seen;
    if (clean) assert.equal(events.at(-1).data.state, 'done');
    await until('the server to be free', () => g.fake.state.active === 0);
    assert.equal(g.fake.state.closedEarly, clean ? 0 : 1);
  }
});

test('2000 short requests leave no retained prompts, listeners or jobs', async t => {
  const g = await setup(t, {server: {slots: 8, tokenMs: 0, readMsPerToken: 0, answer: 1}, gateway: {workers: 8, maxQueue: 1000, maxDone: 20}});
  const mark = ['zq', 'RETAIN', 'zq'].join('-'); // put together here, so that the source of this file does not contain it
  for (let batch = 0; batch < 20; batch++) {
    const ids = await Promise.all(Array.from({length: 100}, (_, i) => g.post({prompt: `${mark} ${batch} ${i}`})));
    await until('the batch', () => g.gw.queue.counts.running + g.gw.queue.counts.queued === 0 && ids.length, 10000);
  }
  const {totals} = (await g.call('GET', '/v1/state')).body, health = (await g.call('GET', '/health')).body;
  assert.deepEqual([totals.done, totals.failed], [2000, 0]);
  assert.deepEqual([health.queued, health.running, health.listeners, health.retainedJobs], [0, 0, 0, 20]);
  assert.ok(health.retainedEvents <= 500);
  assert.equal((await g.call('GET', '/v1/jobs/job-000001/stream')).status, 404);
  assert.equal(g.fake.state.bodies.length, 2000);
  let tail = '', found = false;
  for await (const chunk of v8.getHeapSnapshot()) { const s = tail + chunk; found ||= s.includes(mark + ' '); tail = s.slice(-40); }
  assert.ok(!found, 'no prompt is left in memory');
});

test('the older /jobs route also gives the model the prompt that was sent, not generated filler', async () => {
  const fake = await startFakeLlama({tokenMs: 1}), worker = createLlamaWorker({baseUrl: fake.url, promptFor: () => 'filler text ANSWER:7'}); await worker.health();
  const gw = createGateway({port: 0, worker}), base = 'http://127.0.0.1:' + await gw.listen();
  try {
    const job = await fetch(base + '/jobs', {method: 'POST', body: JSON.stringify({prompt: 'my own words ANSWER:3'})}).then(r => r.json());
    for (const end = Date.now() + 3000; gw.queue.get(job.id).state !== 'done' && Date.now() < end;) await new Promise(r => setTimeout(r, 5));
    assert.equal(gw.queue.get(job.id).outputTokens, 3);
  } finally { await gw.close(); await fake.close(); }
});

test('a demo burst fits into the room the real model has, and the on-time goal can be set', async () => {
  const fake = await startFakeLlama({context: 4096, slots: 2, readMsPerToken: 0.001, tokenMs: 1}), worker = createLlamaWorker({baseUrl: fake.url, promptFor: j => 'x '.repeat(Math.max(1, j.inputTokens - 40)) + 'ANSWER:2'}); await worker.health();
  const gw = createGateway({port: 0, worker, workers: 2, goalMs: 10000}), base = 'http://127.0.0.1:' + await gw.listen();
  try {
    const {ids} = await fetch(base + '/v1/demo/burst', {method: 'POST', body: JSON.stringify({scenario: 'long-first'})}).then(r => r.json());
    for (const end = Date.now() + 8000; ids.some(i => !['done', 'failed'].includes(gw.queue.get(i).state)) && Date.now() < end;) await new Promise(r => setTimeout(r, 10));
    assert.deepEqual([...new Set(ids.map(i => gw.queue.get(i).state))], ['done']);
    assert.ok(Math.max(...ids.map(i => gw.queue.get(i).inputTokens)) <= worker.roomFor());
    const {summary} = gw.queue.snapshot(); assert.equal(summary.goalMs, 10000); assert.equal(summary.metFirstTokenGoal, ids.length);
  } finally { await gw.close(); await fake.close(); }
});
