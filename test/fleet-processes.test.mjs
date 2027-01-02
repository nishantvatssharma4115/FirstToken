// Coordinator, queue, store and real worker processes: what happens when one of them dies, freezes, comes back or repeats itself.
// The numbers are those of the failure suite in SESSION_02_DECISIONS.md. SYNTHETIC work: the processes wait instead of computing.
// Where a scenario needs one exact message at one exact moment, a hand-driven worker (Hand) speaks the protocol instead of a process.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {startFakeLlama} from '../testing/fake-llama.mjs';
const require = createRequire(import.meta.url);
const {createQueue} = require('../queue.js');
const {plan} = require('../mock-worker.js');
const {createFleet} = require('../fleet/fleet.js');
const {createRegistry} = require('../fleet/registry.js');
const {createRouter} = require('../fleet/router.js');
const {openFleetStore} = require('../fleet/store.js');

const WORKER = fileURLToPath(new URL('../fleet/worker.mjs', import.meta.url)), TOKEN = 'a-token-for-tests-only';
const TIMES = {heartbeatMs: 100, suspectMs: 300, selfStopMs: 900, leaseMs: 1200, startMs: 500, marginMs: 200};
// A busy computer may need longer than 500 ms to start and confirm. Then the attempt is given out again, rightly, before any text. Where that is not
// the subject, it must not decide the test: on GitHub it once did.
const PATIENT = {startMs: 5000};
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(what, ok, ms = 8000) {
  for (const end = Date.now() + ms; ; await sleep(3)) { const v = await ok(); if (v) return v; if (Date.now() > end) assert.fail('timed out waiting for ' + what); }
}
const expectedText = (inputTokens, planKey = 'p1') => { const {chunks} = plan({id: 'job-000001', inputTokens, planKey}); return Array.from({length: chunks}, (_, i) => `[mock ${i + 1}/${chunks}] `).join(''); };

// A worker that does and says exactly what the test wants.
class Hand {
  constructor(sys, workerId, {deaf = false, backend = workerId, places = 1} = {}) {
    Object.assign(this, {sys, workerId, deaf, places, backend: {id: backend, places}, incarnation: randomBytes(16).toString('hex'), session: null, n: 0, seen: 0, commands: [], pings: 0, holding: new Set(), seqs: new Map(), stop: []});
    sys.hands.push(this);
  }
  async call(name, body, headers = {}) {
    const r = await fetch(`${this.sys.url}/fleet/v1/${name}`, {method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), signal: AbortSignal.timeout(3000),
      headers: {authorization: 'Bearer ' + TOKEN, 'x-fleet-protocol': '1', 'content-type': 'application/json', ...headers}});
    return {status: r.status, json: await r.json()};
  }
  async register(more = {}) {
    const r = await this.call('register', {workerId: this.workerId, incarnation: this.incarnation, places: this.places, models: ['m'], kind: 'synthetic', backend: this.backend, ready: true, holding: [...this.holding], ...more});
    if (r.status === 200) { this.session = r.json.session; this.seen = 0; }
    return r;
  }
  async open(seen = this.seen) {
    this.stream?.destroy();
    const req = this.stream = http.get(`${this.sys.url}/fleet/v1/commands?session=${this.session}&seen=${seen}`, {agent: false, headers: {authorization: 'Bearer ' + TOKEN, 'x-fleet-protocol': '1'}});
    req.on('error', () => {});
    const [res] = await once(req, 'response'); let rest = '';
    res.on('error', () => {});
    res.on('data', d => {
      const lines = (rest + d).split('\n'); rest = lines.pop();
      for (const m of lines.map(l => JSON.parse(l))) {
        if (m.type === 'ping') { this.pings++; continue; }
        this.commands.push(m);
        if (this.deaf) continue;
        this.seen = Math.max(this.seen, m.c);
        if (m.type === 'start') this.holding.add(m.attempt);
      }
    });
  }
  beat(more = {}) { return this.call('heartbeat', {session: this.session, n: ++this.n, ready: true, places: this.places, holding: [...this.holding], draining: false, seen: this.seen, stats: {active: 0, done: 0, failed: 0}, ...more}); }
  async start() {
    assert.equal((await this.register()).status, 200);
    await this.open(); await this.beat();
    this.timer = setInterval(() => this.beat().catch(() => {}), TIMES.heartbeatMs);
    return this;
  }
  silence() { clearInterval(this.timer); this.stream?.destroy(); }
  started(k = 0) { return until('a start command', () => this.commands.filter(m => m.type === 'start')[k]); }
  say(attempt, ...list) { // list: 'type' or {type, ...}
    const events = list.map(e => { const seq = (this.seqs.get(attempt) ?? 0) + 1; this.seqs.set(attempt, seq); return {attempt, seq, ...(typeof e === 'string' ? {type: e} : e)}; });
    return this.call('events', {session: this.session, events});
  }
  async finish(attempt, ...list) { const r = await this.say(attempt, ...list); this.holding.delete(attempt); await this.beat(); return r; }
}

