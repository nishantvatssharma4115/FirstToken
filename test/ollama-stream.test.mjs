// Streaming, cancellation, accounting and the hidden upstream queue, over real loopback sockets.
// SYNTHETIC SERVER (testing/fake-ollama.mjs): no Ollama process and no model is involved in any result here.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {createRequire} from 'node:module';
import {startFakeOllama} from '../testing/fake-ollama.mjs';
const require = createRequire(import.meta.url);
const {createOllamaWorker, sizedPrompt} = require('../ollama-worker.js');
const {createQueue} = require('../queue.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(check, what, ms = 8000) {
  for (const end = performance.now() + ms; !check(); await sleep(2)) if (performance.now() > end) throw new Error('timed out waiting for ' + what);
}
async function setup(t, server = {}, options = {}) {
  const ollama = await startFakeOllama(server);
  t.after(() => ollama.close());
  return {ollama, worker: createOllamaWorker({model: 'fake', baseUrl: ollama.url, ...options})};
}
function start(worker, job = {}) {
  const ac = new AbortController(), s = {ac, text: '', chunks: [], packets: 0, usage: []};
  s.done = worker.run({id: 'job-000001', inputTokens: 5, prompt: 'hi', ...job}, {signal: ac.signal, upstream: () => s.packets++,
    text: c => { s.text += c; s.chunks.push(c); }, usage: u => s.usage.push(u)}).then(() => null, e => e);
  return s;
}

test('the real prompt, chosen model and token limit arrive intact; packets cut mid-character are reassembled', async t => {
  const tokens = ['né', ' "quoted"', ' 世界', ' 😀', '\n', 'end'];
  const {ollama, worker} = await setup(t, {split: true, models: ['fake:latest', 'other:7b'], tokens});
  const prompt = 'Line one\n"two" \\ \t 世界 😀 ' + 'é'.repeat(60000);
  const a = start(worker, {prompt, model: 'other:7b', maxTokens: 5}), b = start(worker, {prompt: '  padded  '});
  assert.equal(await a.done, null); assert.equal(await b.done, null);
  const [ra, rb] = ['other:7b', 'fake'].map(m => ollama.requests.find(r => r.model === m));
  assert.equal(ra.prompt === prompt, true, 'prompt is byte for byte the same');
  assert.equal(ra.options.num_predict, 5); assert.equal(a.text, tokens.slice(0, 5).join(''));
  assert.equal(rb.prompt, '  padded  '); assert.ok(rb.options.num_predict > 0); assert.equal(b.text, tokens.join(''));
  assert.ok(a.packets > 6, 'lines really were cut into several packets');
});

test('a job without a prompt is refused before anything is sent', async t => {
  const {ollama, worker} = await setup(t);
  for (const prompt of [undefined, null, '', ' \n', 42]) {
    const e = await start(worker, {prompt}).done;
    assert.deepEqual([e.code, e.retryable], ['no_prompt', false]);
  }
  assert.equal(ollama.requests.length, 0);
});

test('sizedPrompt makes the server do work in proportion to the declared size', async t => {
  const {ollama, worker} = await setup(t, {}, {promptFor: sizedPrompt});
  const sizes = [60, 500, 4000, 4000];
  for (const [i, inputTokens] of sizes.entries()) {
    const s = start(worker, {id: 'job-00000' + i, inputTokens, prompt: undefined});
    assert.equal(await s.done, null);
    assert.ok(Math.abs(s.usage[0].promptTokens - inputTokens) <= 2, `${inputTokens} -> ${s.usage[0].promptTokens} (4 characters per token)`);
  }
  const [, , c, d] = ollama.requests.map(r => r.prompt.slice(0, 40));
  assert.notEqual(c, d, 'jobs of equal size start differently, so a prefix cache cannot hide the work');
});

