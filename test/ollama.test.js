'use strict';
// MOCK TESTS: synthetic NDJSON chunks, no Ollama process or model is contacted.
// Live-model validation is PENDING.
const test = require('node:test');
const assert = require('node:assert/strict');
const {createOllamaWorker, checkOllama, createNdjsonParser} = require('../ollama-worker');
const {createQueue} = require('../queue');

const enc = new TextEncoder();
const lines = (...os) => enc.encode(os.map(o => JSON.stringify(o)).join('\n') + '\n');
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Build a fetch whose body yields the given byte chunks (optionally with a delay each).
function fakeFetch(chunks, {status = 200, delay = 0, hang = false, seen} = {}) {
  return async (url, init) => {
    if (seen) seen.push({url, init});
    if (init.signal.aborted) throw new Error('abort');
    let i = 0;
    const body = new ReadableStream({
      async pull(c) {
        if (delay) await sleep(delay);
        if (hang && i >= chunks.length) return new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new Error('abort'))));
        if (i >= chunks.length) return c.close();
        c.enqueue(chunks[i++]);
      },
      cancel() { body.cancelled = true; },
    });
    return {ok: status < 400, status, body};
  };
}
const split = (bytes, ...cuts) => { const out = []; let p = 0; for (const c of [...cuts, bytes.length]) { out.push(bytes.slice(p, c)); p = c; } return out; };

function setup(fetchFn, wopts = {}, qopts = {}) {
  const worker = createOllamaWorker({model: 'm', fetchFn, promptFor: () => 'SECRET-PROMPT', ...wopts});
  const q = createQueue({worker, ...qopts});
  return {q, worker};
}
async function settle(q, id) { for (let i = 0; i < 200 && !q.get(id).state.match(/done|failed|cancelled/); i++) await sleep(5); return q.get(id); }

test('parser: chunks split inside JSON and inside a multi-byte character', () => {
  const all = lines({response: 'héllo ', done: false}, {response: '世界 😀', done: false}, {response: '', done: true});
  const got = [];
  const p = createNdjsonParser(o => got.push(o));
  for (let i = 0; i < all.length; i++) p.push(all.slice(i, i + 1)); // every byte boundary
  p.end();
  assert.deepEqual(got.map(o => o.response), ['héllo ', '世界 😀', '']);
});

test('parser: bad JSON is an error code, final line without newline is parsed', () => {
  const p = createNdjsonParser(() => {});
  assert.throws(() => p.push('{"response":\n'), {code: 'bad_upstream_json'});
  const got = [];
  const p2 = createNdjsonParser(o => got.push(o));
  p2.push('{"done":true}'); assert.equal(got.length, 0); p2.end(); assert.equal(got.length, 1);
});

test('worker: streams split chunks to visible text; is labelled non-mock; prompt not exposed', async () => {
  const bytes = lines({response: 'Hi 😀', done: false}, {response: ' there', done: false}, {response: '', done: true});
  const seen = [];
  const {q} = setup(fakeFetch(split(bytes, 7, 21, 22, 40), {seen}));
  const events = []; q.subscribe(e => events.push(e));
  const v = q.submit({inputTokens: 5, sizeSource: 'declared'});
  const j = await settle(q, v.id);
  assert.equal(j.state, 'done'); assert.equal(j.mock, false); assert.equal(j.visibleChunks, 2);
  assert.equal(j.metFirstTokenGoal, j.firstTextMs <= q.summary().goalMs);
  assert.ok(j.firstPacketMs !== null && j.firstPacketMs <= j.firstTextMs, 'packet time recorded separately and not later');
  assert.equal(JSON.parse(seen[0].init.body).stream, true);
  assert.ok(!JSON.stringify([events, q.snapshot()]).includes('SECRET-PROMPT'));
  assert.equal(q.snapshot().mock, false);
});

test('worker: first packet before first visible text when leading packet is blank', async () => {
  const {q} = setup(fakeFetch([lines({response: '', done: false}), lines({response: 'x', done: false}), lines({done: true})], {delay: 15}));
  const j = await settle(q, q.submit({inputTokens: 1, sizeSource: 'declared'}).id);
  assert.equal(j.state, 'done');
  assert.ok(j.firstTextMs - j.firstPacketMs >= 10, `gap ${j.firstTextMs - j.firstPacketMs}`);
});