// One coordinator in this process and its workers. Whatever happens, no process is left behind.
function scenario(name, options, body) {
  test(name, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'firsttoken-fleet-')), children = [], events = [], answers = new Map(), fatal = [];
    const store = openFleetStore(path.join(dir, 'fleet.sqlite')), journal = options.journal?.(store) ?? store, kind = options.kind ?? 'synthetic';
    const registry = createRegistry({times: {...TIMES, ...options.times}, breaker: {threshold: 0}});
    const fleet = createFleet({store, registry, router: createRouter(), kind, token: TOKEN, port: 0, rates: {inputRate: 4000, outputRate: 33}});
    const queue = createQueue({worker: fleet, journal, fatal: e => { fatal.push(e); fleet.halt(e); }, policy: 'fifo', workers: 2, maxRetries: 2, retryBaseMs: 20, timeoutMs: 20000, stopGraceMs: 5000, ...options.queue,
      observe: e => events.push(e), output: (type, id, data) => { if (type === 'text') answers.set(id, [...answers.get(id) ?? [], data]); }});
    fleet.onEvent((type, data) => queue.emit(type, data));
    const sys = {fleet, registry, queue, store, events, fatal, hands: [], url: `http://127.0.0.1:${await fleet.listen()}`,
      spawn(id, ...args) {
        const child = fork(WORKER, ['--id', id, ...args], {stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: {...process.env, FIRSTTOKEN_FLEET_URL: sys.url, FIRSTTOKEN_FLEET_TOKEN: TOKEN}});
        child.hello = once(child, 'message').then(([m]) => m); child.ended = once(child, 'exit');
        children.push(child); return child;
      },
      worker: id => fleet.snapshot().workers.find(w => w.workerId === id),
      is: (id, state) => until(`${id} ${state}`, () => sys.worker(id)?.state === state),
      job: id => queue.inspect(id), text: id => (answers.get(id) ?? []).map(d => d.text).join(''), pieces: id => (answers.get(id) ?? []).map(d => d.i),
      submit: (inputTokens = 40) => queue.submit({inputTokens}).id,
      end: id => until(`the end of ${id}`, () => ['done', 'failed', 'cancelled'].includes(queue.inspect(id).state) && queue.inspect(id)),
      accepted: id => until('the accepted start', () => fleet.snapshot().workers.find(w => w.startedJobs.some(j => j.id === id && j.accepted))?.workerId),
      writing: id => until('the first text', () => queue.inspect(id).state === 'streaming' && queue.inspect(id).assignment.worker)};
    try { await body(sys); }
    finally {
      for (const h of sys.hands) h.silence();
      for (const c of children) if (c.exitCode === null && c.signalCode === null) { c.kill('SIGCONT'); c.kill('SIGKILL'); await c.ended; }
      queue.close(); await fleet.close(); store.close();
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });
}

/* ---------- real processes ---------- */

scenario('1: killed before it could accept: done by another worker, 2 attempts', {}, async s => {
  const w1 = s.spawn('w1'); await s.is('w1', 'ready');
  w1.kill('SIGSTOP');
  const id = s.submit();
  assert.equal(s.job(id).assignment?.worker, 'w1');
  w1.kill('SIGKILL'); await w1.ended;
  s.spawn('w2');
  const j = await s.end(id);
  assert.deepEqual([j.state, j.attempts, j.assignment.worker], ['done', 2, 'w2']);
  assert.equal(s.text(id), expectedText(40));
});