test('cancelling mid-stream closes the connection and stops generation upstream', async t => {
  let socket;
  const {ollama, worker} = await setup(t, {count: 2000, tokenMs: 3}, {connect: o => (socket = net.connect(o))});
  const s = start(worker);
  await until(() => s.chunks.length >= 3, 'some text');
  const shown = s.chunks.length;
  s.ac.abort();
  const e = await s.done;
  assert.deepEqual([e.code, e.retryable], ['aborted', false]);
  assert.equal(socket.closed, true, 'run settled only after the connection was closed');
  assert.equal(s.chunks.length, shown, 'no text after cancelling');
  const r = ollama.requests[0];
  await until(() => r.closedAt !== null && ollama.generating === 0, 'the server to notice');
  const sent = r.tokensSent;
  await sleep(60);
  assert.equal(r.tokensSent, sent, 'the server produced nothing more'); assert.ok(sent < 2000);
  assert.equal(r.outcome, 'client_closed'); assert.deepEqual(s.usage, []);
});

test('cancelling a job that is still in the server\'s hidden queue takes it out of that queue', async t => {
  const {ollama, worker} = await setup(t, {parallel: 1, count: 2000, tokenMs: 3});
  const a = start(worker), b = (await until(() => ollama.generating === 1, 'first job'), start(worker));
  await until(() => ollama.queued === 1, 'second job to queue upstream');
  b.ac.abort();
  assert.equal((await b.done).code, 'aborted');
  await until(() => ollama.queued === 0, 'the hidden queue to empty');
  assert.equal(ollama.requests[1].startedAt, null);
  a.ac.abort(); await a.done;
});

test('four concurrent streams never mix text', async t => {
  const {ollama, worker} = await setup(t, {split: true, count: 25, tokenMs: 1, tokens: (body, k) => `<${body.prompt}é${k}>`});
  const names = ['alpha', 'beta', 'gamma', 'delta'], streams = names.map(prompt => start(worker, {prompt}));
  for (const [i, s] of streams.entries()) {
    assert.equal(await s.done, null);
    assert.equal(s.text, Array.from({length: 25}, (_, k) => `<${names[i]}é${k}>`).join(''));
  }
  const r = ollama.requests;
  assert.ok(Math.max(...r.map(x => x.firstByteAt)) < Math.min(...r.map(x => x.closedAt)), 'all four were streaming at the same time');
});

test('thinking and blank text are activity, not the first visible token', async t => {
  const {worker} = await setup(t, {thinking: 5, tokenMs: 20, tokens: ['', ' ', 'answer']});
  const direct = start(worker);
  assert.equal(await direct.done, null);
  assert.equal(direct.text, ' answer', 'thinking text is never handed to the user');
  assert.equal(direct.usage[0].outputTokens, 8, 'but it is counted, because it was generated');

  const q = createQueue({worker: {...worker, run: (job, ctx) => worker.run({...job, prompt: 'hi'}, ctx)}});
  const {id} = q.submit({inputTokens: 5, sizeSource: 'declared'});
  await until(() => q.get(id).state === 'done', 'the job');
  const j = q.get(id);
  assert.equal(j.visibleChunks, 1);
  assert.ok(j.firstTextMs - j.firstPacketMs >= 120, `first text ${j.firstTextMs} ms, first packet ${j.firstPacketMs} ms`); // 7 gaps of 20 ms
  q.close();
});

test('token accounting: nanoseconds become milliseconds and missing numbers stay unknown', async t => {
  const {ollama, worker} = await setup(t, {finalFields: {prompt_eval_count: 26, eval_count: 290, load_duration: 5025959000,
    prompt_eval_duration: 325953000, eval_duration: 4709213000}});
  let s = start(worker);
  assert.equal(await s.done, null);
  assert.deepEqual(s.usage, [{promptTokens: 26, outputTokens: 290, loadMs: 5025.959, promptEvalMs: 325.953, evalMs: 4709.213}]);
  ollama.set({finalFields: {prompt_eval_count: undefined, eval_duration: 'soon', load_duration: -1}});
  s = start(worker);
  assert.equal(await s.done, null);
  assert.deepEqual([s.usage[0].promptTokens, s.usage[0].evalMs, s.usage[0].loadMs], [null, null, null]);
});

