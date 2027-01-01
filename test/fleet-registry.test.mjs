import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const {createRegistry} = require('../fleet/registry.js');

const hex = n => n.toString(16).padStart(32, '0');
const A = hex(0xa1), B = hex(0xb1), C = hex(0xc1);
// A registry with a clock that moves only when told. pass(ms): time goes by and expire() runs. skip(ms): time goes by, nobody looks.
function fleet(options = {}) {
  let t = 1000, ids = 0, beats = 0;
  const reg = createRegistry({clock: () => t, newId: () => hex(++ids), ...options});
  return {reg, now: () => t, skip(ms) { t += ms; }, pass(ms = 0) { t += ms; return reg.expire(); },
    join(workerId, {open = true, ...more} = {}) {
      const r = reg.register({workerId, incarnation: A, places: 2, models: ['m'], kind: 'synthetic', backend: {id: workerId, places: 64}, ready: true, holding: [], ...more});
      if (open) reg.stream(r.session, true);
      return r;
    },
    beat: (session, more) => reg.heartbeat({session, n: ++beats, ready: true, places: 2, holding: [], draining: false, seen: 0, stats: {active: 0, done: 0, failed: 0}, ...more}),
    row: id => reg.list().find(w => w.workerId === id), state: id => reg.list().find(w => w.workerId === id)?.state};
}
const ended = fn => assert.throws(fn, e => e.status === 410 && e.code === 'session_ended');
const names = rows => rows.map(r => r.workerId).sort();
const brief = losses => losses.map(l => [l.attempt, l.why, l.charged]);

/* ---------- section 3: who is who ---------- */

test('the same process again: a new session, its attempts go on, what it no longer holds is lost', () => {
  const f = fleet(), {reg} = f, one = f.join('w1', {places: 3});
  for (const [i, id] of ['a.1.1', 'b.1.2', 'c.1.3'].entries()) reg.assign('w1', id, {c: i + 1});
  reg.accepted('b.1.2');
  const two = f.join('w1', {places: 3, holding: ['a.1.1']});
  assert.notEqual(two.session, one.session);
  assert.deepEqual(two.lost, ['b.1.2', 'c.1.3']);
  assert.deepEqual(brief(two.losses), [['b.1.2', 'not_held', true], ['c.1.3', 'not_held', false]], 'c never showed a sign of having arrived');
  assert.deepEqual(two.stop, []);
  assert.deepEqual(reg.owner('a.1.1'), {workerId: 'w1', incarnation: A, session: two.session});
  assert.equal(reg.owner('b.1.2'), null);
  assert.equal(f.row('w1').active, 1);
  ended(() => f.beat(one.session));
  // Command numbers start again with a session. The attempt was listed, so it needs none to be missed.
  assert.deepEqual(f.beat(two.session, {places: 3, holding: [], seen: 0}).lost, ['a.1.1']);
});

test('the same process again after it gave its work up: the attempt is lost at once, its place only when the work has really ended', () => {
  const f = fleet(), {reg} = f, one = f.join('w1'); reg.assign('w1', 'a.1.1', {c: 1}); reg.assign('w1', 'b.1.2', {c: 2}); reg.accepted('a.1.1'); reg.accepted('b.1.2');
  f.skip(5100); const two = f.join('w1', {holding: ['a.1.1', 'b.1.2'], stopped: ['a.1.1']});
  assert.notEqual(two.session, one.session);
  assert.deepEqual(brief(two.losses), [['a.1.1', 'stopped_itself', true]]); assert.deepEqual(two.stop, ['a.1.1']);
  assert.equal(reg.owner('a.1.1'), null); assert.equal(reg.owner('b.1.2').workerId, 'w1', 'the other one goes on');
  assert.equal(reg.free(), 0, 'both places are still taken');
  f.beat(two.session, {holding: ['b.1.2']}); assert.equal(reg.free(), 1);
});

test('a worker that lets requests run out of time is rested like one that fails', () => {
  const f = fleet({breaker: {threshold: 2, cooldownMs: 1000}}), {reg} = f; f.join('w1');
  for (const id of ['a.1.1', 'b.1.2']) { reg.assign('w1', id, {c: 1}); reg.settle(id, 'timeout'); }
  assert.equal(f.row('w1').failed, 2); assert.equal(f.row('w1').reason, 'breaker_open');
});

test('another process with the same id is refused while the first has a lease, and the first does not notice', () => {
  const f = fleet(), {reg} = f, one = f.join('w1');
  reg.assign('w1', 'a.1.1', {c: 1});
  f.skip(5999);
  const taken = more => assert.throws(() => f.join('w1', {incarnation: B, ...more}), e => e.status === 409 && e.code === 'id_in_use');
  taken(); taken({replaces: C});
  assert.equal(reg.owner('a.1.1').session, one.session);
  f.beat(one.session, {holding: ['a.1.1'], seen: 1});
  f.skip(5999); taken();
  f.skip(1);
  const two = f.join('w1', {incarnation: B});
  assert.deepEqual(brief(two.losses), [['a.1.1', 'lease_expired', true]], 'the lease was over, although expire() had not looked');
  assert.deepEqual(f.pass().lost, [], 'and it is reported once');
});

test('replaces: the old attempts are lost at once, and the old session is over', () => {
  const f = fleet(), {reg} = f, one = f.join('w1');
  reg.assign('w1', 'a.1.1', {c: 1}); reg.accepted('a.1.1');
  const two = f.join('w1', {incarnation: B, replaces: A});
  assert.deepEqual(brief(two.losses), [['a.1.1', 'worker_replaced', true]]);
  ended(() => f.beat(one.session));
  assert.equal(reg.free(), 2);
  assert.equal(reg.list().length, 1, 'one row for each id');
});