scenario('2: killed while it reads the prompt: done by the other worker, text once', {times: PATIENT}, async s => {
  const procs = {w1: s.spawn('w1'), w2: s.spawn('w2')}; await s.is('w1', 'ready'); await s.is('w2', 'ready');
  const id = s.submit(2400), victim = await s.accepted(id);
  assert.equal(s.text(id), '');
  procs[victim].kill('SIGKILL');
  const j = await s.end(id);
  assert.deepEqual([j.state, j.attempts, j.charged, j.lastError], ['done', 2, 2, 'lease_expired']);
  assert.notEqual(j.assignment.worker, victim);
  assert.equal(s.text(id), expectedText(2400));
  assert.equal(s.worker(victim).state, 'unreachable');
});

scenario('3: killed after text: failed, never run again although another worker is free', {times: PATIENT}, async s => {
  const procs = {w1: s.spawn('w1', '--speed', '0.3'), w2: s.spawn('w2', '--speed', '0.3')}; await s.is('w1', 'ready'); await s.is('w2', 'ready');
  const id = s.submit();
  procs[await s.writing(id)].kill('SIGKILL');
  const j = await s.end(id);
  assert.deepEqual([j.state, j.error, j.attempts], ['failed', 'interrupted_after_output', 1]);
  const attempts = s.store.job(id).attemptLog;
  assert.deepEqual(attempts.map(a => a.state), ['lost']);
});

scenario('12: cut off for a moment, shorter than its limit: the attempt goes on, 1 attempt, nothing missing', {times: PATIENT}, async s => {
  const w1 = s.spawn('w1', '--speed', '0.5'); await s.is('w1', 'ready');
  const id = s.submit(); await s.writing(id);
  const before = s.job(id).assignment.attempt;
  w1.send({type: 'isolate', ms: 400});
  const j = await s.end(id);
  assert.equal(j.assignment.attempt, before, 'the same attempt, not a new one');
  assert.deepEqual([j.state, j.attempts], ['done', 1]);
  assert.equal(s.text(id), expectedText(40));
  assert.deepEqual(s.pieces(id), s.pieces(id).map((_, i) => i));
  assert.equal(s.fleet.snapshot().counters.registrations, 1);
});

scenario('a start that is confirmed too late is given out again, and the text still comes once', {}, async s => {
  const w1 = s.spawn('w1'); await s.is('w1', 'ready');
  w1.kill('SIGSTOP');
  const id = s.submit(); await until('the loss of the start', () => s.events.some(e => e.type === 'attempt_lost'));
  assert.equal(s.text(id), ''); w1.kill('SIGCONT');
  const j = await s.end(id), log = s.store.job(id).attemptLog;
  assert.equal(j.state, 'done'); assert.equal(s.text(id), expectedText(40));
  assert.deepEqual([log[0].state, log[0].why, log[0].charged], ['lost', 'start_unconfirmed', false]);
});

scenario('13: a second process with the same id is refused, and the first one is not affected', {times: PATIENT}, async s => {
  s.spawn('w1'); await s.is('w1', 'ready');
  const id = s.submit(1200); await s.accepted(id);
  const thief = await new Hand(s, 'w1').register();
  assert.equal(thief.status, 409); assert.equal(thief.json.error.code, 'id_in_use');
  const second = s.spawn('w1'), {incarnation} = await second.hello;
  const j = await s.end(id);
  assert.deepEqual([j.state, j.attempts], ['done', 1]);
  assert.notEqual(s.worker('w1').incarnation, incarnation.slice(0, 8));
});

scenario('14: a successor that names the dead process takes over at once', {times: {...PATIENT, leaseMs: 8000, selfStopMs: 7000}}, async s => {
  const w1 = s.spawn('w1'), {incarnation} = await w1.hello; await s.is('w1', 'ready');
  const id = s.submit(2400); await s.accepted(id);
  w1.kill('SIGKILL'); await w1.ended;
  s.spawn('w1', '--replaces', incarnation);
  const j = await s.end(id);
  assert.deepEqual([j.state, j.attempts, j.lastError], ['done', 2, 'worker_replaced']);
  assert.equal(s.text(id), expectedText(2400));
});

