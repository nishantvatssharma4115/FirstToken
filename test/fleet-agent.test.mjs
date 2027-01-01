// The worker's side of the fleet protocol (fleet/agent.js) against a stand-in coordinator, in one process, over real loopback sockets.
// SYNTHETIC: no model and no second process. A pause of the process is played by moving its clock forward.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createRequire} from 'node:module';
import {startFakeLlama} from '../testing/fake-llama.mjs';
import {syntheticAdapter} from '../fleet/worker.mjs';
const require = createRequire(import.meta.url);
const {createAgent} = require('../fleet/agent.js');
const {check} = require('../fleet/protocol.js');
const {createLlamaWorker} = require('../llama-worker.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(what, ok, ms = 5000) {
  for (const end = Date.now() + ms; ; await sleep(3)) { const v = await ok(); if (v) return v; if (Date.now() > end) assert.fail('timed out waiting for ' + what); }
}
const hex = n => n.toString(16).padStart(32, '0'), INCARNATION = hex(0xabc), TOKEN = 'a-token-for-tests-only';
const TIMES = {heartbeatMs: 40, selfStopMs: 3000, leaseMs: 4000};

// Checks every message with the real protocol.js and keeps the numbering rules of the coordinator. `script(name, body)` may return
// 'drop' (processed, but the answer is lost), 'refuse' (the connection breaks before it is read), a promise, or {status, json}.
async function coordinator(t) {
  const seen = {register: [], heartbeat: [], events: [], leave: [], streams: []}, applied = new Map(), held = new Set(), defects = [];
  const me = {seen, applied, script: () => undefined, pinging: true, stream: null, session: null, c: 0, stop: [],
    of: id => (applied.get(id) ?? []).map(e => e.type), text: id => (applied.get(id) ?? []).filter(e => e.type === 'text').map(e => e.text).join(''),
    command(m) { const line = {c: ++me.c, ...m}; me.stream?.write(JSON.stringify(line) + '\n'); return line; },
    start(id, job = {}) { const attempt = id + '.1.1'; me.command({type: 'start', attempt, job: {id, inputTokens: 8, ...job}}); return attempt; }};
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x'), name = u.pathname.split('/').pop();
    const answer = (status, json) => { res.writeHead(status, {'content-type': 'application/json'}); res.end(JSON.stringify(json)); };
    if (req.headers.authorization !== 'Bearer ' + TOKEN) return answer(401, {error: {code: 'unauthorized', message: 'no'}});
    if (name === 'commands') {
      seen.streams.push({session: u.searchParams.get('session'), seen: Number(u.searchParams.get('seen'))});
      res.writeHead(200); res.write('{"type":"ping"}\n'); me.stream = res; return;
    }
    let s = ''; for await (const d of req) s += d;
    let body;
    try { body = check[name](JSON.parse(s)); } catch (e) { defects.push(`${name}: ${e.message}`); return answer(400, {error: {code: e.code, message: e.message}}); }
    const order = await me.script(name, body);
    if (order === 'refuse') return res.destroy();
    seen[name].push(body);
    if (order?.status) return answer(order.status, order.json);
    let out = {};
    if (name === 'register') { me.session = hex(seen.register.length); me.c = 0; out = {session: me.session, epoch: 1, ...TIMES, ...me.times, stop: me.stop}; }
    if (name === 'heartbeat') out = {n: body.n, stop: me.stop, ack: {}};
    if (name === 'events') {
      const ack = {};
      for (const e of body.events) { const list = applied.get(e.attempt) ?? []; applied.set(e.attempt, list); if (e.seq === list.length + 1) list.push(e); ack[e.attempt] = list.length; }
      out = {ack, stale: []};
    }
    if (order === 'drop') return res.destroy();
    answer(200, out);
  });
  const ping = setInterval(() => { if (me.pinging) me.stream?.write('{"type":"ping"}\n'); }, 20);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  me.url = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { clearInterval(ping); server.closeAllConnections(); await new Promise(r => server.close(r)); assert.deepEqual(defects, [], 'the agent sent only messages that the protocol allows'); });
  return me;
}
// An adapter whose runs do exactly what the test says.
function puppet() {
  const runs = [];
  return {runs, run: (job, ctx) => new Promise((resolve, reject) => {
    const r = {job, ctx, finish: resolve, fail: reject, stubborn: false, aborted: false};
    ctx.signal.addEventListener('abort', () => { r.aborted = true; if (!r.stubborn) reject(Object.assign(new Error('aborted'), {code: 'aborted'})); });
    runs.push(r);
  })};
}
async function setup(t, options = {}, before = () => {}) {
  const c = await coordinator(t), adapter = puppet(), fatal = [], time = {skew: 0};
  before(c);
  const agent = createAgent({url: c.url, token: TOKEN, workerId: 'w1', incarnation: INCARNATION, places: 2, models: ['m'], backend: {id: 'b', places: 2}, adapter,
    clock: () => performance.now() + time.skew, onFatal: e => fatal.push(e), ...options, times: {retryMs: 15, maxRetryMs: 60, idInUseMs: 20, ...options.times}});
  t.after(() => agent.stop({graceMs: 0}));
  await agent.start();
  if (!options.stay) await until('a command stream and a heartbeat', () => c.stream && c.seen.heartbeat.length);
  return {c, adapter, agent, fatal, time};
}
const last = list => list.at(-1);