test('a process that was seen to exit: a synthetic one burdens nothing, a model server needs the margin', () => {
  for (const [kind, left] of [['synthetic', 1], ['llama', 0]]) {
    const f = fleet(), backend = {id: 'gpu', places: 1};
    f.join('w1', {kind, backend});
    f.reg.assign('w1', 'a.1.1', {c: 1});
    f.join('w1', {kind, backend, incarnation: B, replaces: A});
    assert.equal(f.reg.free(), left, kind);
    f.pass(1999); assert.equal(f.reg.free(), left, kind);
    f.pass(1); assert.equal(f.reg.free(), 1, kind);
  }
});

test('410 for every call of a session that is unknown, over or replaced; closing an old stream is harmless', () => {
  const f = fleet(), {reg} = f, {session} = f.join('w1');
  ended(() => reg.contact(hex(999)));
  f.skip(6000);
  for (const call of [() => f.beat(session), () => reg.contact(session), () => reg.leave(session), () => reg.stream(session, true)]) ended(call);
  reg.stream(session, false); reg.stream(hex(999), false);
});

test('a fleet of one kind refuses workers of another kind', () => {
  const f = fleet({kind: 'llama'});
  assert.throws(() => f.join('w1'), e => e.status === 409 && e.code === 'wrong_kind');
  f.join('w1', {kind: 'llama'});
});

test('a frozen process that was replaced can come back after its successor, and what it still holds is counted once', () => {
  const f = fleet(), {reg} = f, backend = {id: 'gpu', places: 2};
  f.join('w1', {kind: 'llama', backend});
  reg.assign('w1', 'a.1.1', {c: 1}); reg.accepted('a.1.1');
  f.pass(6000);
  const b = f.join('w1', {kind: 'llama', backend, incarnation: B});
  assert.equal(reg.free(), 1, 'the old one may still be computing');
  reg.leave(b.session);
  const back = f.join('w1', {kind: 'llama', backend, holding: ['a.1.1']});
  assert.deepEqual(back.stop, ['a.1.1']);
  assert.deepEqual(reg.backends(), [{id: 'gpu', places: 2, active: 0, held: 1}]);
  f.beat(back.session, {holding: []});
  assert.equal(reg.free(), 2);
});

/* ---------- section 4: states ---------- */

test('states: each one, in their order of precedence', () => {
  const f = fleet({breaker: {threshold: 1, cooldownMs: 60000}}), {reg} = f, {session} = f.join('w1', {open: false});
  const is = (state, reason) => assert.deepEqual([f.row('w1').state, f.row('w1').reason], [state, reason]);
  is('unhealthy', 'no_command_stream');
  reg.stream(session, true); is('ready', null);
  reg.assign('w1', 'a.1.1', {c: 1}); is('ready', null);
  reg.assign('w1', 'b.1.2', {c: 2}); is('busy', null);
  reg.stream(session, false); is('unhealthy', 'no_command_stream');
  reg.stream(session, true);
  const holding = ['a.1.1', 'b.1.2'];
  f.beat(session, {holding, seen: 2, ready: false}); is('unhealthy', 'not_ready');
  f.beat(session, {holding, seen: 2}); is('busy', null);
  reg.settle('a.1.1', 'failed'); is('unhealthy', 'breaker_open');
  reg.drain('w1'); is('draining', null);
  f.skip(2499); is('draining', null);
  f.skip(1); is('suspect', 'no_contact');
  f.skip(3499); is('suspect', 'no_contact');
  f.skip(1); is('unreachable', 'lease_expired');
  f.pass(); is('unreachable', 'lease_expired');
  const again = f.join('w1', {incarnation: B}); is('unhealthy', 'breaker_open'); // the breaker belongs to the id
  reg.leave(again.session); is('left', null);
});

test('suspect ends with the next message, whatever it is', () => {
  const f = fleet(), {reg} = f, {session} = f.join('w1');
  f.pass();
  assert.deepEqual(f.pass(2500).changed, [{workerId: 'w1', from: 'ready', to: 'suspect', reason: 'no_contact'}]);
  assert.equal(reg.free(), 0); assert.deepEqual([...reg.candidates({})], []);
  reg.contact(session);
  assert.deepEqual(f.pass().changed, [{workerId: 'w1', from: 'suspect', to: 'ready', reason: null}]);
  assert.equal(reg.free(), 2);
});

test('draining: no new work, what runs goes on; the worker can ask for it too', () => {
  const f = fleet(), {reg} = f, {session} = f.join('w1');
  reg.assign('w1', 'a.1.1', {c: 1});
  assert.equal(reg.drain('w1', true), true);
  assert.equal(reg.free(), 0); assert.equal(reg.why({}), 'no_worker');
  assert.ok(reg.owner('a.1.1')); assert.equal(reg.settle('a.1.1', 'done'), true);
  reg.drain('w1', false); assert.equal(reg.free(), 2);
  f.beat(session, {draining: true}); assert.equal(f.state('w1'), 'draining');
  f.beat(session); assert.equal(f.state('w1'), 'ready');
  assert.equal(reg.drain('nobody', true), false);
});

test('leave: an attempt that was accepted is charged, one that was not is not', () => {
  const f = fleet(), {session} = f.join('w1');
  f.reg.assign('w1', 'a.1.1', {c: 1}); f.reg.assign('w1', 'b.1.2', {c: 2}); f.reg.accepted('a.1.1');
  assert.deepEqual(brief(f.reg.leave(session).losses), [['a.1.1', 'worker_left', true], ['b.1.2', 'worker_left', false]]);
  assert.equal(f.reg.free(), 0);
  assert.equal(f.row('w1').lost, 2);
});

