'use strict';
// Who is in the fleet, what each worker holds, and how much room is left (docs/FLEET.md sections 3, 4, 5 and 7).
// Pure bookkeeping: no timers, no input or output, no job states. The caller hands in checked messages, calls expire() at
// nextDeadline(), and does to the jobs what the answers say. Every attempt that ends here is reported once, in the answer of the call
// that ended it. Nothing is ever reported later.
//
// An entry belongs to one process (incarnation) and outlives its sessions, because attempts belong to the process. An attempt is
//   current   it may change its job, and it takes a place
//   held      it may not, but it is or may be computing: it still takes a place of the worker and of the backend
//   settled   its last event was handled; the worker may list it until it hears so. It takes no place
const {randomBytes} = require('node:crypto');
const {createBreaker} = require('../runtime/breaker');
const {LIMITS, checkTimes, parseAttempt, refuse} = require('./protocol');

const ENDED = {left: 'worker_left', unreachable: 'lease_expired', replaced: 'worker_replaced'}; // why attempts are lost; also: not_held, stopped_itself, start_unconfirmed
// request_fault: it failed, but for a reason in the request itself, which says nothing about the worker.
// lost: the caller gives it up without a word from the worker, so the place stays taken until the worker no longer lists it.
const OUTCOMES = ['done', 'failed', 'timeout', 'request_fault', 'cancelled', 'rejected', 'lost'];
const positive = v => Number.isFinite(v) && v > 0 ? v : null;