scenario('15: frozen for longer than its lease, without text: done elsewhere, and waking up changes nothing', {times: PATIENT}, async s => {
  const procs = {w1: s.spawn('w1'), w2: s.spawn('w2')}; await s.is('w1', 'ready'); await s.is('w2', 'ready');
  const id = s.submit(2400), victim = await s.accepted(id);
  procs[victim].kill('SIGSTOP');
  const j = await s.end(id);
  assert.deepEqual([j.state, j.attempts], ['done', 2]);
  procs[victim].kill('SIGCONT');
  await s.is(victim, 'ready');
  const next = await s.end(s.submit());
  assert.equal(next.state, 'done');
  assert.equal(s.text(id), expectedText(2400)); assert.equal(s.job(id).state, 'done');
});

scenario('15: frozen after text: failed, and what it says later is not shown', {times: PATIENT}, async s => {
  const w1 = s.spawn('w1', '--speed', '0.3'); await s.is('w1', 'ready');
  const id = s.submit(); await s.writing(id);
  w1.kill('SIGSTOP');
  const j = await s.end(id), shown = s.text(id);
  assert.deepEqual([j.state, j.error, j.attempts], ['failed', 'interrupted_after_output', 1]);
  w1.kill('SIGCONT');
  await s.is('w1', 'ready');
  assert.equal(s.text(id), shown);
});

scenario('16: the coordinator itself was frozen: the attempt is lost because the worker gave up, not by a timeout', {times: {...PATIENT, pauseMs: 400}}, async s => {
  s.spawn('w1'); await s.is('w1', 'ready');
  const id = s.submit(5000); await s.accepted(id);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500); // nothing runs in this process, as if it were stopped
  const j = await s.end(id);
  assert.deepEqual([j.state, j.attempts, j.lastError], ['done', 2, 'stopped_itself']);
  assert.ok(s.fleet.snapshot().counters.pauses >= 1);
  assert.ok(!s.events.some(e => e.type === 'fleet_worker' && e.to === 'unreachable'), 'its silence was not held against the worker');
});

scenario('24: draining: what runs is finished, nothing new comes, and the end of the process is a goodbye', {times: PATIENT}, async s => {
  const w1 = s.spawn('w1'); await s.is('w1', 'ready');
  const a = s.submit(2000); await s.accepted(a);
  s.fleet.drain('w1');
  const b = s.submit();
  assert.equal((await s.end(a)).state, 'done');
  assert.equal(s.worker('w1').state, 'draining');
  assert.deepEqual([s.job(b).state, s.job(b).waitingFor], ['queued', 'no_worker']);
  w1.kill('SIGTERM');
  assert.equal((await w1.ended)[0], 0);
  await s.is('w1', 'left');
  s.spawn('w2');
  assert.deepEqual([(await s.end(b)).state, s.job(b).attempts], ['done', 1]);
});

scenario('a worker of the launcher ignores Ctrl-C and ends when the channel to the launcher closes', {}, async s => {
  const w1 = s.spawn('w1'); await s.is('w1', 'ready');
  w1.kill('SIGINT');
  assert.equal((await s.end(s.submit())).state, 'done');
  assert.equal(w1.exitCode, null);
  w1.disconnect();
  assert.equal((await w1.ended)[0], 0);
});

scenario('two worker processes on one model server never give it more than it has places', {kind: 'real'}, async s => {
  const fake = await startFakeLlama({slots: 2, tokenMs: 15, answer: 8});
  try {
    s.spawn('m1', '--kind', 'llama', '--url', fake.url); s.spawn('m2', '--kind', 'llama', '--url', fake.url);
    await s.is('m1', 'ready'); await s.is('m2', 'ready');
    const ids = Array.from({length: 6}, (_, i) => s.queue.submit({inputTokens: 5, prompt: 'question ' + i}).id);
    for (const id of ids) { const j = await s.end(id); assert.deepEqual([j.state, j.outputTokens], ['done', 8]); }
    assert.equal(s.text(ids[0]), 'word1 word2 word3 word4 word5 word6 word7 word8');
    assert.equal(fake.state.peak, 2); assert.equal(fake.state.waitPeak, 0, 'nobody waited inside the model server');
    assert.equal(s.fleet.snapshot().backends.length, 1);
  } finally { await fake.close(); }
});