test('workers that are gone stay on display for ten minutes, at most 50 of them', () => {
  const f = fleet();
  for (let i = 0; i < 60; i++) f.join('w' + i);
  f.pass(6000);
  assert.equal(f.reg.list().length, 50);
  f.pass(599999); assert.equal(f.reg.list().length, 50);
  f.pass(1); assert.equal(f.reg.list().length, 0);
  assert.equal(f.reg.nextDeadline(), null, 'nothing can happen by itself any more');
});

/* ---------- section 5: time ---------- */

test('a lease ends 6,000 ms after the last contact, not earlier, and every loss is reported once', () => {
  const f = fleet(), {reg} = f, {session} = f.join('w1');
  reg.assign('w1', 'a.1.1', {c: 1}); reg.accepted('a.1.1');
  f.skip(4000); reg.contact(session);
  assert.deepEqual(f.pass(5999).lost, []);
  const {lost, changed} = f.pass(1);
  assert.deepEqual(lost, [{attempt: 'a.1.1', workerId: 'w1', incarnation: A, why: 'lease_expired', charged: true}]);
  assert.deepEqual(changed.map(c => [c.workerId, c.to]), [['w1', 'unreachable']]);
  assert.deepEqual(f.pass(1), {lost: [], losses: [], changed: []});
  assert.equal(reg.settle('a.1.1', 'done'), false, 'a late result changes nothing');
  assert.equal(reg.accepted('a.1.1'), false);
  assert.equal(f.row('w1').done, 0);
});

test('nextDeadline says when expire() has something to do, and nothing happens before', () => {
  const f = fleet(), {reg} = f;
  assert.equal(reg.nextDeadline(), null);
  f.join('w1');
  assert.equal(reg.nextDeadline(), 1000, 'a new worker has not been reported yet');
  f.pass();
  assert.equal(reg.nextDeadline(), 3500);
  f.pass(200); reg.assign('w1', 'a.1.1', {c: 1});
  const seen = [];
  for (let i = 0; i < 20; i++) {
    const at = reg.nextDeadline();
    if (at === null || at > 20000) break;
    if (at > f.now() + 1) { const early = f.pass(at - f.now() - 1); assert.deepEqual([early.lost, early.changed], [[], []], 'too early at ' + f.now()); }
    const r = f.pass(at - f.now());
    assert.ok((reg.nextDeadline() ?? Infinity) > f.now(), 'always later than now after expire()');
    seen.push([f.now(), ...r.lost.map(l => l.why), ...r.changed.map(c => c.to)]);
  }
  assert.deepEqual(seen, [[3500, 'suspect'], [4200, 'start_unconfirmed'], [7000, 'unreachable'], [9000]], 'the last one frees the backend');
});

test('a start that nobody confirms is lost after 3,000 ms and not charged; its place stays taken until the worker has read it and does not list it', () => {
  const f = fleet(), {reg} = f, {session} = f.join('w1');
  reg.assign('w1', 'a.1.1', {c: 7});
  f.skip(2000); assert.deepEqual(f.beat(session, {seen: 6}).lost, [], 'it has not read the start yet');
  assert.deepEqual(f.pass(999).lost, []);
  assert.deepEqual(brief(f.pass(1).lost), [['a.1.1', 'start_unconfirmed', false]]);
  assert.equal(reg.free(), 1); assert.equal(f.row('w1').held, 1);
  f.beat(session, {seen: 6}); assert.equal(reg.free(), 1, 'the command may still arrive');
  assert.deepEqual(f.beat(session, {seen: 7, holding: ['a.1.1']}).stop, ['a.1.1']); assert.equal(reg.free(), 1);
  f.beat(session, {seen: 8}); assert.equal(reg.free(), 2);
  assert.equal(f.row('w1').lost, 1);
});

test('accepted, or listed in a heartbeat, is a confirmation', () => {
  const f = fleet(), {reg} = f, {session} = f.join('w1');
  reg.assign('w1', 'a.1.1', {c: 1}); reg.assign('w1', 'b.1.2', {c: 2});
  reg.accepted('a.1.1');
  f.skip(2000); f.beat(session, {seen: 2, holding: ['a.1.1', 'b.1.2']});
  assert.deepEqual(f.pass(2000).lost, []);
});

test('after a pause of the coordinator every live session gets a full lease, and starts get their time again', () => {
  const f = fleet(), {reg} = f, {session} = f.join('w1');
  f.join('w2', {incarnation: B}); reg.leave(f.join('w2', {incarnation: B}).session);
  reg.assign('w1', 'a.1.1', {c: 1}); reg.assign('w1', 'b.1.2', {c: 2}); reg.accepted('a.1.1');
  f.skip(60000); reg.resumeAfterPause();
  assert.deepEqual(f.pass().lost, []);
  assert.equal(f.state('w1'), 'busy'); assert.equal(f.state('w2'), 'left', 'who had left stays away');
  reg.contact(session);
  assert.deepEqual(brief(f.pass(3000).lost), [['b.1.2', 'start_unconfirmed', false]]);
  assert.deepEqual(brief(f.pass(3000).lost), [['a.1.1', 'lease_expired', true]]);
});

/* ---------- section 6: holding ---------- */

test('missing from holding: lost at once if the worker had read the start, and only then', () => {
  const f = fleet(), {reg} = f, {session} = f.join('w1');
  reg.assign('w1', 'a.1.1', {c: 5});
  reg.accepted('a.1.1'); // its event was faster than this heartbeat, which was made before the start arrived
  assert.deepEqual(f.beat(session, {seen: 4}).lost, []);
  assert.deepEqual(brief(f.beat(session, {seen: 5}).losses), [['a.1.1', 'not_held', true]]);
  assert.equal(reg.free(), 2, 'the worker itself says that it is not there');
  assert.deepEqual(f.beat(session, {seen: 5}).lost, []);
});

