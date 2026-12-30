// Failure codes, retry advice, timeouts, model listing and health, over real loopback sockets.
// SYNTHETIC SERVER (testing/fake-ollama.mjs): no Ollama process and no model is involved in any result here.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {createRequire} from 'node:module';
import {startFakeOllama} from '../testing/fake-ollama.mjs';
const {createOllamaWorker, checkOllama, listModels} = createRequire(import.meta.url)('../ollama-worker.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function setup(t, server = {}, options = {}) {
  const ollama = await startFakeOllama(server);
  t.after(() => ollama.close().catch(() => {}));
  return {ollama, worker: createOllamaWorker({model: 'fake', baseUrl: ollama.url, ...options})};
}
async function run(worker, job = {}) {
  const chunks = [];
  const e = await worker.run({id: 'job-000001', inputTokens: 5, prompt: 'hi', ...job}, {signal: new AbortController().signal, text: c => chunks.push(c)}).then(() => null, x => x);
  return {code: e?.code ?? 'done', retryable: e?.retryable, chunks, error: e};
}

test('every upstream failure has its own code and says whether trying again can help', async t => {
  const {ollama, worker} = await setup(t);
  const clean = {status: 200, errorAfter: null, truncateAfter: null, disconnectAfter: null, thinking: 0};
  const cases = [
    [{status: 503}, 'upstream_http_503', true], [{status: 429}, 'upstream_http_429', true],
    [{status: 400}, 'upstream_http_400', false], [{status: 500}, 'upstream_http_500', false],
    [{errorAfter: 2}, 'upstream_error', false],
    [{disconnectAfter: 0}, 'upstream_read_failed', true],                 // dropped before any response
    [{disconnectAfter: 2}, 'upstream_read_failed', false],                // text was already shown
    [{truncateAfter: 2}, 'truncated_stream', false],
    [{thinking: 3, truncateAfter: 2}, 'truncated_stream', true],          // only thinking so far: nothing shown
  ];
  for (const [settings, code, retryable] of cases) {
    ollama.set({...clean, ...settings});
    const r = await run(worker);
    assert.deepEqual([r.code, r.retryable], [code, retryable], JSON.stringify(settings));
    assert.equal(r.chunks.length, code.startsWith('upstream_http') || retryable ? 0 : 2, JSON.stringify(settings) + ' text shown');
    assert.doesNotMatch(r.error.message, /synthetic failure/, 'the server\'s message is not passed on');
  }
  ollama.set(clean);
  const missing = await run(worker, {model: 'absent'});
  assert.deepEqual([missing.code, missing.retryable], ['model_not_found', false]);
  assert.equal((await run(worker)).code, 'done', 'the worker is still usable');
});

test('a full server queue is refused as 503 and is worth retrying', async t => {
  const {worker} = await setup(t, {parallel: 1, maxQueue: 0, tokenMs: 30});
  const first = run(worker);
  await sleep(40);
  const second = await run(worker);
  assert.deepEqual([second.code, second.retryable], ['upstream_http_503', true]);
  assert.equal((await first).code, 'done');
});

test('a 404 from something that is not Ollama is not reported as a missing model', async t => {
  const other = http.createServer((q, s) => { s.writeHead(404); s.end('404 page not found'); });
  await new Promise(r => other.listen(0, '127.0.0.1', r));
  t.after(() => other.close());
  const r = await run(createOllamaWorker({model: 'fake', baseUrl: 'http://127.0.0.1:' + other.address().port}));
  assert.deepEqual([r.code, r.retryable], ['upstream_http_404', false]);
});

test('a redirect is refused, so a prompt cannot be sent on to another host', async t => {
  const target = await startFakeOllama();
  t.after(() => target.close());
  const {worker} = await setup(t, {status: 307, location: target.url + '/api/generate'});
  assert.equal((await run(worker)).code, 'upstream_http_307');
  assert.equal(target.requests.length, 0);
});

test('three separate time limits, each with its own code', async t => {
  const stuck = () => Object.assign(new net.Socket(), {connecting: true}); // never finishes connecting
  const {ollama, worker} = await setup(t, {stallAfter: 0}, {connectTimeoutMs: 2000, firstTokenTimeoutMs: 80, stallTimeoutMs: 80});
  const expect = async (w, code, retryable, shown) => {
    const r = await run(w);
    assert.deepEqual([r.code, r.retryable, r.chunks.length], [code, retryable, shown]);
  };
  await expect(createOllamaWorker({model: 'fake', baseUrl: ollama.url, connect: stuck, connectTimeoutMs: 40}), 'connect_timeout', true, 0);
  assert.equal(ollama.requests.length, 0);
  await expect(worker, 'first_token_timeout', true, 0);
  ollama.set({stallAfter: 3});
  await expect(worker, 'stall_timeout', false, 3);
  ollama.set({thinking: 10});
  await expect(worker, 'stall_timeout', true, 0); // stalled while thinking: nothing shown yet
  for (let i = 0; i < 200 && ollama.openConnections; i++) await sleep(5);
  assert.equal(ollama.openConnections, 0, 'every timeout closed its connection');
  assert.ok(ollama.requests.every(r => r.outcome === 'client_closed'));
  ollama.set({stallAfter: null, thinking: 0, count: 5000, tokenMs: 5});
  const d = await run(createOllamaWorker({model: 'fake', baseUrl: ollama.url, deadlineMs: 100}));
  assert.deepEqual([d.code, d.retryable], ['deadline', false]);
});