test('one attempt: numbered events from 1, nothing left to hold once it is acknowledged', async t => {
  const {c, adapter, agent} = await setup(t);
  const a = c.start('job-1', {model: 'm', planKey: 'p1'});
  const r = await until('the run', () => adapter.runs[0]);
  assert.equal(r.job.planKey, 'p1');
  await until('a heartbeat that names it', () => last(c.seen.heartbeat).holding.includes(a));
  r.ctx.headers(); r.ctx.progress({processed: 4, total: 8}); r.ctx.tokens(1); r.ctx.text('Hello '); r.ctx.text('world');
  r.ctx.usage({promptTokens: 8, outputTokens: 2, promptEvalMs: 4, evalMs: 10, finishReason: 'stop', loadMs: null}); r.finish();
  await until('done', () => last(c.of(a)) === 'done');
  assert.deepEqual(c.of(a), ['accepted', 'headers', 'progress', 'text', 'text', 'usage', 'done']);
  assert.deepEqual(c.applied.get(a).map(e => e.seq), [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(c.applied.get(a)[3].tokens, 1);
  await until('an empty hand', () => last(c.seen.heartbeat).holding.length === 0 && last(c.seen.heartbeat).stats.done === 1);
  assert.equal(last(c.seen.heartbeat).stats.outputRate, 200);
  assert.equal(agent.state().active, 0);
});

test('a start that comes again runs once: while it runs, after it ended, and with an old number', async t => { // scenario 9
  const {c, adapter} = await setup(t), a = c.start('job-1');
  await until('the run', () => adapter.runs.length === 1);
  c.start('job-1');
  c.stream.write(JSON.stringify({c: 1, type: 'start', attempt: 'job-9.1.1', job: {id: 'job-9', inputTokens: 1}}) + '\n'); // number 1 was read already
  adapter.runs[0].finish();
  await until('done', () => last(c.of(a)) === 'done');
  c.start('job-1');
  const b = c.start('job-2');
  await until('the next one', () => c.of(b).length);
  assert.deepEqual(adapter.runs.map(r => r.job.id), ['job-1', 'job-2']);
});

test('the answer to an events request is lost: every piece arrives once and in order', async t => { // scenario 11
  let drops = 3;
  const {c, adapter} = await setup(t, {}, c => { c.script = name => name === 'events' && drops-- > 0 ? 'drop' : undefined; });
  const a = c.start('job-1'), r = await until('the run', () => adapter.runs[0]);
  for (let i = 0; i < 150; i++) { r.ctx.text(i + ' '); if (i % 25 === 0) await sleep(2); }
  r.finish();
  await until('done', () => last(c.of(a)) === 'done');
  assert.equal(c.text(a), Array.from({length: 150}, (_, i) => i + ' ').join(''));
  assert.ok(c.seen.events.every(m => m.events.length <= 64));
  assert.ok(drops < 0);
});

test('a broken connection loses nothing, and the same session goes on', async t => { // scenario 12, the short way
  const {c, adapter, agent} = await setup(t), a = c.start('job-1'), r = await until('the run', () => adapter.runs[0]);
  r.ctx.text('before ');
  agent.isolate(150);
  r.ctx.text('during ');
  assert.equal(agent.state().isolated, true);
  await until('the cut to end', () => !agent.state().isolated);
  r.ctx.text('after'); r.finish();
  await until('done', () => last(c.of(a)) === 'done');
  assert.equal(c.text(a), 'before during after');
  assert.equal(c.seen.register.length, 1);
  await until('a second stream', () => c.seen.streams.length > 1);
  assert.equal(c.seen.streams[1].seen, 1, 'it says how far it has read');
});

test('after a pause longer than its limit it stops first, sends nothing of the old work, and registers again', async t => { // scenario 15
  const {c, adapter, time, agent} = await setup(t), a = c.start('job-1'), r = await until('the run', () => adapter.runs[0]);
  r.ctx.text('shown ');
  await until('the first text', () => c.of(a).length === 2);
  time.skew += TIMES.selfStopMs + 1;
  r.ctx.text('computed while frozen');
  assert.equal(r.aborted, true, 'checked its own clock before it took the text');
  assert.equal(agent.state().session, null);
  await until('a new registration', () => c.seen.register.length === 2);
  assert.equal(last(c.seen.register).incarnation, INCARNATION);
  await until('a stream in the new session', () => last(c.seen.streams).session === c.session);
  const b = c.start('job-2');
  await until('the new run', () => c.of(b).length);
  assert.equal(c.text(a), 'shown ');
  assert.deepEqual(c.of(a), ['accepted', 'text']);
});

test('a command that was waiting during a long pause is not obeyed', async t => {
  const {c, adapter, time} = await setup(t);
  time.skew += TIMES.selfStopMs + 1;
  c.start('job-1');
  await until('a new registration', () => c.seen.register.length === 2);
  assert.equal(adapter.runs.length, 0);
});

test('410 for the present session stops all work; a late 410 for an old session is ignored', async t => { // scenario 12
  const {c, adapter, time} = await setup(t);
  c.start('job-1'); const first = await until('the run', () => adapter.runs[0]);
  let release, waiting = false; const old = c.session, gate = new Promise(r => { release = r; });
  c.script = (name, body) => { if (name === 'heartbeat' && body.session === old) { waiting = true; return gate; } };
  await until('a heartbeat that gets no answer yet', () => waiting);
  time.skew += TIMES.selfStopMs + 1;
  first.ctx.text('x');
  await until('a new session', () => c.session !== old && last(c.seen.streams).session === c.session);
  const b = c.start('job-2'); await until('the second run', () => adapter.runs[1]);
  release({status: 410, json: {error: {code: 'session_ended'}, session: old}});
  await until('two more heartbeats', () => c.seen.heartbeat.filter(h => h.session !== old).length >= 2);
  assert.equal(adapter.runs[1].aborted, false); assert.equal(c.seen.register.length, 2);
  const present = c.session;
  c.script = (name, body) => name === 'heartbeat' && body.session === present ? {status: 410, json: {error: {code: 'session_ended'}, session: present}} : undefined;
  await until('the work to stop', () => adapter.runs[1].aborted);
  await until('a third registration', () => c.seen.register.length === 3);
  assert.ok(!c.of(b).includes('cancelled'), 'nothing is reported about work that was given up');
});

test('an id that is in use is asked for again until it is free; `replaces` is named until the first success only', async t => { // scenario 13
  let refusals = 3;
  const {c, time, adapter} = await setup(t, {replaces: hex(0xdead)}, c => { c.script = name => name === 'register' && refusals-- > 0 ? {status: 409, json: {error: {code: 'id_in_use', message: ''}}} : undefined; });
  assert.equal(c.seen.register.length, 4);
  assert.ok(c.seen.register.every(r => r.replaces === hex(0xdead)));
  time.skew += TIMES.selfStopMs + 1;
  await until('another registration', () => c.seen.register.length === 5);
  assert.equal(last(c.seen.register).replaces, undefined);
  assert.equal(adapter.runs.length, 0);
});

test('a wrong token or a wrong kind ends the worker instead of a loop', async t => {
  const a = await setup(t, {token: 'something else', stay: true});
  await until('the end', () => a.fatal.length);
  assert.equal(a.fatal[0].status, 401); assert.equal(a.agent.state().phase, 'stopped');
  const b = await setup(t, {stay: true}, c => { c.script = () => ({status: 409, json: {error: {code: 'wrong_kind', message: ''}}}); });
  await until('the end', () => b.fatal.length);
  assert.equal(b.fatal[0].code, 'wrong_kind');
});

test('what it cannot take it refuses, with the reason', async t => {
  const {c, adapter} = await setup(t);
  const other = c.start('job-1', {model: 'another'});
  c.start('job-2'); c.start('job-3'); const full = c.start('job-4');
  await until('two refusals', () => c.of(other).length && c.of(full).length);
  assert.equal(c.applied.get(other)[0].reason, 'model'); assert.equal(c.applied.get(full)[0].reason, 'full');
  c.command({type: 'drain'});
  adapter.runs[0].finish();
  await until('the drain in a heartbeat', () => last(c.seen.heartbeat).draining);
  const late = c.start('job-5');
  await until('a refusal', () => c.of(late).length);
  assert.equal(c.applied.get(late)[0].reason, 'draining');
  assert.equal(adapter.runs[1].aborted, false, 'what runs goes on');
  c.command({type: 'resume'});
  await until('the end of the drain', () => !last(c.seen.heartbeat).draining);
});

test('cancel: confirmed when the run has really ended, also for an attempt it never heard of', async t => { // scenario 6
  const {c, adapter} = await setup(t), a = c.start('job-1'), r = await until('the run', () => adapter.runs[0]);
  r.stubborn = true;
  c.command({type: 'cancel', attempt: a}); c.command({type: 'cancel', attempt: 'job-7.1.3'});
  await until('the unknown one', () => c.of('job-7.1.3').length);
  assert.deepEqual(c.of('job-7.1.3'), ['cancelled']);
  assert.equal(r.aborted, true);
  assert.deepEqual(c.of(a), ['accepted'], 'the place is still taken');
  r.fail(Object.assign(new Error(), {code: 'aborted'}));
  await until('the confirmation', () => last(c.of(a)) === 'cancelled');
});

test('a run that does not stop makes the worker not ready until it lets go', async t => {
  const {c, adapter} = await setup(t, {times: {stuckMs: 30}}), a = c.start('job-1'), r = await until('the run', () => adapter.runs[0]);
  r.stubborn = true;
  c.command({type: 'cancel', attempt: a});
  await until('not ready', () => last(c.seen.heartbeat).ready === false);
  const b = c.start('job-2');
  await until('a refusal', () => c.of(b).length);
  assert.equal(c.applied.get(b)[0].reason, 'not_ready');
  r.finish();
  await until('ready again', () => last(c.seen.heartbeat).ready);
});

test('output that nobody takes ends the attempt with output_backlog, and what was kept still arrives in order', async t => {
  const {c, adapter} = await setup(t);
  c.script = name => name === 'events' ? 'refuse' : undefined;
  const a = c.start('job-1'), r = await until('the run', () => adapter.runs[0]), piece = 'x'.repeat(40000);
  for (let i = 0; i < 10 && !r.aborted; i++) r.ctx.text(piece);
  assert.equal(r.aborted, true);
  c.script = () => undefined;
  await until('the failure', () => last(c.of(a)) === 'failed');
  const end = last(c.applied.get(a)), length = c.text(a).length;
  assert.deepEqual([end.code, end.retryable], ['output_backlog', false]);
  assert.ok(length > 200000 && length <= 256 * 1024, String(length));
});

test('a command stream without a sound is opened again, from where it stopped', async t => { // scenario 10
  const {c, adapter} = await setup(t);
  c.start('job-1'); await until('the run', () => adapter.runs.length);
  c.pinging = false;
  await until('a new stream', () => c.seen.streams.length > 1);
  assert.equal(c.seen.streams[1].seen, 1); assert.equal(c.seen.streams[1].session, c.seen.streams[0].session);
  c.pinging = true;
  assert.equal(adapter.runs[0].aborted, false);
});

test('attempts the coordinator does not want any more are stopped without a report', async t => {
  const {c, adapter} = await setup(t), a = c.start('job-1'), r = await until('the run', () => adapter.runs[0]);
  c.stop = [a];
  await until('the stop', () => r.aborted);
  await until('an empty hand', () => last(c.seen.heartbeat).holding.length === 0);
  assert.deepEqual(c.of(a), ['accepted']);
});

test('stop: finishes what runs, delivers it, says goodbye', async t => { // scenario 24
  const {c, adapter, agent} = await setup(t), a = c.start('job-1'), r = await until('the run', () => adapter.runs[0]);
  const gone = agent.stop({graceMs: 5000});
  await until('the drain in a heartbeat', () => last(c.seen.heartbeat).draining);
  assert.equal(c.seen.leave.length, 0);
  r.ctx.text('end'); r.finish(); await gone;
  assert.deepEqual(c.of(a), ['accepted', 'text', 'done']);
  assert.equal(c.seen.leave.length, 1);
});

test('synthetic text depends on the job, not on the process, its speed or its name; crashes repeat with the seed', async () => {
  const run = async (adapter, job) => { let s = ''; try { await adapter.run(job, {signal: new AbortController().signal, text: x => { s += x; }}); } catch (e) { s += e.code; } return s; };
  const a = syntheticAdapter({speed: 50, seed: 'w1'}), b = syntheticAdapter({speed: 25, seed: 'w2'}), job = {id: 'job-1', inputTokens: 40, planKey: 'p3'};
  b.slow(2);
  const text = await run(a, job);
  assert.ok(text.length > 20);
  assert.equal(await run(b, job), text); assert.equal(await run(b, {...job, id: 'job-900'}), text);
  const pattern = async () => { const x = syntheticAdapter({speed: 100, fail: 0.5, seed: 's'}), out = []; for (let i = 0; i < 12; i++) out.push((await run(x, {...job, inputTokens: 1})).includes('worker_crash')); return out; };
  const p = await pattern();
  assert.deepEqual(await pattern(), p); assert.ok(p.includes(true) && p.includes(false));
});

test('with the llama.cpp adapter: text and usage arrive, and it is not ready while the model server is not', async t => {
  const fake = await startFakeLlama({slots: 2, tokenMs: 1}); t.after(() => fake.close());
  const llama = createLlamaWorker({baseUrl: fake.url, healthTtlMs: 10}); await llama.health();
  const {c} = await setup(t, {adapter: llama, kind: 'llama', models: ['fake-model'], places: 9});
  assert.equal(last(c.seen.register).places, 2, 'never more than the model server has');
  const a = c.start('job-1', {prompt: 'hello there ANSWER:5', model: 'fake-model', generation: {temperature: 0, seed: 1}});
  await until('the end', () => ['done', 'failed'].includes(last(c.of(a))));
  assert.equal(last(c.of(a)), 'done'); assert.equal(c.text(a), 'word1 word2 word3 word4 word5');
  assert.equal(c.applied.get(a).find(e => e.type === 'usage').outputTokens, 5);
  fake.state.loading = true;
  await until('not ready', () => last(c.seen.heartbeat).ready === false);
  fake.state.loading = false;
  await until('ready again', () => last(c.seen.heartbeat).ready);
});