test('a start without a command number counts as read once it should have been confirmed', () => {
  const f = fleet(), {reg} = f, {session} = f.join('w1');
  reg.assign('w1', 'a.1.1'); reg.accepted('a.1.1');
  f.skip(2000); assert.deepEqual(f.beat(session, {seen: 9}).lost, []);
  f.skip(1000); assert.deepEqual(f.beat(session, {seen: 9}).lost, ['a.1.1']);
});

test('a heartbeat that is late or repeated counts as contact and says nothing else', () => {
  const f = fleet(), {reg} = f, {session} = f.join('w1');
  reg.assign('w1', 'a.1.1', {c: 1});
  f.beat(session, {n: 5, seen: 1, holding: ['a.1.1']});
  f.skip(2400);
  for (const n of [5, 4]) assert.deepEqual(f.beat(session, {n, seen: 1, places: 9, holding: [], ready: false}), {lost: [], losses: [], stop: []});
  assert.ok(reg.owner('a.1.1')); assert.equal(f.row('w1').places, 2);
  f.skip(2400); assert.equal(f.state('w1'), 'ready');
});

test('a finished attempt may be listed until its end is acknowledged: it takes no place and is not stopped', () => {
  const f = fleet(), {reg} = f, {session} = f.join('w1');
  reg.assign('w1', 'a.1.1', {c: 1}); reg.accepted('a.1.1');
  assert.equal(reg.settle('a.1.1', 'done'), true);
  assert.deepEqual(f.beat(session, {seen: 1, holding: ['a.1.1']}).stop, []);
  assert.equal(reg.free(), 2);
  assert.deepEqual(f.join('w1', {holding: ['a.1.1']}).stop, [], 'also in a new session');
  assert.equal(reg.free(), 2);
  assert.equal(reg.settle('a.1.1', 'done'), false); assert.equal(f.row('w1').done, 1);
});

test('attempts from before a restart of the coordinator must stop, and take places until they have', () => {
  const f = fleet(), {reg} = f, old = ['a.1.1', 'b.1.2'], backend = {id: 'gpu', places: 2};
  assert.equal(reg.released('a.1.1', A), false, 'this process has not registered yet');
  const one = f.join('w1', {holding: old, backend}), two = f.join('w2', {incarnation: B, backend});
  assert.deepEqual([one.stop, one.lost], [old, []]);
  assert.equal(f.state('w1'), 'busy'); assert.equal(f.state('w2'), 'ready');
  assert.equal(reg.why({}), 'backend_full'); assert.equal(reg.free(), 0);
  assert.equal(reg.owner('a.1.1'), null);
  assert.equal(reg.released('a.1.1', A), false);
  assert.deepEqual(f.beat(one.session, {holding: ['b.1.2']}).stop, ['b.1.2']);
  assert.equal(reg.released('a.1.1', A), true); assert.equal(reg.released('b.1.2', A), false);
  assert.equal(reg.free(), 1);
  // If that worker falls silent now, the backend stays burdened for the margin.
  f.skip(5000); f.beat(two.session); f.pass(1000); assert.equal(reg.free(), 1);
  f.skip(1000); f.beat(two.session); f.pass(999); assert.equal(reg.free(), 1);
  f.pass(1); assert.equal(reg.free(), 2);
});

/* ---------- section 7: shared backends, settling, breakers ---------- */

test('a shared backend: never more than the smallest number a live member states', () => {
  const f = fleet(), {reg} = f, w1 = f.join('w1', {backend: {id: 'gpu', places: 3}});
  assert.equal(reg.free(), 2);
  const w2 = f.join('w2', {incarnation: B, backend: {id: 'gpu', places: 1}});
  assert.equal(reg.free(), 1);
  reg.assign('w1', 'a.1.1', {c: 1});
  assert.equal(reg.free(), 0); assert.equal(reg.why({}), 'backend_full');
  assert.throws(() => reg.assign('w2', 'b.1.2', {c: 1}), e => e.code === 'no_place');
  reg.leave(w2.session);
  assert.equal(reg.free(), 1, 'the strict one has gone'); assert.ok(reg.contact(w1.session));
});

test('an attempt on an unreachable worker burdens a shared backend for its lease plus 2,000 ms', () => {
  const f = fleet(), {reg} = f, backend = {id: 'gpu', places: 2}, kind = 'llama';
  f.join('w1', {backend, kind});
  const {session} = f.join('w2', {incarnation: B, backend, kind});
  for (const id of ['a.1.1', 'b.1.2']) { reg.assign('w1', id); reg.accepted(id); }
  f.skip(5000); f.beat(session);
  assert.equal(f.pass(1000).lost.length, 2);
  assert.equal(reg.free(), 0); assert.equal(reg.why({}), 'backend_full');
  assert.deepEqual(reg.backends(), [{id: 'gpu', places: 2, active: 0, held: 2}]);
  f.skip(1000); f.beat(session);
  f.pass(999); assert.equal(reg.free(), 0);
  f.pass(1); assert.equal(reg.free(), 2);
});

test('the same process coming back without them frees them at once', () => {
  const f = fleet(), {reg} = f;
  f.join('w1', {kind: 'llama'}); reg.assign('w1', 'a.1.1', {c: 1}); reg.accepted('a.1.1');
  f.pass(6000);
  const r = f.join('w1', {kind: 'llama'});
  assert.deepEqual([r.lost, r.stop], [[], []]); assert.equal(reg.free(), 2);
});