scenario('one worker process cancels while another keeps the same model server busy: it stays ready and gets its place back', {kind: 'real'}, async s => {
  const fake = await startFakeLlama({slots: 2, readMsPerToken: 2, tokenMs: 15});
  try {
    s.spawn('m1', '--kind', 'llama', '--url', fake.url); s.spawn('m2', '--kind', 'llama', '--url', fake.url);
    await s.is('m1', 'ready'); await s.is('m2', 'ready');
    const other = s.queue.submit({inputTokens: 5, prompt: 'ANSWER:600 go on', maxTokens: 600}).id; await s.writing(other);
    const mine = s.queue.submit({inputTokens: 200, prompt: 'word '.repeat(200)}).id, w = await s.accepted(mine);
    assert.notEqual(w, s.job(other).assignment.worker);
    const states = new Set(), watch = setInterval(() => { const x = s.worker(w); states.add(x.state + ':' + x.reason); }, 20);
    try {
      s.queue.cancel(mine);
      await until('the place to be free', () => s.worker(w).active === 0 && !s.worker(w).stopping, 4900);
      assert.equal(s.job(other).state, 'streaming', 'the other answer still goes on, or this test says nothing');
      await sleep(1200);
    } finally { clearInterval(watch); }
    assert(![...states].some(x => x.startsWith('unhealthy')), [...states].join());
  } finally { await fake.close(); }
});

scenario('a worker that accepts and then hangs is counted as failed when the time of the request is over', {queue: {timeoutMs: 400}}, async s => {
  const h = await new Hand(s, 'w1').start(), id = s.submit(), {attempt} = await h.started();
  await h.say(attempt, 'accepted'); assert.equal((await s.end(id)).error, 'timeout');
  await until('the cancel', () => h.commands.some(c => c.type === 'cancel')); await h.finish(attempt, 'cancelled');
  assert.equal(s.worker('w1').failed, 1);
  const other = s.submit(), b = await h.started(1); s.queue.cancel(other); await h.finish(b.attempt, 'cancelled'); assert.equal(s.worker('w1').failed, 1, 'a person who cancels says nothing about the worker');
});

/* ---------- exact moments ---------- */

const TEXT = {type: 'text', text: 'one '};

scenario('4: dead after its done was applied: done; dead before it was sent: interrupted', {}, async s => {
  const h = await new Hand(s, 'w1', {places: 2}).start(), a = s.submit(), b = s.submit();
  const [x, y] = [await h.started(0), await h.started(1)];
  await h.say(x.attempt, 'accepted', TEXT, 'done'); await h.say(y.attempt, 'accepted', TEXT);
  h.silence(); // it never learns that its done has arrived
  assert.deepEqual([(await s.end(b)).error, s.job(b).attempts], ['interrupted_after_output', 1]);
  assert.deepEqual([s.job(a).state, s.job(a).attempts], ['done', 1]);
});

scenario('5: done arrives after the lease: refused with the session, refused without it, and attempt 2 counts', {}, async s => {
  const h = await new Hand(s, 'w1').start(), id = s.submit(), {attempt} = await h.started();
  await h.say(attempt, 'accepted');
  h.silence(); await s.is('w1', 'unreachable');
  const late = await h.say(attempt, TEXT, 'done');
  assert.equal(late.status, 410); assert.equal(late.json.error.code, 'session_ended');
  assert.deepEqual((await h.register()).json.stop, [attempt], 'it is told to stop what it still holds');
  h.seqs.set(attempt, 1);
  const again = await h.say(attempt, TEXT, 'done');
  assert.deepEqual([again.status, again.json.stale, again.json.ack[attempt]], [200, [attempt], 3], 'acknowledged, so that it is forgotten');
  assert.equal(s.text(id), '');
  s.spawn('w2');
  const j = await s.end(id);
  assert.deepEqual([j.state, j.attempts, j.assignment.worker], ['done', 2, 'w2']);
  assert.equal(s.text(id), expectedText(40));
  assert.ok(s.events.some(e => e.type === 'stale' && e.attempt === attempt));
});

scenario('6 and 7: whichever of cancel and done comes first wins', {}, async s => {
  const h = await new Hand(s, 'w1').start(), a = s.submit(), x = await h.started(0);
  await h.say(x.attempt, 'accepted');
  assert.equal(s.queue.cancel(a).state, 'cancelled');
  await until('the cancel command', () => h.commands.some(m => m.type === 'cancel' && m.attempt === x.attempt));
  assert.equal(s.registry.free(), 0, 'the place is not free yet');
  await h.finish(x.attempt, TEXT, 'done');
  assert.deepEqual([s.job(a).state, s.text(a)], ['cancelled', '']);
  assert.equal(s.registry.free(), 1);
  const b = s.submit(), y = await h.started(1);
  await h.finish(y.attempt, 'accepted', TEXT, 'done');
  assert.equal(s.job(b).state, 'done');
  assert.throws(() => s.queue.cancel(b), e => e.status === 409);
});