test('a slow model load is not mistaken for a slow connection, and long thinking is not a stall', async t => {
  const {ollama, worker} = await setup(t, {loadMs: 250}, {connectTimeoutMs: 120, firstTokenTimeoutMs: 4000});
  assert.equal((await run(worker)).code, 'done');
  ollama.set({thinking: 25, tokenMs: 20}); // over 500 ms before the first visible token
  assert.equal((await run(createOllamaWorker({model: 'fake', baseUrl: ollama.url, firstTokenTimeoutMs: 400, stallTimeoutMs: 400}))).code, 'done');
});

test('models are listed with sizes, and each unusable state has its own reason', async t => {
  const {ollama, worker} = await setup(t, {models: ['fake:latest', {name: 'big:7b', size: 4e9}]}, {healthTtlMs: 0});
  assert.deepEqual(await worker.listModels(), {available: [{name: 'fake:latest', sizeBytes: 1234567}, {name: 'big:7b', sizeBytes: 4e9}], reason: null, remoteExcluded: 0});
  const reason = async (model, changes = {}) => { ollama.set(changes); const h = await worker.health({model}); assert.equal(h.ok, h.reason === null); return h.reason; };
  assert.equal(await reason('fake'), null); assert.equal(await reason('big:7b'), null);
  assert.equal(await reason('big'), 'model_not_installed');
  assert.equal(await reason('fake', {models: []}), 'no_models');
  assert.equal(await reason('fake', {tagsBody: {models: null}}), 'no_models');
  assert.equal(await reason('fake', {tagsBody: 'nonsense'}), 'bad_response');
  assert.equal(await reason('fake', {tagsBody: null, tagsStatus: 500}), 'http_500');
  ollama.set({tagsStatus: 200, tagsDelayMs: 1000});
  assert.equal((await listModels({baseUrl: ollama.url, timeoutMs: 60})).reason, 'unreachable', 'a server that does not answer in time');
  await ollama.close();
  assert.equal(await reason('fake'), 'unreachable');
  assert.deepEqual(await checkOllama({baseUrl: ollama.url, model: 'fake'}), {available: false, reason: 'unreachable'});
  assert.equal((await listModels({baseUrl: 'http://192.168.1.9:11434'})).reason, 'not_loopback');
});

test('models that run on a remote service are neither offered nor used', async t => {
  const {ollama, worker} = await setup(t, {models: ['fake:latest', 'huge:120b-cloud', {name: 'alias:latest', remote_host: 'https://example.com', remote_model: 'huge'}]});
  assert.deepEqual(await worker.listModels(), {available: [{name: 'fake:latest', sizeBytes: 1234567}], reason: null, remoteExcluded: 2});
  assert.equal((await worker.health({model: 'huge:120b-cloud'})).reason, 'remote_model');
  assert.equal((await run(worker, {model: 'huge:120b-cloud'})).code, 'remote_model');
  assert.equal(ollama.requests.length, 0);
  assert.throws(() => createOllamaWorker({model: 'x:cloud'}), {code: 'remote_model'});
});

test('health is cached briefly, shared by simultaneous callers, and forgotten when a job finds the server gone', async t => {
  const {ollama, worker} = await setup(t, {tagsDelayMs: 20}, {healthTtlMs: 60000});
  assert.deepEqual((await Promise.all([worker.health(), worker.health(), worker.listModels()])).map(r => r.reason), [null, null, null]);
  await worker.health();
  assert.equal(ollama.tagsServed, 1);
  await worker.health({fresh: true});
  assert.equal(ollama.tagsServed, 2);
  await ollama.close();
  assert.equal((await worker.health()).ok, true, 'still the cached answer');
  const r = await run(worker);
  assert.deepEqual([r.code, r.retryable], ['upstream_unreachable', true]);
  assert.equal((await worker.health()).reason, 'unreachable');
  await ollama.reopen();
  assert.equal((await worker.health({fresh: true})).ok, true);
  assert.equal((await run(worker)).code, 'done', 'works again without a restart');
});