test('settle: every outcome frees the place, and only what the worker did wrong counts against it', () => {
  const f = fleet({breaker: {threshold: 1, cooldownMs: 10}}), {reg} = f;
  f.join('w1');
  for (const [i, outcome] of ['done', 'cancelled', 'request_fault', 'rejected', 'failed'].entries()) {
    const id = `a.1.${i + 1}`;
    reg.assign('w1', id, {c: i + 1});
    assert.equal(reg.settle(id, outcome), true);
    assert.equal(f.row('w1').active, 0, outcome);
    assert.equal(f.row('w1').breaker, i < 3 ? 'closed' : 'open', outcome);
    f.skip(10);
  }
  const {done, failed, lost} = f.row('w1');
  assert.deepEqual({done, failed, lost}, {done: 1, failed: 2, lost: 1});
  assert.throws(() => reg.settle('a.1.1', 'finished'), TypeError);
});

test('an attempt that the caller gives up keeps its place until the worker no longer lists it', () => {
  const f = fleet(), {reg} = f, {session} = f.join('w1');
  reg.assign('w1', 'a.1.1', {c: 1});
  assert.equal(reg.settle('a.1.1', 'lost'), true); assert.equal(reg.owner('a.1.1'), null);
  assert.equal(reg.free(), 1);
  f.beat(session, {seen: 2}); assert.equal(reg.free(), 2);
  assert.equal(reg.settle('a.1.1', 'lost'), false);
});

test('the breaker belongs to the id, outlives the process, and lets one trial through however many places there are', () => {
  const f = fleet({breaker: {threshold: 2, cooldownMs: 1000}}), {reg} = f;
  f.join('w1');
  const go = (id, outcome) => { reg.assign('w1', id, {c: 1}); if (outcome) reg.settle(id, outcome); };
  go('a.1.1', 'failed'); assert.equal(reg.free(), 2);
  go('a.1.2', 'failed'); assert.equal(f.state('w1'), 'unhealthy'); assert.equal(reg.free(), 0);
  const {session} = f.join('w1', {incarnation: B, replaces: A}); assert.equal(f.row('w1').reason, 'breaker_open');
  f.pass(); assert.equal(reg.nextDeadline(), 2000, 'the end of the rest is a deadline');
  assert.deepEqual(f.pass(1000).changed.map(c => c.to), ['ready']);
  assert.equal(reg.free(), 1);
  go('b.1.3'); assert.equal(f.state('w1'), 'busy'); assert.equal(reg.free(), 0);
  reg.settle('b.1.3', 'cancelled'); assert.equal(reg.free(), 1, 'a cancelled trial proves nothing');
  go('b.1.4', 'failed'); assert.equal(f.state('w1'), 'unhealthy');
  f.skip(1999); reg.contact(session); assert.equal(f.row('w1').reason, 'breaker_open', 'the second rest is twice as long');
  f.skip(1); go('b.1.5', 'done'); assert.equal(reg.free(), 2);
});

test('losses count towards the breaker, and one death is one failure however many places were lost', () => {
  const f = fleet({breaker: {threshold: 2, cooldownMs: 60000}}), {reg} = f;
  f.join('w1', {places: 5});
  for (let i = 1; i <= 5; i++) reg.assign('w1', `a.1.${i}`, {c: i});
  f.join('w1', {incarnation: B, replaces: A}); assert.equal(f.row('w1').breaker, 'closed'); assert.equal(f.row('w1').lost, 5);
  reg.assign('w1', 'b.1.6', {c: 1}); f.pass(3000);
  assert.equal(f.row('w1').breaker, 'open', 'a start that was not confirmed');
  const off = fleet({breaker: {threshold: 0}});
  off.join('w1');
  for (let i = 1; i < 9; i++) { off.reg.assign('w1', `a.1.${i}`); off.reg.settle(`a.1.${i}`, 'failed'); }
  assert.equal(off.row('w1').breaker, 'closed', '0 means no breaker');
});

/* ---------- sections 1 and 10: who could take it ---------- */

test('candidates: only who can start this job now, with what the router needs, and why the others cannot', () => {
  const f = fleet(), {reg} = f;
  f.join('a', {rates: {inputRate: 10, outputRate: 5}});
  f.join('b', {incarnation: B, models: ['m', 'n']});
  f.join('c', {incarnation: C, open: false});
  reg.assign('a', 'x.1.1', {workMs: 900, c: 1}); f.skip(300);
  const list = reg.candidates({model: 'm'});
  assert.deepEqual(list[0], {workerId: 'a', places: 2, active: 1, rates: {inputRate: 10, outputRate: 5}, observed: null, outstandingWorkMs: 600, lastAssigned: 1, backend: 'a'});
  assert.deepEqual(names(list), ['a', 'b']); assert.deepEqual(list.excluded, {unhealthy: 1});
  f.skip(5000 - 300 - 2501); assert.equal(reg.candidates({})[0].outstandingWorkMs, 0, 'late work is not negative work');
  const n = reg.candidates({model: 'n'});
  assert.deepEqual(names(n), ['b']); assert.deepEqual(n.excluded, {unhealthy: 1, model: 1});
  assert.deepEqual(names(reg.candidates({model: null})), ['a', 'b']);
  const {session} = f.join('b', {incarnation: B});
  f.beat(session, {stats: {active: 0, done: 0, failed: 0, inputRate: 0, outputRate: 7}});
  assert.deepEqual(reg.candidates({}).find(c => c.workerId === 'b').observed, {inputRate: null, outputRate: 7}, 'zero is not a speed');
});

test('the worker that just lost the job is left out only if another one is free now', () => {
  const f = fleet(), {reg} = f;
  f.join('a'); f.join('b', {incarnation: B, places: 1});
  const list = reg.candidates({}, {avoid: 'a'});
  assert.deepEqual(names(list), ['b']); assert.deepEqual(list.excluded, {avoided: 1});
  assert.deepEqual(names(reg.candidates({}, {avoid: ['a', 'b']})), ['a', 'b']);
  reg.assign('b', 'x.1.1');
  assert.deepEqual(names(reg.candidates({}, {avoid: 'a'})), ['a']);
});