scenario('8: cancelled while the worker is silent: over at once for the client, the place only with the lease', {}, async s => {
  const h = await new Hand(s, 'w1').start(), id = s.submit(), {attempt} = await h.started();
  await h.say(attempt, 'accepted');
  h.silence(); await s.is('w1', 'suspect');
  assert.equal(s.queue.cancel(id).state, 'cancelled');
  assert.equal(s.worker('w1').active, 1); assert.equal(s.queue.slots.active, 1);
  await s.is('w1', 'unreachable');
  await until('the place', () => s.queue.slots.active === 0);
  assert.equal(s.job(id).state, 'cancelled');
});

scenario('9: a worker that asks for everything again does not get a start whose attempt is over', {}, async s => {
  const h = await new Hand(s, 'w1').start(), id = s.submit(), {attempt} = await h.started();
  await h.finish(attempt, 'accepted', TEXT, 'done');
  await h.open(0); h.pings = 0;
  await until('two pings', () => h.pings >= 2);
  assert.equal(h.commands.filter(m => m.type === 'start').length, 1);
  assert.deepEqual([s.job(id).state, s.job(id).attempts], ['done', 1]);
});

scenario('a start that was lost with the stream is sent again while it is still wanted', {}, async s => {
  const h = new Hand(s, 'w1', {deaf: true}); await h.start(); s.submit();
  await h.started(0);
  await h.open(0);
  const again = await h.started(1);
  assert.deepEqual(again, h.commands[0], 'the same command with the same number');
});

scenario('10: a start into a dead stream: lost without a charge, then done elsewhere', {}, async s => {
  const h = await new Hand(s, 'w1', {deaf: true}).start(), id = s.submit();
  await h.started();
  const lost = await until('the loss', () => s.events.find(e => e.type === 'attempt_lost'));
  assert.deepEqual([lost.why, lost.next], ['start_unconfirmed', 'requeued']);
  assert.equal(s.registry.free(), 0, 'nobody knows whether it will still read the command, so the place is not given away');
  h.commands.length = 0; await h.open(0);
  await until('the cancel', () => h.commands.length);
  assert.deepEqual(h.commands.map(m => m.type), ['cancel'], 'the start is not sent again');
  s.spawn('w2');
  const j = await s.end(id);
  assert.deepEqual([j.state, j.attempts, j.charged], ['done', 2, 1]);
});

scenario('11: repeated messages and gaps: each piece once and in order', {}, async s => {
  const h = await new Hand(s, 'w1').start(), id = s.submit(), {attempt} = await h.started();
  const part = (seq, type, more) => ({attempt, seq, type, ...more}), send = events => h.call('events', {session: h.session, events}).then(r => r.json.ack[attempt]);
  const first = [part(1, 'accepted'), part(2, 'text', {text: 'a'}), part(3, 'text', {text: 'b'})];
  assert.equal(await send(first), 3); assert.equal(await send(first), 3);
  assert.equal(await send([part(5, 'text', {text: 'd'})]), 3, 'a gap is refused');
  assert.equal(await send([part(3, 'text', {text: 'b'}), part(4, 'text', {text: 'c'}), part(5, 'text', {text: 'd'}), part(6, 'done')]), 6);
  assert.equal(await send([part(6, 'done')]), 6, 'also when the attempt is over');
  assert.equal(s.text(id), 'abcd'); assert.equal(s.job(id).state, 'done');
  const c = s.fleet.snapshot().counters;
  assert.deepEqual([c.gaps, c.stale, c.done], [1, 0, 1]);
});

scenario('12: the same process registers again: its attempt goes on, and only the old session is refused', {}, async s => {
  const h = await new Hand(s, 'w1').start(), id = s.submit(), {attempt} = await h.started(), old = h.session;
  await h.say(attempt, 'accepted', TEXT);
  assert.deepEqual((await h.register()).json.stop, []);
  const late = await h.call('heartbeat', {session: old, n: 99, ready: true, places: 1, holding: [], draining: false, seen: 1, stats: {active: 0, done: 0, failed: 0}});
  assert.deepEqual([late.status, late.json.session], [410, old]);
  await h.open(); await h.finish(attempt, {type: 'text', text: 'two'}, 'done');
  assert.deepEqual([s.job(id).state, s.job(id).attempts, s.text(id)], ['done', 1, 'one two']);
});