// kind: refuse workers of another kind. breaker: options of runtime/breaker.js. newId: makes session ids.
function createRegistry({clock = () => performance.now(), times, breaker = {}, kind = null, newId = () => randomBytes(16).toString('hex')} = {}) {
  const T = checkTimes(times), strict = {...breaker, threshold: breaker?.threshold === 0 ? Infinity : breaker?.threshold}; // 0: no breaker, as in queue.js
  const workers = new Map();   // workerId -> entry of its newest process
  const ghosts = new Set();    // entries of older processes that may still burden a backend
  const sessions = new Map();  // session -> entry, until the session ends
  const current = new Map();   // attempt id -> attempt
  const records = new Map();   // workerId -> what survives a restart of the process: breaker and counters
  const offered = new Map();   // model -> when a worker that is gone last offered it
  const announced = new Map(); // workerId -> the state expire() reported last
  let uses = 0;

  /* ---------- computed, never stored ---------- */

  const leaseEnd = e => e.heard + T.leaseMs;
  const live = (e, now) => !e.end && now < leaseEnd(e);
  const own = e => [...current.values()].filter(a => a.entry === e);
  const holds = (e, now) => [...e.held.values()].filter(a => now < a.until);
  const active = (e, now) => own(e).length + holds(e, now).length;
  const trialAt = (e, now) => records.get(e.workerId).breaker.state(now) === 'half_open';
  function room(e, now) { // free places of this process, whatever its state
    const left = Math.max(0, e.places - active(e, now));
    return trialAt(e, now) ? (records.get(e.workerId).trial ? 0 : Math.min(left, 1)) : left; // one trial at a time, however many places
  }
  // The first line that applies is the state: section 4.
  function look(e, now) {
    if (e.end === 'left') return ['left', null];
    if (!live(e, now)) return ['unreachable', 'lease_expired'];
    if (now >= e.heard + T.suspectMs) return ['suspect', 'no_contact'];
    if (e.askedToDrain || e.saysDraining) return ['draining', null];
    if (!e.ready) return ['unhealthy', 'not_ready'];
    if (!e.stream) return ['unhealthy', 'no_command_stream'];
    if (!records.get(e.workerId).breaker.allows(now)) return ['unhealthy', 'breaker_open'];
    return [room(e, now) ? 'ready' : 'busy', null];
  }
  // Workers on one model server share its places. They may disagree about how many there are, so the smallest number counts.
  const budget = (id, now) => Math.min(...[...workers.values()].filter(e => e.backend.id === id && live(e, now)).map(e => e.backend.places));
  function load(id, now) {
    const held = [...workers.values(), ...ghosts].flatMap(e => holds(e, now)).filter(a => a.backend === id).length;
    return {active: [...current.values()].filter(a => a.backend === id).length, held};
  }
  const spare = (id, now) => { const l = load(id, now); return Math.max(0, budget(id, now) - l.active - l.held); };
  const serves = (e, job) => job?.model === undefined || job?.model === null || e.models.includes(job.model);
  const open = (e, now) => look(e, now)[0] === 'ready' ? Math.min(room(e, now), spare(e.backend.id, now)) : 0;

  /* ---------- ends of attempts ---------- */

  function blame(e, now) { const r = records.get(e.workerId); r.trial = null; r.breaker.failure(now); }
  function lose(a, why, charged, until, now) {
    current.delete(a.id);
    records.get(a.entry.workerId).lost++;
    if (until > now) { a.until = until; a.entry.held.set(a.id, a); }
    return {attempt: a.id, workerId: a.entry.workerId, incarnation: a.entry.incarnation, why, charged};
  }
  // Until when may a process that was SEEN to end burden its backend? A synthetic one computes inside itself, so it stops with it.
  // A model server notices a closed connection a little later.
  const goneBy = (e, now) => now + (e.kind === 'synthetic' ? 0 : T.marginMs);
  function end(e, how, now) {
    const until = how === 'unreachable' ? leaseEnd(e) + T.marginMs : goneBy(e, now);
    const losses = own(e).map(a => lose(a, ENDED[how], how !== 'left' || a.accepted, until, now));
    for (const a of e.held.values()) a.until = Math.min(a.until, until);
    if (losses.length) blame(e, now); // one death is one failure, however many places the worker had
    for (const m of e.models) offered.set(m, now);
    sessions.delete(e.session);
    Object.assign(e, {end: how, endedAt: now, stream: false});
    return losses;
  }
  // Compares what the worker says it holds with what it should hold. An attempt that it does not list is over there, but only if the
  // worker had read the start when it made the list: `a.listed` (an earlier list had it) or a command number that it has seen.
  // Without a number, a start counts as read after the time in which it should have been confirmed.
  // `dropped`: those on the list whose work the worker has given up. They still fill a place, but nobody will get a result from them.
  function reconcile(e, list, now, seen, dropped = []) {
    const listed = new Set(list), losses = [], stop = [], registering = seen === null;
    const read = a => registering || a.listed || (a.c === null ? now >= a.at + T.startMs : a.c <= seen);
    for (const a of own(e)) {
      if (listed.has(a.id)) {
        a.listed = true;
        if (dropped.includes(a.id)) losses.push(lose(a, 'stopped_itself', true, Infinity, now));
      }
      // Missing at registration without any sign that it ever arrived: that is an unconfirmed start, so it is not charged.
      else if (read(a)) losses.push(lose(a, 'not_held', !registering || a.accepted || a.listed, 0, now));
    }
    for (const map of [e.held, e.settled]) for (const a of map.values()) {
      if (listed.has(a.id)) { a.listed = true; a.until = Infinity; } else if (read(a)) map.delete(a.id);
    }
    for (const id of listed) {
      if (current.get(id)?.entry === e || e.settled.has(id)) continue;
      // Not one of ours, for example from before a restart of the coordinator. It is computing all the same.
      if (!e.held.has(id)) e.held.set(id, {id, entry: e, backend: e.backend.id, c: null, at: now, listed: true, until: Infinity});
      stop.push(id);
    }
    if (losses.length) blame(e, now);
    return {losses, stop};
  }

  /* ---------- messages of workers ---------- */

  const answer = (losses, more) => ({...more, lost: losses.map(l => l.attempt), losses});
  // A lease that is over stays over, also when expire() has not run yet. So after a pause of the coordinator call resumeAfterPause() first.
  function contact(session) {
    const e = sessions.get(session), now = clock();
    if (!e || !live(e, now)) throw refuse('session_ended', 'this session has ended, register again');
    e.heard = e.lastContact = now;
    return e;
  }
  function register(m) {
    const now = clock(), old = workers.get(m.workerId), same = old?.incarnation === m.incarnation, losses = [];
    if (kind && m.kind !== kind) throw refuse('wrong_kind', `this fleet takes ${kind} workers only`);
    if (old && !old.end && !live(old, now)) losses.push(...end(old, 'unreachable', now));
    if (old && !same) {
      const exited = m.replaces === old.incarnation;
      if (!old.end && !exited) throw refuse('id_in_use', 'another process with this id is still connected');
      if (!old.end) losses.push(...end(old, 'replaced', now));
      else if (exited) for (const a of old.held.values()) a.until = Math.min(a.until, goneBy(old, now));
      if (old.held.size) ghosts.add(old);
    }
    if (!records.has(m.workerId)) records.set(m.workerId, {breaker: createBreaker(strict), trial: null, done: 0, failed: 0, lost: 0, last: 0});
    // A process that was given up and replaced can come back after its successor has ended. What it holds is known already.
    const e = same ? old : [...ghosts].find(g => g.workerId === m.workerId && g.incarnation === m.incarnation) ??
      {workerId: m.workerId, incarnation: m.incarnation, held: new Map(), settled: new Map(), askedToDrain: false, saysDraining: false, observed: null, rssMB: null, since: now};
    ghosts.delete(e); sessions.delete(e.session);
    Object.assign(e, {session: newId(), places: m.places, models: [...m.models], kind: m.kind, backend: {...m.backend}, rates: m.rates ? {...m.rates} : null,
      ready: m.ready, stream: false, n: 0, heard: now, lastContact: now, end: null, endedAt: null});
    workers.set(e.workerId, e); sessions.set(e.session, e);
    const r = reconcile(e, m.holding, now, null, m.stopped);
    return answer([...losses, ...r.losses], {session: e.session, stop: r.stop});
  }
  function heartbeat(m) {
    const e = contact(m.session), now = e.heard;
    if (m.n <= e.n) return answer([], {stop: []}); // late or repeated: it says that the worker lives, and nothing else
    const inputRate = positive(m.stats?.inputRate), outputRate = positive(m.stats?.outputRate);
    Object.assign(e, {n: m.n, ready: m.ready, places: m.places, saysDraining: m.draining, rssMB: m.stats?.rssMB ?? null,
      observed: inputRate || outputRate ? {inputRate, outputRate} : null});
    const r = reconcile(e, m.holding, now, m.seen);
    return answer(r.losses, {stop: r.stop});
  }
  function leave(session) {
    const e = contact(session);
    return answer(end(e, 'left', e.heard));
  }
  // The caller says false only for the stream that is open now: the end of a stream that was replaced means nothing.
  function stream(session, isOpen) {
    if (isOpen) contact(session).stream = true;
    else if (sessions.has(session)) sessions.get(session).stream = false;
  }

  /* ---------- time ---------- */

  function expire() {
    const now = clock(), losses = [], changed = [];
    for (const e of workers.values()) {
      if (e.end) continue;
      // The place stays taken: the command may still arrive, or the run may be under way.
      const silent = own(e).filter(a => waits(a) && a.startBy <= Math.min(now, leaseEnd(e)));
      losses.push(...silent.map(a => lose(a, 'start_unconfirmed', false, Infinity, now)));
      if (silent.length) blame(e, now);
      if (!live(e, now)) losses.push(...end(e, 'unreachable', now));
    }
    for (const e of [...workers.values(), ...ghosts]) for (const a of e.held.values()) if (now >= a.until) e.held.delete(a.id);
    const gone = [...workers.values()].filter(e => e.end).sort((a, b) => b.endedAt - a.endedAt);
    for (const [i, e] of gone.entries()) {
      if (i < LIMITS.goneWorkers && now < e.endedAt + T.keepMs) continue;
      for (const map of [workers, records, announced]) map.delete(e.workerId);
      if (e.held.size) ghosts.add(e);
    }
    for (const e of ghosts) if (!e.held.size) ghosts.delete(e);
    for (const [m, at] of offered) if (now >= at + T.keepMs) offered.delete(m);
    for (const e of workers.values()) {
      const [to, reason] = look(e, now), from = announced.get(e.workerId) ?? null;
      if (from === to) continue;
      announced.set(e.workerId, to);
      changed.push({workerId: e.workerId, from, to, reason});
    }
    return {...answer(losses), lost: losses, changed};
  }
  const waits = a => !a.accepted && !a.listed;
  // When expire() should run next; now, if a state has changed that it has not reported yet; null when nothing can happen by itself.
  // After expire() the caller should also look at free() again: a place can come back without any change of state.
  function nextDeadline() {
    const now = clock(), at = [];
    for (const e of workers.values()) {
      if (announced.get(e.workerId) !== look(e, now)[0]) return now;
      if (e.end) { at.push(e.endedAt + T.keepMs); continue; }
      at.push(leaseEnd(e));
      const more = [e.heard + T.suspectMs, records.get(e.workerId).breaker.openUntil ?? 0];
      at.push(...more.filter(t => t > now));
    }
    for (const a of current.values()) if (waits(a)) at.push(a.startBy);
    for (const e of [...workers.values(), ...ghosts]) for (const a of e.held.values()) at.push(a.until);
    const next = Math.min(...at);
    return next === Infinity ? null : next;
  }
  // The coordinator was asleep, so the silence was its own.
  function resumeAfterPause() {
    const now = clock();
    for (const e of workers.values()) if (!e.end) e.heard = now;
    for (const a of current.values()) if (waits(a)) a.startBy = now + T.startMs;
  }

  /* ---------- giving out work ---------- */

  const speed = e => e.observed ?? e.rates;
  const row = (e, now) => ({workerId: e.workerId, places: e.places, active: active(e, now), rates: e.rates && {...e.rates}, observed: e.observed && {...e.observed},
    outstandingWorkMs: own(e).reduce((sum, a) => sum + Math.max(0, a.workMs - (now - a.at)), 0), lastAssigned: records.get(e.workerId).last, backend: e.backend.id});
  // Who could start this job now. The list carries a hidden `excluded: {reason: number}` for the router's `why`.
  // avoid: a worker id, or several. They are left out only if somebody else is free now.
  function candidates(job, {avoid = null} = {}) {
    const now = clock(), excluded = {}, shunned = [].concat(avoid ?? []), count = (why, n = 1) => { excluded[why] = (excluded[why] ?? 0) + n; };
    let rows = [];
    for (const e of workers.values()) {
      const state = look(e, now)[0];
      if (state === 'left' || state === 'unreachable') continue;
      if (state !== 'ready') count(state);
      else if (!serves(e, job)) count('model');
      else if (!spare(e.backend.id, now)) count('backend_full');
      else rows.push(row(e, now));
    }
    const others = rows.filter(r => !shunned.includes(r.workerId));
    if (others.length && others.length < rows.length) { count('avoided', rows.length - others.length); rows = others; }
    return Object.defineProperty(rows, 'excluded', {value: excluded});
  }
  // Why the job cannot start now, or null. A worker that is silent, draining or unhealthy is no worker as long as it is so.
  function why(job) {
    const now = clock(), able = [...workers.values()].filter(e => ['ready', 'busy'].includes(look(e, now)[0])), fit = able.filter(e => serves(e, job));
    if (!able.length) return 'no_worker';
    if (!fit.length) return 'no_worker_for_model';
    if (fit.some(e => open(e, now))) return null;
    return fit.some(e => room(e, now)) ? 'backend_full' : 'workers_for_model_busy';
  }
  function free() { // how many requests could start now, if any worker suits them
    const now = clock(), rooms = new Map(); let sum = 0;
    for (const e of workers.values()) if (look(e, now)[0] === 'ready') rooms.set(e.backend.id, (rooms.get(e.backend.id) ?? 0) + room(e, now));
    for (const [id, n] of rooms) sum += Math.min(n, spare(id, now));
    return sum;
  }
  // workMs: expected duration (router.expectedMs). c: the number of the start command in this session, which makes `seen` in a heartbeat
  // meaningful. The backend is the one the worker registered with, so the caller cannot name a wrong one.
  function assign(workerId, id, {workMs = 0, c = null} = {}) {
    const e = workers.get(workerId), now = clock();
    if (!parseAttempt(id)) throw new TypeError('not an attempt id');
    if (current.has(id)) throw new Error(`attempt ${id} is assigned already`);
    if (!e || open(e, now) < 1) throw Object.assign(new Error(`worker ${workerId} has no free place`), {code: 'no_place', retryable: true, charged: false});
    const r = records.get(workerId);
    r.last = ++uses;
    if (trialAt(e, now)) { r.breaker.begin(now); r.trial = id; }
    current.set(id, {id, entry: e, backend: e.backend.id, workMs: positive(workMs) ?? 0, at: now, startBy: now + T.startMs, c, accepted: false, listed: false, until: Infinity});
    return {workerId, incarnation: e.incarnation, session: e.session};
  }
  function accepted(id) {
    const a = current.get(id);
    if (a) a.accepted = true;
    return !!a;
  }
  // The worker has said its last word about this attempt, so the place is free. false: it was not current any more, and nothing changed.
  function settle(id, outcome) {
    if (!OUTCOMES.includes(outcome)) throw new TypeError('outcome must be one of ' + OUTCOMES.join(', '));
    const a = current.get(id);
    if (!a) return false;
    const now = clock(), r = records.get(a.entry.workerId);
    if (outcome === 'lost') { lose(a, 'given_up', false, Infinity, now); blame(a.entry, now); return true; }
    current.delete(id);
    a.entry.settled.set(id, a);
    if (outcome === 'done') { r.done++; r.trial = null; r.breaker.success(); return true; }
    if (outcome === 'rejected') r.lost++; else if (outcome !== 'cancelled') r.failed++;
    if (outcome === 'failed' || outcome === 'rejected' || outcome === 'timeout') blame(a.entry, now);
    else if (r.trial === id) { r.trial = null; r.breaker.abandon(now); } // it proved nothing
    return true;
  }
  function drain(workerId, on = true) {
    const e = workers.get(workerId);
    if (!e || e.end) return false;
    e.askedToDrain = on;
    return true;
  }

  /* ---------- questions ---------- */

  function owner(id) { // of a current attempt only: nobody else may speak for a job
    const e = current.get(id)?.entry;
    return e ? {workerId: e.workerId, incarnation: e.incarnation, session: e.session} : null;
  }
  // Has this process registered here, and is this attempt of an earlier life of the coordinator over there?
  const released = (id, incarnation) => [...workers.values(), ...ghosts].some(e => e.incarnation === incarnation && !e.held.has(id) && current.get(id)?.entry !== e);
  const knows = model => [...workers.values()].some(e => live(e, clock()) && e.models.includes(model)) || clock() < (offered.get(model) ?? -Infinity) + T.keepMs;
  function list() {
    const now = clock();
    return [...workers.values()].sort((a, b) => a.workerId.localeCompare(b.workerId, 'en', {numeric: true})).map(e => {
      const r = records.get(e.workerId), [state, reason] = look(e, now), v = speed(e);
      return {workerId: e.workerId, incarnation: e.incarnation.slice(0, 8), state, reason, kind: e.kind, places: e.places, active: active(e, now), held: holds(e, now).length,
        models: [...e.models], backend: {...e.backend}, speed: v && {inputRate: v.inputRate ?? null, outputRate: v.outputRate ?? null}, rssMB: e.rssMB,
        done: r.done, failed: r.failed, lost: r.lost, lastContactMs: now - e.lastContact, since: e.since, breaker: r.breaker.state(now),
        startedJobs: own(e).map(a => ({id: parseAttempt(a.id).job, attempt: a.id, sinceMs: now - a.at}))};
    });
  }
  function backends() {
    const now = clock(), ids = new Set([...workers.values()].filter(e => live(e, now)).map(e => e.backend.id));
    for (const e of [...workers.values(), ...ghosts]) for (const a of holds(e, now)) ids.add(a.backend);
    for (const a of current.values()) ids.add(a.backend);
    return [...ids].map(id => { const places = budget(id, now); return {id, places: places === Infinity ? null : places, ...load(id, now)}; });
  }

  return {times: T, register, heartbeat, contact: session => { const {workerId, incarnation} = contact(session); return {workerId, incarnation}; }, stream, leave,
    expire, nextDeadline, resumeAfterPause, assign, accepted, settle, candidates, why, free, list, backends, owner, released, knows, drain};
}
module.exports = {createRegistry, OUTCOMES};