test('why: each reason for waiting', () => {
  const f = fleet(), {reg} = f;
  assert.equal(reg.why({}), 'no_worker');
  const {session} = f.join('a', {places: 1}); f.join('b', {incarnation: B, models: ['n'], backend: {id: 'gpu', places: 1}}); f.join('c', {incarnation: C, models: ['n'], backend: {id: 'gpu', places: 1}});
  assert.equal(reg.why({model: 'm'}), null); assert.equal(reg.why({}), null);
  assert.equal(reg.why({model: 'x'}), 'no_worker_for_model');
  reg.assign('a', 'x.1.1'); assert.equal(reg.why({model: 'm'}), 'workers_for_model_busy'); assert.equal(reg.why({}), null);
  reg.assign('b', 'y.1.2'); assert.equal(reg.why({model: 'n'}), 'backend_full');
  f.beat(session, {places: 1, ready: false, holding: ['x.1.1']}); assert.equal(reg.why({model: 'm'}), 'no_worker_for_model', 'an unhealthy worker is none');
});

test('assign refuses what cannot run, and then nothing has changed', () => {
  const f = fleet(), {reg} = f;
  f.join('a', {places: 1}); f.join('b', {incarnation: B, open: false});
  assert.throws(() => reg.assign('b', 'x.1.1'), e => e.code === 'no_place' && e.retryable && !e.charged);
  assert.throws(() => reg.assign('nobody', 'x.1.1'), e => e.code === 'no_place');
  assert.throws(() => reg.assign('a', 'x'), TypeError);
  assert.deepEqual(reg.assign('a', 'x.1.1'), {workerId: 'a', incarnation: A, session: reg.owner('x.1.1').session});
  assert.throws(() => reg.assign('a', 'x.1.1'), /already/);
  assert.throws(() => reg.assign('a', 'y.1.2'), e => e.code === 'no_place');
  assert.equal(f.row('a').active, 1); assert.equal(reg.owner('y.1.2'), null);
});

test('a worker that lowers its places gets nothing new until enough has ended', () => {
  const f = fleet(), {reg} = f, {session} = f.join('a', {places: 3});
  for (let i = 1; i <= 3; i++) reg.assign('a', `x.1.${i}`, {c: i});
  f.beat(session, {places: 1, seen: 3, holding: ['x.1.1', 'x.1.2', 'x.1.3']});
  assert.equal(reg.free(), 0);
  reg.settle('x.1.1', 'done'); reg.settle('x.1.2', 'done'); assert.equal(reg.free(), 0);
  reg.settle('x.1.3', 'done'); assert.equal(reg.free(), 1);
});

test('a model is known while a worker offers it and for ten minutes after', () => {
  const f = fleet(), {session} = f.join('a', {models: ['m']});
  assert.deepEqual([f.reg.knows('m'), f.reg.knows('x')], [true, false]);
  f.reg.leave(session); f.pass(599999); assert.equal(f.reg.knows('m'), true);
  f.pass(1); assert.equal(f.reg.knows('m'), false);
});

test('list: the row that the pages show', () => {
  const f = fleet(), {reg} = f, {session} = f.join('a', {rates: {inputRate: 10, outputRate: 5}});
  reg.assign('a', 'job-000007.1.1', {c: 1}); f.skip(250);
  assert.deepEqual(f.row('a'), {workerId: 'a', incarnation: A.slice(0, 8), state: 'ready', reason: null, kind: 'synthetic', places: 2, active: 1, held: 0, models: ['m'], backend: {id: 'a', places: 64},
    speed: {inputRate: 10, outputRate: 5}, rssMB: null, done: 0, failed: 0, lost: 0, lastContactMs: 250, since: 1000, breaker: 'closed', startedJobs: [{id: 'job-000007', attempt: 'job-000007.1.1', sinceMs: 250}]});
  f.beat(session, {holding: ['job-000007.1.1'], seen: 1, stats: {active: 1, done: 0, failed: 0, inputRate: 9, outputRate: 4, rssMB: 61}});
  assert.deepEqual([f.row('a').speed, f.row('a').rssMB], [{inputRate: 9, outputRate: 4}, 61]);
});

/* ---------- everything at once ---------- */

function rng(seed) { // mulberry32
  return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}