scenario('a silent worker on a shared backend: the job goes on, its place is kept a little longer than the lease', {}, async s => {
  const h = await new Hand(s, 'w1', {backend: 'shared'}).start(), id = s.submit(), {attempt} = await h.started();
  await h.say(attempt, 'accepted');
  await new Hand(s, 'w2', {backend: 'shared'}).start();
  h.silence();
  const lost = await until('the loss', () => s.events.find(e => e.type === 'attempt_lost' && e.id === id));
  assert.equal(lost.next, 'requeued', 'the job is given back at once');
  const held = () => s.fleet.snapshot().backends.find(b => b.id === 'shared').held, t0 = performance.now();
  assert.equal(held(), 1, 'the model server may still be busy with it');
  await until('the place', () => held() === 0);
  assert.ok(performance.now() - t0 >= TIMES.marginMs - 50, `${performance.now() - t0} ms`);
});

scenario('only the process that holds an attempt may speak for it, also if another one knows its number', {}, async s => {
  const h = await new Hand(s, 'w1').start(), id = s.submit(), {attempt} = await h.started();
  await h.say(attempt, 'accepted');
  const other = await new Hand(s, 'w2').start();
  other.seqs.set(attempt, 1);
  await other.say(attempt, {type: 'text', text: 'foreign'}, 'done');
  assert.deepEqual([s.job(id).state, s.text(id), s.fleet.snapshot().counters.stale], ['running', '', 2]);
  await h.finish(attempt, {type: 'text', text: 'own'}, 'done');
  assert.deepEqual([s.job(id).state, s.text(id)], ['done', 'own']);
});

// The queue hears of the end a little after the message. The answer to the worker has to wait for it, because it then forgets the result.
scenario('the last message is acknowledged only after the end is stored', {}, async s => {
  const h = await new Hand(s, 'w1').start(), order = [], final = s.store.final;
  s.store.final = (...a) => { final(...a); order.push('stored'); };
  const id = s.submit(), {attempt} = await h.started();
  await h.say(attempt, 'accepted', 'done'); order.push('acknowledged');
  assert.deepEqual(order, ['stored', 'acknowledged']); assert.equal(s.store.job(id).state, 'done');
});

scenario('what cannot be stored is not acknowledged, and nothing more is given out', {journal: store => Object.create(store, {outputStarted: {value() { throw Object.assign(new Error(), {code: 'store_unavailable', clean: false}); }}})}, async s => {
  const h = await new Hand(s, 'w1').start(), id = s.submit(), {attempt} = await h.started();
  await assert.rejects(h.say(attempt, 'accepted', TEXT), 'the connection ends without an answer');
  assert.equal(s.fatal.length, 1); assert.equal(s.text(id), '');
  assert.equal(s.fleet.free(), 0);
  await assert.rejects(h.beat());
});

scenario('the listener refuses strangers and nonsense', {}, async s => {
  const h = new Hand(s, 'w1'), good = {session: 'a'.repeat(32)}, code = async (...a) => { const r = await h.call(...a); return [r.status, r.json.error.code]; };
  assert.deepEqual(await code('leave', good, {authorization: 'Bearer wrong'}), [401, 'unauthorized']);
  assert.deepEqual(await code('leave', good, {'x-fleet-protocol': '2'}), [426, 'wrong_version']);
  assert.deepEqual(await code('leave', good, {origin: 'http://127.0.0.1'}), [403, 'bad_origin']);
  assert.deepEqual(await code('leave', good), [410, 'session_ended']);
  assert.deepEqual(await code('leave', {...good, extra: 1}), [400, 'invalid_message']);
  assert.deepEqual(await code('leave', '{'), [400, 'bad_json']);
  assert.deepEqual(await code('leave', JSON.stringify({session: 'x'.repeat(300 * 1024)})), [413, 'too_large']);
  assert.deepEqual(await code('nothing', {}), [404, 'not_found']);
  const real = await h.register({kind: 'llama'});
  assert.deepEqual([real.status, real.json.error.code], [409, 'wrong_kind']);
});
