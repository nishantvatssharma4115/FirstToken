// The extensions of queue.js for a fleet (docs/FLEET.md sections 1 and 7), with a scripted worker and, where it matters, the real store.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
const require = createRequire(import.meta.url), {createQueue} = require('../queue.js'), {openFleetStore} = require('../fleet/store.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (ok, ms = 4000) => { for (const end = Date.now() + ms; !ok();) { if (Date.now() > end) throw new Error('waited too long for ' + ok); await sleep(2); } };
const INC = 'cd'.repeat(16);

// A fleet that does what the test says. reason(job): why it cannot be placed. Every run is listed in `runs` and is ended by hand.
function fleet({places = 1, reason = () => null, epoch = 1, ...more} = {}) {
  let wake = null, holds = null;
  const w = {elastic: true, mock: true, rates: {inputRate: 1000, outputRate: 100}, places, active: 0, runs: [], reason,
    free: () => w.places - w.active, can: job => w.reason(job) ?? (w.free() > 0 ? null : 'workers_for_model_busy'),
    onCapacity(fn) { wake = fn; return () => { wake = null; }; }, changed() { wake?.(); }, get listening() { return wake !== null || holds !== null; },
    onHolding(fn) { holds = fn; return () => { holds = null; }; }, holding(...a) { holds?.(...a); },
    run: (job, ctx) => new Promise((resolve, reject) => {
      const r = {job, ctx, attempt: `${job.id}.${epoch}.${job.attempt}`, aborted: false,
        end(error) { w.active--; if (error) reject(error); else resolve(); return ctx.settled; },
        lose: (code = 'lease_ended', extra) => r.end(Object.assign(new Error(code), {code, retryable: true, charged: true, lostWorker: true, ...extra}))};
      w.active++; w.runs.push(r);
      ctx.signal.addEventListener('abort', () => { r.aborted = true; });
      if (w.assigns !== false) ctx.assigned({worker: 'w7', incarnation: INC, attempt: r.attempt, why: {strategy: 'least_work', considered: 1}});
    }), ...more};
  return w;
}
// A journal that writes down what it is told, and fails when `fail` names the call.
function journal(log = []) {
  const j = {log, fail: null, clean: false, nextJob: 1, epoch: 1};
  for (const what of ['accepted', 'assigned', 'outputStarted', 'requeued', 'final', 'reset']) j[what] = (...args) => {
    if (j.fail === what) throw Object.assign(new Error('disk'), {code: 'store_unavailable', clean: j.clean});
    log.push(['store', what, ...args]);
  };
  return j;
}
function setup(worker, options = {}) { // one log for everything that leaves the queue, in order
  const log = options.journal?.log ?? [], dead = [];
  const q = createQueue({worker, retryBaseMs: 1, random: () => 0, maxRetries: 2, output: (type, id, data) => log.push(['stream', type, id, data]), observe: ev => log.push(['event', ev.type, ev]),
    ...(options.journal ? {fatal: (e, open) => dead.push([e, open])} : {}), ...options});
  return {q, log, dead, names: () => log.filter(l => l[1] !== 'forget').map(l => `${l[0]}:${l[1]}`), events: type => log.filter(l => l[0] === 'event' && l[1] === type).map(l => l[2])};
}

/* ---------- size and placement ---------- */

test('elastic size: as many jobs start as free() allows, and slots exist only while they are used', async () => {
  const w = fleet({places: 2}), {q} = setup(w);
  for (let n = 0; n < 5; n++) q.submit({inputTokens: 10});
  assert.equal(w.runs.length, 2); assert.equal(q.slots.size, 2);
  w.places = 4; w.changed(); w.changed();
  assert.equal(w.runs.length, 2, 'a change of capacity is never handled inside the call that reports it');
  await null; await null;
  assert.equal(w.runs.length, 4);
  w.places = 1; await w.runs[0].end(); await w.runs[1].end(); await w.runs[2].end();
  assert.equal(w.runs.length, 4, 'one place, and it is taken'); assert.equal(q.slots.size, 1);
  await w.runs[3].end(); assert.equal(w.runs.length, 5); await w.runs[4].end();
  assert.equal(q.slots.size, 0); assert.equal(q.totals().done, 5); q.close(); assert.equal(w.listening, false);
});

test('placement: a job that no free worker can take waits with its reason, is not counted as overtaken, and others pass', async () => {
  const w = fleet({places: 2, reason: job => job.model === 'big' ? 'no_worker_for_model' : null}), {q} = setup(w, {maxQueue: 2, policy: 'simple'});
  const big = q.submit({inputTokens: 1, model: 'big'}).id, small = q.submit({inputTokens: 500, model: 'small'}).id;
  assert.deepEqual(w.runs.map(r => r.job.id), [small]);
  assert.deepEqual([q.inspect(big).waitingFor, q.inspect(big).bypassed, q.inspect(big).state], ['no_worker_for_model', 0, 'queued']);
  const x = q.explain(); assert.deepEqual([x.chosen, x.order[0].waitingFor, x.order[0].reason], [null, 'no_worker_for_model', 'No connected worker has this model.']);
  assert.equal(q.snapshot().nextId, null);
  // One place is free, but not for this job: it may not slip past maxQueue. One that could use the place is let in.
  q.submit({inputTokens: 2, model: 'big'});
  assert.throws(() => q.submit({inputTokens: 3, model: 'big'}), e => e.status === 429 && e.headers['retry-after'] === '60');
  assert.equal(q.submit({inputTokens: 4, model: 'small'}).state, 'running');
  assert.throws(() => q.submit({inputTokens: 5, model: 'small'}), {status: 429});
  w.reason = () => null; w.places = 3; w.changed(); await null; await null;
  assert.equal(w.runs.at(-1).job.id, big); q.close();
});

test('the assignment is shown, and what the worker gets is complete', () => {
  const w = fleet(), {q, events} = setup(w, {timeoutMs: 9000}), {id} = q.submit({inputTokens: 10, maxTokens: 5});
  assert.deepEqual(q.inspect(id).assignment, {worker: 'w7', incarnation: 'cdcdcdcd', attempt: 'job-000001.1.1', why: {strategy: 'least_work', considered: 1}});
  assert.equal(q.inspect(id).worker, 'w7'); assert.equal(q.inspect(id).waitingFor, null);
  const {attempt, avoid, timeoutMs, predictedOutput, planKey} = w.runs[0].job; assert.deepEqual([attempt, avoid, timeoutMs, predictedOutput, planKey], [1, null, 9000, null, 'p1']);
  const {seq, t, type, ...e} = events('assigned')[0]; assert.deepEqual(e, {id, attempt: 'job-000001.1.1', worker: 'w7', why: {strategy: 'least_work', considered: 1}});
  assert.equal(events('dispatch')[0].worker, 'w7'); q.close();
});

test('what a fleet does not have is refused: workers, comparisons, models nobody knows', () => {
  const w = fleet({unknownModel: m => w.reason() !== 'no_worker' && m !== 'qwen'}), {q} = setup(w);
  assert.throws(() => q.configure({workers: 2}), {status: 409, code: 'not_in_fleet_mode'}); assert.throws(() => q.lease('comparison'), {status: 409, code: 'not_in_fleet_mode'});
  assert.equal(q.configure({maxQueuePerTenant: 3, policy: 'sjf'}).maxQueuePerTenant, 3);
  assert.throws(() => q.submit({inputTokens: 1, model: 'other'}), {status: 400, code: 'unknown_model'}); q.submit({inputTokens: 1, model: 'qwen'});
  assert.deepEqual(q.readiness(), {ready: true, reasons: []}, 'a busy fleet is ready');
  w.reason = () => 'no_worker'; assert.deepEqual(q.readiness(), {ready: false, reasons: ['no_worker']});
  q.submit({inputTokens: 1, model: 'other'}); // nobody is there who could know
  assert.throws(() => createQueue({worker: w, minTimeoutMs: 6001, timeoutMs: 6000}), {code: 'invalid_timeoutMs'}); q.close();
});

test('maxQueuePerTenant limits what waits, and retry-after follows from the waiting work', () => {
  const w = fleet(), {q} = setup(w, {maxQueuePerTenant: 2, maxQueue: 4});
  for (let n = 0; n < 3; n++) q.submit({inputTokens: 3000, tenant: 'a'}); // one runs, two wait: 2 * (3 s + 0.13 s)
  assert.throws(() => q.submit({inputTokens: 1, tenant: 'a'}), e => e.code === 'tenant_queue_full' && e.headers['retry-after'] === '7');
  q.submit({inputTokens: 90000, tenant: 'b'}); q.submit({inputTokens: 1, tenant: 'c'});
  assert.throws(() => q.submit({inputTokens: 1, tenant: 'd'}), e => e.code === 'queue_full' && e.headers['retry-after'] === '60'); q.close();
});

/* ---------- the journal ---------- */

test('everything is stored before anybody can see it', async () => {
  const j = journal(), w = fleet(), {q, names} = setup(w, {journal: j});
  const {id} = q.submit({inputTokens: 10, prompt: 'SECRET words', stop: ['SECRET']}, {key: {hash: 'h', body: 'b'}});
  w.runs[0].ctx.text(' '); w.runs[0].ctx.text('word'); await w.runs[0].end();
  assert.deepEqual(names(), ['store:accepted', 'event:arrival', 'store:assigned', 'event:dispatch', 'event:assigned', 'store:outputStarted', 'stream:text', 'stream:text', 'event:first_text',
    'store:final', 'event:completion', 'stream:end']);
  const [, , stored, key] = j.log[0]; assert.deepEqual(key, {hash: 'h', body: 'b'});
  assert.deepEqual([stored.id, stored.n, stored.recipe, stored.planKey], [id, 1, 'private', 'p1']); assert.ok(!JSON.stringify(j.log.filter(l => l[0] !== 'stream')).includes('SECRET'));
  q.submit({inputTokens: 1}); j.log.length = 0; q.cancel('job-000002');
  assert.deepEqual(names().slice(0, 2), ['store:final', 'event:worker']); assert.equal(w.runs[1].aborted, true);
  assert.equal(j.log[0][3], 'cancelled'); q.close();
});

test('ctx.settled: after run() has settled, its end is stored before the promise resolves', async () => {
  const j = journal(), w = fleet(), {q} = setup(w, {journal: j});
  q.submit({inputTokens: 1}); const r = w.runs[0], stored = () => j.log.some(l => l[1] === 'final');
  const wait = r.end(); assert.equal(stored(), false, 'settling alone is not enough'); await wait; assert.equal(stored(), true);
  q.submit({inputTokens: 1}); q.cancel('job-000002'); await w.runs[1].end(); // the loser of a race is told as well
  j.fail = 'final'; q.submit({inputTokens: 1}); await assert.rejects(w.runs[2].end(), {code: 'store_unavailable'}); q.close();
});

test('a request that cannot be stored is refused; if nobody knows what was stored, everything stops', () => {
  const j = journal(), w = fleet(), {q, dead, log} = setup(w, {journal: j});
  Object.assign(j, {fail: 'accepted', clean: true});
  assert.throws(() => q.submit({inputTokens: 1}), {status: 503, code: 'store_unavailable'});
  assert.deepEqual([dead.length, q.counts.jobs, log.length], [0, 0, 0]);
  j.fail = null; assert.equal(q.submit({inputTokens: 1}).id, 'job-000001', 'the number was not used up');
  Object.assign(j, {fail: 'accepted', clean: false});
  assert.throws(() => q.submit({inputTokens: 1}), {status: 503}); assert.equal(dead.length, 1); assert.deepEqual(dead[0][1], ['job-000001']); q.close();
});

test('any other failed write stops the queue for good, and nothing is announced any more', async () => {
  const cases = {
    assigned: q => assert.throws(() => q.submit({inputTokens: 1}), {status: 503, code: 'store_unavailable'}),
    outputStarted: (q, w) => { q.submit({inputTokens: 1}); assert.throws(() => w.runs[0].ctx.text('word'), {code: 'store_unavailable'}); },
    requeued: async (q, w) => { q.submit({inputTokens: 1}); await assert.rejects(w.runs[0].lose(), {code: 'store_unavailable'}); },
    final: async (q, w) => { q.submit({inputTokens: 1}); await assert.rejects(w.runs[0].end(), {code: 'store_unavailable'}); },
    reset: q => { q.submit({inputTokens: 1}); assert.throws(() => q.reset(), {code: 'store_unavailable'}); },
  };
  for (const [what, run] of Object.entries(cases)) {
    const j = journal(), w = fleet({places: 1}), {q, log, dead} = setup(w, {journal: j, timeoutMs: 30});
    Object.assign(j, {fail: what, clean: true}); // also a clean failure: the effect has to happen or the coordinator has to stop
    await run(q, w);
    assert.equal(dead.length, 1, what); assert.deepEqual(dead[0][1], ['job-000001'], what); assert.equal(q.failed, dead[0][0]);
    const before = log.length; j.fail = null;
    if (w.runs[0]) assert.throws(() => w.runs[0].ctx.text('late'), {code: 'store_unavailable'});
    assert.throws(() => q.submit({inputTokens: 1}), {status: 503}); assert.throws(() => q.cancel('job-000001'), {status: 503}); assert.throws(() => q.reset(), {status: 503});
    assert.equal(q.emit('worker', {}), null); w.places = 5; w.changed(); await sleep(50); // longer than the time limit of the job
    assert.equal(log.length, before, what); assert.equal(dead.length, 1); assert.deepEqual(q.readiness().reasons, ['store_unavailable']); assert.equal(await q.drain(1000), false);
    q.close(); assert.equal(log.length, before, what);
  }
});

/* ---------- section 7 ---------- */

test('no text, attempts left: back to the queue with a new number; no attempts left: failed for good', async () => {
  const j = journal(), w = fleet(), {q, events} = setup(w, {journal: j}), {id} = q.submit({inputTokens: 1});
  for (let n = 1; n <= 3; n++) { await until(() => w.runs.length === n); await w.runs[n - 1].lose(n === 2 ? 'replaced' : 'lease_ended'); }
  const end = q.inspect(id); assert.deepEqual([end.state, end.error, end.lastError, end.attempts, end.charged], ['failed', 'attempts_exhausted', 'lease_ended', 3, 3]);
  assert.deepEqual(w.runs.map(r => [r.attempt, r.job.avoid]), [['job-000001.1.1', null], ['job-000001.1.2', 'w7'], ['job-000001.1.3', 'w7']]);
  assert.deepEqual(events('attempt_lost').map(({attempt, worker, why, next, because}) => [attempt, worker, why, next, because]), [['job-000001.1.1', 'w7', 'lease_ended', 'requeued', 'no_output_yet'],
    ['job-000001.1.2', 'w7', 'replaced', 'requeued', 'no_output_yet'], ['job-000001.1.3', 'w7', 'lease_ended', 'failed', 'attempts_exhausted']]);
  const back = j.log.filter(l => l[1] === 'requeued').map(l => [l[2].attempt, l[2].starts, l[2].charged, l[3]]);
  assert.deepEqual(back[0], ['job-000001.1.1', 1, 1, {code: 'lease_ended', charged: true, lost: true}]); q.close();
});

test('after any text, blank included, an attempt that is lost ends the job', async () => {
  const w = fleet(), {q} = setup(w), {id} = q.submit({inputTokens: 1});
  w.runs[0].ctx.text('\n'); await w.runs[0].lose();
  const e = q.inspect(id); assert.deepEqual([e.state, e.error, e.lastError, e.attempts], ['failed', 'interrupted_after_output', 'lease_ended', 1]); q.close();
});

test('a failure that a repeat would not help keeps its own code', async () => {
  const w = fleet(), {q} = setup(w), {id} = q.submit({inputTokens: 1});
  w.runs[0].ctx.text('word'); await w.runs[0].end(Object.assign(new Error(), {code: 'context_exceeded', retryable: false}));
  assert.equal(q.inspect(id).error, 'context_exceeded'); q.close();
});

test('uncharged losses do not use up attempts, but there are at most 20 starts', async () => {
  const w = fleet(), {q} = setup(w), {id} = q.submit({inputTokens: 1});
  for (let n = 1; n <= 20; n++) { await until(() => w.runs.length === n); assert.equal(q.inspect(id).charged, 1); await w.runs[n - 1].lose('rejected_full', {charged: false, lostWorker: false}); }
  const e = q.inspect(id); assert.deepEqual([e.state, e.error, e.attempts, e.charged], ['failed', 'attempts_exhausted', 20, 0]); q.close();
});

test('a run that ends before it was given to a process is not charged', async () => {
  const j = journal(), w = fleet({assigns: false}), {q, events} = setup(w, {journal: j}), {id} = q.submit({inputTokens: 1});
  await w.runs[0].lose('no_worker', {charged: true});
  assert.deepEqual([q.inspect(id).charged, q.inspect(id).attempts, events('attempt_lost')[0].attempt], [0, 1, null]);
  assert.deepEqual([j.log.find(l => l[1] === 'requeued')[2].attempt, events('dispatch').length], [null, 0]); q.close();
});

test('backoff: full jitter for a fleet, the exact old delay for an ordinary worker', async () => {
  const delays = async (worker, options) => {
    const log = [], q = createQueue({worker, maxRetries: 3, retryBaseMs: 4, random: () => .5, observe: ev => { if (ev.type === 'retry') log.push(ev.delayMs); }, ...options});
    q.submit({inputTokens: 1}); await until(() => q.totals().failed === 1); q.close(); return log;
  };
  const broken = () => Object.assign(new Error(), {code: 'down', retryable: true});
  assert.deepEqual(await delays({run: async () => { throw broken(); }}), [4, 8, 16]);
  const w = {elastic: true, free: () => 1, async run(job, ctx) { ctx.assigned({worker: 'w1', attempt: `${job.id}.1.${job.attempt}`}); throw broken(); }};
  assert.deepEqual(await delays(w), [3, 5, 9]); // 1 + half of 4, 8 and 16
});

test('cancelling: over for the client at once, but the place comes back only when the worker lets go', async () => {
  const w = fleet(), {q} = setup(w); q.submit({inputTokens: 1}); q.submit({inputTokens: 1});
  assert.equal(q.cancel('job-000001').state, 'cancelled'); await sleep(5); assert.equal(w.runs.length, 1);
  w.runs[0].ctx.text('late'); await w.runs[0].end();
  assert.deepEqual([w.runs.length, q.inspect('job-000001').state, q.inspect('job-000001').visibleChunks], [2, 'cancelled', 0]); q.close();
});

/* ---------- stopping and starting again ---------- */

test('a clean stop cancels nothing: what runs may finish, what waits stays in the store', async () => {
  const j = journal(), w = fleet({places: 2}), {q, log} = setup(w, {journal: j});
  for (let n = 0; n < 4; n++) q.submit({inputTokens: 1});
  const stopping = q.drain(3000);
  assert.throws(() => q.submit({inputTokens: 1}), {code: 'shutting_down'});
  await w.runs[0].end(); await w.runs[1].lose(); // one is lost during the drain: it waits in the store like the others
  assert.equal(await stopping, true); await sleep(10); assert.equal(w.runs.length, 2, 'nothing new was started');
  assert.deepEqual(j.log.filter(l => ['final', 'requeued', 'reset'].includes(l[1])).map(l => [l[1], l[2].id]), [['final', 'job-000001'], ['requeued', 'job-000002']]);
  const before = j.log.filter(l => l[0] === 'store').length; q.close();
  assert.equal(log.filter(l => l[0] === 'store').length, before);
  assert.deepEqual(log.filter(l => l[1] === 'end').slice(1).map(l => l[3]), Array(3).fill({state: 'open', error: 'coordinator_stopped'}));
  assert.ok(!log.some(l => l[1] === 'reset' || l[1] === 'cancellation'));
});
test('a stop that does not wait: the running job stays open too, and a late answer is not acknowledged', async () => {
  const j = journal(), w = fleet(), {q} = setup(w, {journal: j}); q.submit({inputTokens: 1}); q.close();
  assert.equal(w.runs[0].aborted, true); assert.throws(() => w.runs[0].ctx.text('late'), {code: 'store_unavailable'});
  await assert.rejects(w.runs[0].end(), {code: 'store_unavailable'}); assert.ok(!j.log.some(l => l[1] === 'final'));
});
test('reset cancels, and stores all of it in one call', () => {
  const j = journal(), w = fleet(), {q} = setup(w, {journal: j}); for (let n = 0; n < 3; n++) q.submit({inputTokens: 1});
  q.reset(); assert.deepEqual(j.log.filter(l => l[0] === 'store').at(-1), ['store', 'reset', ['job-000001', 'job-000002', 'job-000003']]); assert.ok(!j.log.some(l => l[1] === 'final')); q.close();
});

const record = (n, more = {}) => ({id: 'job-' + String(n).padStart(6, '0'), n, recipe: 'generated', inputTokens: 10, sizeSource: 'declared', tenant: 'default', priority: 1, weight: 1, deadlineMs: null, model: null,
  maxTokens: null, planKey: 'p' + n, temperature: null, seed: null, starts: 0, charged: 0, lastError: null, ageMs: 0, previous: null, ...more});

test('restore: ids, order, priority, deadline and counts are kept, even above maxQueue', async () => {
  const w = fleet({places: 0}), {q, events} = setup(w, {policy: 'priority', params: {promoteMs: 3600000}, maxQueue: 2, dropLate: true});
  q.restore({queued: [record(7, {priority: 2, ageMs: 50}), record(4, {ageMs: 900}), record(9, {priority: 0, ageMs: -20}), record(5, {ageMs: 900, starts: 2, charged: 1, lastError: 'replaced'}), record(6, {ageMs: 900, deadlineMs: 500})],
    ended: [{id: 'job-000003', error: 'resubmit_required'}]});
  const now = q.clock(), jobs = q.state().queued;
  assert.deepEqual(jobs.map(j => j.id), [4, 5, 6, 7, 9].map(n => record(n).id)); assert.ok(jobs.every(j => j.arrivedAt <= now));
  assert.ok(Math.abs(now - jobs[0].arrivedAt - 900) < 100); assert.deepEqual([jobs[1].attempts, jobs[1].charged, jobs[1].lastError], [2, 1, 'replaced']);
  assert.deepEqual(events('recovered').map(e => [e.id, e.as]), [...[4, 5, 6, 7, 9].map(n => [record(n).id, 'queued']), ['job-000003', 'resubmit_required']]);
  assert.throws(() => q.submit({inputTokens: 1}), {code: 'queue_full'});
  w.places = 9; w.changed(); await null; await null;
  assert.deepEqual(w.runs.map(r => r.job.id), [9, 4, 5, 7].map(n => record(n).id)); assert.equal(q.inspect('job-000006').error, 'too_late');
  assert.equal(w.runs[2].attempt, 'job-000005.1.3', 'an attempt number is never used again');
  assert.equal(q.submit({inputTokens: 1}).id, 'job-000010'); assert.equal(w.runs.at(-1).job.planKey, 'p10'); q.close();
});

test('a restored job waits until its old process is back without it, or until the lease is over', async () => {
  const w = fleet({places: 3}), {q} = setup(w);
  const previous = n => ({attempt: `${record(n).id}.1.1`, worker: 'w1', incarnation: INC}), ran = () => w.runs.map(r => r.job.id);
  q.restore([record(1, {starts: 1, charged: 1, previous: previous(1)}), record(2, {starts: 1, charged: 1, previous: previous(2)}), record(3)], {waitMs: 60});
  assert.deepEqual(ran(), ['job-000003']); assert.equal(q.inspect('job-000001').waitingFor, 'previous_attempt');
  w.holding(INC, ['job-000001.1.1', 'job-000002.1.1']); w.holding('ef'.repeat(16), []); w.changed(); await null; await null;
  assert.equal(w.runs.length, 1, 'it still has both, and what another process has says nothing');
  w.holding(INC, ['job-000001.1.1']); await null; await null; assert.deepEqual(ran(), ['job-000003', 'job-000002']);
  await until(() => w.runs.length === 3); assert.equal(ran()[2], 'job-000001');
  await w.runs[1].lose(); assert.equal(q.inspect('job-000002').waitingFor, 'retry', 'from now on it is an ordinary loss'); q.close();
});

test('with the real store: stop at a bad moment, start again, and the same key still finds the same job', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'firsttoken-fleet-queue-')); t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const first = openFleetStore(path.join(dir, 'a.sqlite')), w1 = fleet({places: 2}), a = setup(w1, {journal: first}); first.recover();
  a.q.submit({inputTokens: 1}, {key: {hash: 'k', body: 'b'}}); a.q.submit({inputTokens: 2}); a.q.submit({inputTokens: 3}); a.q.submit({inputTokens: 4, prompt: 'private'});
  w1.runs[1].ctx.text('word'); // 1 runs, 2 has shown text, 3 and 4 wait
  for (const end of ['', '-wal']) fs.copyFileSync(path.join(dir, 'a.sqlite' + end), path.join(dir, 'b.sqlite' + end)); // what a crash would leave now
  a.q.close(); first.close(); assert.equal(a.dead.length, 0);

  const second = openFleetStore(path.join(dir, 'b.sqlite')), w2 = fleet({places: 2, epoch: second.epoch}), b = setup(w2, {journal: second});
  b.q.restore(second.recover(), {waitMs: 1});
  assert.deepEqual(['job-000002', 'job-000004'].map(id => second.job(id).error), ['interrupted_after_output', 'resubmit_required']); assert.equal(second.key('k').job, 'job-000001');
  await until(() => w2.runs.length === 2); for (const r of w2.runs) { r.ctx.text('word'); await r.end(); }
  const one = second.job('job-000001'); assert.deepEqual([one.state, one.charged, one.attemptLog.map(x => [x.id, x.state])], ['done', 2, [['job-000001.1.1', 'lost'], ['job-000001.2.2', 'done']]]);
  assert.equal(b.q.submit({inputTokens: 1}).id, 'job-000005'); b.q.cancel('job-000005'); assert.equal(second.job('job-000005').state, 'cancelled');
  assert.equal(b.dead.length, 0); b.q.close(); second.close();
});

/* ---------- nothing of this for an ordinary worker ---------- */

test('an ordinary worker sees none of it: same job fields, same ctx, same refusals', async () => {
  const seen = [], q = createQueue({worker: {mock: true, async run(job, ctx) { seen.push([Object.keys(job), Object.keys(ctx)]); ctx.text('ok'); }}, maxQueue: 1});
  const {id} = q.submit({inputTokens: 1}); await until(() => q.get(id).state === 'done');
  assert.deepEqual(seen, [[['id', 'inputTokens', 'planKey', 'model', 'maxTokens'], ['signal', 'headers', 'upstream', 'progress', 'tokens', 'text', 'usage']]]);
  for (const k of ['assignment', 'waitingFor', 'charged', 'lastError']) assert.ok(!(k in q.inspect(id)), k);
  assert.ok(!('maxQueuePerTenant' in q.config())); assert.throws(() => q.configure({maxQueuePerTenant: 1}), {code: 'invalid_setting'});
  assert.equal(q.configure({workers: 2}).workers, 2);
  assert.throws(() => createQueue({worker: {run() {}}, journal: journal(), fatal() {}}), /elastic/); assert.throws(() => createQueue({worker: fleet(), journal: journal()}), /fatal/); q.close();
});