test('worker: empty output completes with no visible text and misses the goal', async () => {
  const {q} = setup(fakeFetch([lines({response: '  ', done: false}, {response: '', done: true})]));
  const j = await settle(q, q.submit({inputTokens: 1, sizeSource: 'declared'}).id);
  assert.equal(j.state, 'done'); assert.equal(j.firstTextMs, null); assert.equal(j.metFirstTokenGoal, false);
  assert.equal(q.summary().doneWithoutVisibleText, 1);
});

test('worker: upstream error line, http error, bad JSON, truncated stream and unreachable all fail with codes', async () => {
  const cases = [
    [fakeFetch([lines({response: 'a', done: false}, {error: 'model "m" not found'})]), 'upstream_error'],
    [fakeFetch([], {status: 500}), 'upstream_http_500'],
    [fakeFetch([enc.encode('{oops\n')]), 'bad_upstream_json'],
    [fakeFetch([lines({response: 'a', done: false})]), 'truncated_stream'],
    [async () => { throw new Error('ECONNREFUSED'); }, 'upstream_unreachable'],
  ];
  for (const [f, code] of cases) {
    const {q} = setup(f);
    const j = await settle(q, q.submit({inputTokens: 1, sizeSource: 'declared'}).id);
    assert.equal(j.state, 'failed'); assert.equal(j.error, code);
    assert.ok(!JSON.stringify(j).includes('not found'), 'upstream message text is not surfaced');
    assert.equal(q.counts.running, 0);
  }
});

test('worker: cancel while streaming aborts upstream and frees the slot for the next job', async () => {
  const {q} = setup(fakeFetch([lines({response: 'a', done: false})], {hang: true}));
  const a = q.submit({inputTokens: 1, sizeSource: 'declared'}), b = q.submit({inputTokens: 1, sizeSource: 'declared'});
  await sleep(30);
  assert.equal(q.get(a.id).state, 'running');
  q.cancel(a.id);
  assert.equal(q.get(a.id).state, 'cancelled'); assert.equal(q.counts.running, 1);
  assert.equal(q.get(b.id).state, 'running'); q.cancel(b.id);
  assert.equal(q.counts.running, 0);
});

test('worker: queue timeout and adapter deadline both fail the job and release the slot', async () => {
  let {q} = setup(fakeFetch([], {hang: true}), {}, {timeoutMs: 40});
  let j = await settle(q, q.submit({inputTokens: 1, sizeSource: 'declared'}).id);
  assert.equal(j.state, 'failed'); assert.equal(j.error, 'timeout'); assert.equal(q.counts.running, 0);
  ({q} = setup(fakeFetch([], {hang: true}), {deadlineMs: 30}, {timeoutMs: 5000}));
  j = await settle(q, q.submit({inputTokens: 1, sizeSource: 'declared'}).id);
  assert.equal(j.state, 'failed'); assert.equal(j.error, 'deadline'); assert.equal(q.counts.running, 0);
});

test('worker: already-aborted signal never calls fetch; non-loopback URL refused', async () => {
  let called = 0;
  const w = createOllamaWorker({model: 'm', promptFor: () => 'p', fetchFn: async () => { called++; }});
  const ac = new AbortController(); ac.abort();
  await assert.rejects(w.run({id: 'job-000001', inputTokens: 1}, {signal: ac.signal, text() {}}), {code: 'aborted'});
  assert.equal(called, 0);
  assert.throws(() => createOllamaWorker({model: 'm', promptFor: () => 'p', baseUrl: 'http://example.com:11434'}), {code: 'not_loopback'});
});

test('checkOllama: available, missing model, unreachable, non-loopback, no network use needed', async () => {
  const tags = names => async () => ({ok: true, status: 200, json: async () => ({models: names.map(name => ({name}))})});
  assert.deepEqual(await checkOllama({model: 'llama3', fetchFn: tags(['llama3:latest'])}), {available: true});
  assert.equal((await checkOllama({model: 'x', fetchFn: tags(['llama3:latest'])})).reason, 'model_not_installed');
  assert.equal((await checkOllama({model: 'x', fetchFn: async () => { throw new Error('no'); }})).reason, 'unreachable');
  assert.equal((await checkOllama({model: 'x', baseUrl: 'http://10.0.0.5:11434', fetchFn: tags(['x'])})).reason, 'not_loopback');
  assert.equal((await checkOllama({fetchFn: tags([])})).reason, 'no_model_name');
});