test('neither prompt nor answer reaches queue events, snapshots or errors', async t => {
  const {ollama, worker} = await setup(t, {tokens: ['ANSWER-TEXT']}, {promptFor: () => 'PROMPT-TEXT'});
  const q = createQueue({worker}), events = [];
  q.subscribe(e => events.push(e));
  const ok = q.submit({inputTokens: 5, sizeSource: 'declared'}).id;
  await until(() => q.get(ok).state === 'done', 'the job');
  ollama.set({status: 400, errorText: 'cannot parse PROMPT-TEXT'});
  const bad = q.submit({inputTokens: 5, sizeSource: 'declared'}).id;
  await until(() => q.get(bad).state === 'failed', 'the failure');
  assert.equal(q.get(bad).error, 'upstream_http_400');
  assert.doesNotMatch(JSON.stringify([events, q.snapshot()]), /ANSWER-TEXT|PROMPT-TEXT/);
  ollama.set({status: 200, errorText: 'PROMPT-TEXT', errorAfter: 0});
  const e = await start(worker, {prompt: undefined}).done;
  assert.equal(e.code, 'upstream_error'); assert.doesNotMatch(e.message + e.stack, /PROMPT-TEXT/);
  q.close();
});

// The gateway chooses which job goes next, but only among jobs it still holds. Here the policy is "shortest prompt
// first" and three long jobs are followed by a short one.
//   4 gateway workers, server generates 4 at once: everyone starts at once. The baseline.
//   4 gateway workers, server generates 1 at once: all four are handed over immediately, so the gateway reports no
//     waiting, but the server works through them in arrival order. The short job comes last and the wait shows up,
//     unexplained, as a slow first token. The policy was undone.
//   1 gateway worker, server generates 1 at once: the queue forms in the gateway, the short job goes ahead of the
//     other long ones, and the wait is reported as waiting.
test('a hidden upstream queue inflates first-token time and undoes the gateway\'s ordering', async t => {
  const sizes = [400, 300, 200, 20];
  async function serve({workers, parallel}) {
    const {ollama, worker} = await setup(t, {parallel, count: 8, tokenMs: 10, msPerPromptToken: 0.1}, {promptFor: sizedPrompt});
    const q = createQueue({worker, workers, policy: 'short'}), ids = [];
    for (const inputTokens of sizes) {
      ids.push(q.submit({inputTokens, sizeSource: 'declared'}).id);
      if (workers > 1) await until(() => ollama.requests.length === ids.length, 'the server to receive it'); // fixes the arrival order
    }
    await until(() => ids.every(id => q.get(id).state === 'done'), 'all jobs');
    const jobs = ids.map(id => q.get(id));
    const servedSizes = ollama.requests.slice().sort((a, b) => a.startedAt - b.startedAt).map(r => sizes.reduce((x, y) => Math.abs(y - r.prompt.length / 4) < Math.abs(x - r.prompt.length / 4) ? y : x));
    q.close();
    return {short: jobs[3], servedSizes, hiddenWaitMs: ollama.requests.at(-1).startedAt - ollama.requests.at(-1).receivedAt};
  }
  const open = await serve({workers: 4, parallel: 4});
  const hidden = await serve({workers: 4, parallel: 1});
  const matched = await serve({workers: 1, parallel: 1});

  assert.deepEqual(hidden.servedSizes, [400, 300, 200, 20], 'arrival order, although the policy is shortest first');
  assert.deepEqual(matched.servedSizes, [400, 20, 200, 300], 'the policy decides again');
  assert.ok(hidden.hiddenWaitMs >= 200, `waited ${hidden.hiddenWaitMs} ms inside the server`); // at least 3 x 7 gaps of 10 ms
  assert.ok(hidden.short.waitMs < hidden.hiddenWaitMs / 2, `the gateway saw only ${hidden.short.waitMs} ms of waiting`);
  assert.ok(hidden.short.firstTextMs > 2 * open.short.firstTextMs, `${hidden.short.firstTextMs} ms against ${open.short.firstTextMs} ms`);
  assert.ok(matched.short.firstTextMs < hidden.short.firstTextMs, `${matched.short.firstTextMs} ms against ${hidden.short.firstTextMs} ms`);
  t.diagnostic(`short job, first token (synthetic server): open ${open.short.firstTextMs.toFixed(0)} ms, hidden queue ${hidden.short.firstTextMs.toFixed(0)} ms, matched ${matched.short.firstTextMs.toFixed(0)} ms`);
});