// Simulated worker processes that keep to the contract, a network that loses, repeats and delays, and a model of what is true.
// quick: a run stops the moment it is told to. Only then can the real load of a backend be held against its places.
function simulate(seed, steps) {
  const r = rng(seed), quick = seed % 2 === 0, pick = list => list[Math.floor(r() * list.length)], chance = p => r() < p;
  let t = 1000, ids = 0, jobs = 0, numbers = 0;
  const reg = createRegistry({clock: () => t, newId: () => hex(++ids), breaker: {threshold: 4, cooldownMs: 1500}});
  const BACKENDS = {w1: {id: 'gpu', places: 3}, w2: {id: 'gpu', places: 3}, w3: {id: 'gpu', places: 3}, w4: {id: 'w4', places: 64}};
  const fate = new Map();   // attempt -> open, settled or lost: what this test believes
  const procs = new Map();  // workerId -> the newest process
  const count = {assigned: 0, settled: 0, lost: 0, taken: 0, ended: 0};
  const mine = (p, id) => reg.owner(id)?.incarnation === p.incarnation;

  function record(losses) {
    for (const l of losses) {
      assert.equal(fate.get(l.attempt), 'open', `${l.attempt} is lost a second time, or was never open (${l.why})`);
      assert.equal(reg.owner(l.attempt), null);
      fate.set(l.attempt, 'lost'); count.lost++;
      const p = procs.get(l.workerId);
      if (l.why === 'start_unconfirmed' && p?.incarnation === l.incarnation && p.session) send(p, {type: 'cancel', id: l.attempt});
    }
  }
  function send(p, command) { const m = {c: ++numbers, ...command}; p.sent.push(m); if (p.open) p.inbox.push(m); return m.c; }
  const holding = p => [...new Set([...p.running, ...p.finished.keys()])];
  function drop(p, id) { p.finished.delete(id); if (quick) p.running.delete(id); else if (p.running.has(id)) p.stopping.add(id); }
  function giveUp(p) { p.session = null; p.open = false; p.inbox = []; p.sent = []; for (const id of holding(p)) drop(p, id); }
  // A call that names a session. 410 ends the work only if it is the present one.
  function call(p, session, fn) {
    try { return fn(); } catch (e) {
      assert.equal(e.code, 'session_ended', e.stack); count.ended++;
      if (session === p.session) giveUp(p);
      return null;
    }
  }
  function boot(workerId, old) {
    const p = {workerId, incarnation: hex(1e9 + ++ids), replaces: old && chance(.5) ? old.incarnation : undefined, places: 1 + Math.floor(r() * 3), dead: false, session: null, open: false,
      running: new Set(), stopping: new Set(), finished: new Map(), inbox: [], sent: [], late: [], seen: 0, n: 0, lastGood: 0};
    if (chance(.2)) for (let i = 0; i < p.places; i++) p.running.add(`old${++jobs}.0.1`); // from before a restart of the coordinator
    for (const id of p.running) p.stopping.add(id);
    procs.set(workerId, p);
  }
  function register(p) {
    const stale = reg.list().find(w => w.workerId === p.workerId);
    let a;
    try {
      a = reg.register({workerId: p.workerId, incarnation: p.incarnation, ...(p.replaces ? {replaces: p.replaces} : {}), places: p.places, models: ['m'], kind: p.workerId === 'w4' ? 'synthetic' : 'llama',
        backend: BACKENDS[p.workerId], ready: true, holding: holding(p)});
    } catch (e) {
      assert.equal(e.code, 'id_in_use'); assert.ok(stale && !['left', 'unreachable'].includes(stale.state)); count.taken++;
      return;
    }
    assert.deepEqual(a.lost, a.losses.map(l => l.attempt));
    Object.assign(p, {session: a.session, seen: 0, n: 0, lastGood: t, inbox: [], sent: [], open: false}); // what is still on its way for the old session stays on its way
    record(a.losses);
    for (const id of a.stop) { assert.ok(!mine(p, id)); drop(p, id); }
  }
  function deliver(p, m, answered) {
    const a = call(p, m.session, () => reg.heartbeat(m));
    if (!a) return;
    record(a.losses);
    for (const id of a.stop) assert.ok(!mine(p, id), 'told to stop a current attempt');
    if (answered && m.session === p.session) { p.lastGood = t; for (const id of a.stop) drop(p, id); }
  }
  function heartbeat(p) {
    const m = {session: p.session, n: ++p.n, ready: !chance(.05), places: p.places, holding: holding(p), draining: false, seen: p.seen, stats: {active: p.running.size, done: 0, failed: 0}};
    const luck = r();
    if (luck < .1) return;                                   // lost on the way
    if (luck < .2) { p.late.push(m); return; }               // arrives later, perhaps after newer ones
    deliver(p, m, luck < .9);                                // the answer can be lost as well
    if (luck > .8 && p.session === m.session) deliver(p, m, false); // repeated
  }
  function read(p) { // the next command
    const m = p.inbox.shift();
    if (!m || m.c <= p.seen) return;
    p.seen = m.c;
    if (m.type === 'cancel') return drop(p, m.id);
    p.running.add(m.id);
    assert.ok(p.running.size <= p.places, `${p.workerId} runs ${p.running.size} in ${p.places} places`);
  }
  function finish(p, id) { // also again, when the answer to the last time was lost
    const outcome = p.finished.get(id) ?? (chance(.8) ? 'done' : pick(['failed', 'cancelled', 'request_fault', 'rejected']));
    p.running.delete(id); p.finished.set(id, outcome);
    if (chance(.2)) return;
    if (!call(p, p.session, () => reg.contact(p.session))) return;
    if (mine(p, id)) {
      assert.equal(reg.settle(id, outcome), true); assert.equal(fate.get(id), 'open');
      fate.set(id, 'settled'); count.settled++;
    }
    assert.equal(reg.settle(id, outcome), false, 'the same message again changes nothing');
    if (chance(.8)) p.finished.delete(id);
  }
  function assign(avoid = null) {
    const list = reg.candidates({model: pick(['m', null])}, {avoid});
    if (!list.length) return false;
    const {workerId} = pick(list), row = reg.list().find(w => w.workerId === workerId), load = reg.backends().find(b => b.id === row.backend.id);
    assert.equal(row.state, 'ready'); assert.ok(row.active < row.places); assert.ok(load.active + load.held < load.places, 'the budget of the backend');
    const id = `job${++jobs}.1.1`, p = procs.get(workerId), c = numbers + 1, a = reg.assign(workerId, id, {c, workMs: 100});
    fate.set(id, 'open'); count.assigned++;
    if (p.session === a.session) send(p, {type: 'start', id}); else numbers++; // otherwise that process is gone, and nobody here knows it yet
    return true;
  }
  function pass(ms, asleep) {
    t += ms;
    for (const p of procs.values()) if (p.session && t - p.lastGood > 5000) giveUp(p); // a worker stops itself before its lease ends
    if (asleep) reg.resumeAfterPause();
    const before = reg.nextDeadline(), e = reg.expire();
    if (e.lost.length || e.changed.length) assert.ok(before !== null && before <= t, 'nextDeadline had announced it');
    record(e.lost);
    assert.ok((reg.nextDeadline() ?? Infinity) > t);
  }
  function inspect() {
    const rows = reg.list(), backends = new Map(reg.backends().map(b => [b.id, b])), seen = new Set(), rooms = new Map(), ready = [];
    for (const w of rows) {
      assert.ok(w.active <= w.places, `${w.workerId}: ${w.active} of ${w.places}`);
      for (const {attempt} of w.startedJobs) {
        assert.ok(!seen.has(attempt), 'an attempt has one owner'); seen.add(attempt);
        assert.equal(fate.get(attempt), 'open'); assert.equal(reg.owner(attempt).workerId, w.workerId);
      }
      if (w.state !== 'ready') continue;
      ready.push(w.workerId);
      rooms.set(w.backend.id, (rooms.get(w.backend.id) ?? 0) + (w.breaker === 'half_open' ? 1 : w.places - w.active));
    }
    for (const [id, f] of fate) if (f === 'open') assert.ok(seen.has(id), `${id} has vanished without a report`);
    let expected = 0;
    for (const [id, n] of rooms) { const b = backends.get(id); expected += Math.min(n, Math.max(0, b.places - b.active - b.held)); }
    const free = reg.free(), list = reg.candidates({});
    assert.equal(free, expected); assert.ok(free >= 0);
    assert.equal(free > 0, list.length > 0); assert.equal(reg.why({}) === null, free > 0);
    for (const c of list) assert.ok(ready.includes(c.workerId), 'only ready workers are candidates');
    if (quick) {
      const load = {};
      for (const p of procs.values()) for (const id of p.running) if (!id.startsWith('old')) load[BACKENDS[p.workerId].id] = (load[BACKENDS[p.workerId].id] ?? 0) + 1;
      assert.ok((load.gpu ?? 0) <= 3, `the model server really runs ${load.gpu}`);
    }
  }

  for (const id of Object.keys(BACKENDS)) boot(id);
  for (let step = 0; step < steps; step++) {
    const p = pick([...procs.values()]), what = r();
    if (what < .15) pass(Math.floor(r() * 400));
    else if (what < .155) pass(Math.floor(r() * 9000), chance(.3));
    else if (what < .4) assign(chance(.3) ? pick(['w1', 'w2', 'w3', 'w4']) : null);
    else if (what < .41) { const f = reg.free(); let n = 0; while (assign()) n++; assert.equal(n, f, 'free() is exactly what can be started'); }
    else if (what < .415) reg.drain(p.workerId, chance(.3));
    else if (p.dead) { if (chance(.1)) boot(p.workerId, p); }
    else if (!p.session) { if (chance(.5)) register(p); }
    else if (what < .42) { giveUp(p); p.dead = true; p.running.clear(); p.stopping.clear(); } // killed
    else if (what < .424) { const s = p.session; giveUp(p); p.dead = true; p.running.clear(); p.stopping.clear(); const a = call(p, s, () => reg.leave(s)); if (a) record(a.losses); }
    else if (what < .43) { // a second process with the same id
      if (!['left', 'unreachable', undefined].includes(reg.list().find(w => w.workerId === p.workerId)?.state))
        assert.throws(() => reg.register({workerId: p.workerId, incarnation: hex(5), places: 9, models: [], kind: 'synthetic', backend: {id: 'x', places: 9}, ready: true, holding: []}), e => e.code === 'id_in_use');
    } else if (what < .44) { const old = p.session; register(p); if (p.session !== old) assert.throws(() => reg.contact(old), e => e.status === 410); } // reconnects
    else if (what < .45) { reg.stream(p.session, false); p.open = false; p.inbox = []; }
    else if (what < .5) { // opens its command stream: what it has not read comes again, as far as it still makes sense
      if (!call(p, p.session, () => { reg.stream(p.session, true); return true; })) continue;
      p.open = true; p.inbox = p.sent.filter(m => m.c > p.seen && (m.type === 'cancel' || mine(p, m.id)));
    } else if (what < .51) p.places = Math.min(5, p.places + 1);
    else if (what < .67) heartbeat(p);
    else if (what < .69) { const m = p.late.splice(Math.floor(r() * p.late.length), 1)[0]; if (m) deliver(p, m, false); }
    else if (what < .85) read(p);
    else if (what < .88) { const id = pick([...p.stopping]); if (id) { p.stopping.delete(id); p.running.delete(id); } } // has really stopped now
    else {
      const id = pick([...p.running].filter(x => !p.stopping.has(x)).concat([...p.finished.keys()]));
      if (!id) continue;
      if (!p.finished.has(id) && chance(.4)) { if (call(p, p.session, () => reg.contact(p.session)) && mine(p, id)) reg.accepted(id); } else finish(p, id);
    }
    try { inspect(); } catch (e) { e.message = `seed ${seed}, step ${step}: ${e.message}`; throw e; }
  }
  pass(100000);
  for (const [id, f] of fate) assert.notEqual(f, 'open', `${id} was never reported`);
  assert.equal(count.settled + count.lost, count.assigned);
  return count;
}

test('thousands of random steps, with lost, repeated and late messages: the rules hold after each one', () => {
  const sum = {};
  for (let seed = 1; seed <= 24; seed++) for (const [k, v] of Object.entries(simulate(seed, 1500))) sum[k] = (sum[k] ?? 0) + v;
  for (const k of ['assigned', 'settled', 'lost', 'taken', 'ended']) assert.ok(sum[k] > 50, `the simulation is too tame: ${k} ${sum[k]}`);
});
