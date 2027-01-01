'use strict';
// The coordinator's side of the fleet (docs/FLEET.md): looks like one worker to queue.js, and hands each run to one of several worker
// processes that have connected to a separate listener. The queue decides which request is next, router.js which process runs it,
// registry.js who is alive and has room. This file carries the messages and decides when a run is really over.
const http = require('node:http');
const {VERSION, FINAL, attemptId, authorized, check, refuse} = require('./protocol');
const {STRATEGIES, expectedMs} = require('./router');
const {HttpError} = require('../runtime/errors');
const {send, readJson, hostGuard, checkBind, isLoopback} = require('../runtime/http');

// Failures that come from the request itself and say nothing about the worker, as in queue.js.
const REQUEST_FAULTS = new Set(['model_not_found', 'context_exceeded', 'no_prompt', 'invalid_model']);
const GONE = ['left', 'unreachable'], HOST = '127.0.0.1', MAX_UNREAD = 8 * 1024 * 1024, REMEMBERED = 1000;
const err = (code, message, extra) => Object.assign(new Error(message || code), {code, retryable: false, charged: true, lostWorker: false, ...extra});
const ended = session => Object.assign(refuse('session_ended', 'this session is over; register again'), {session});

// store, registry, router: see section 12. kind: 'synthetic' or 'real', fixed for the life of the coordinator.
// rates: nominal speed for the rules, never a live one. The times are those of the registry.
function createFleet({store = null, registry, router, kind = 'synthetic', rates, port = 8788, host = HOST, token, clock = () => performance.now()} = {}) {
  if (!['synthetic', 'real'].includes(kind)) throw new Error('kind must be synthetic or real');
  if (typeof token !== 'string' || token.length < 16) throw new Error('the fleet needs a token of at least 16 characters');
  if (!isLoopback(checkBind(host))) throw new Error('the fleet listener is for this computer only');
  const T = registry.times, guard = hostGuard({bind: host});
  const pingMs = Math.min(T.pingMs, T.heartbeatMs); // workers take a stream for dead after 2.5 heartbeats without a line
  const epoch = store?.epoch ?? 1, mock = kind === 'synthetic';
  const links = new Map();    // session -> L, one connected process
  const runs = new Map();     // attempt -> R, every run() that has not settled
  const finished = new Map(); // attempt -> last seq, for messages that come again after the end
  const capacity = new Set(), holders = new Set(), listeners = new Set();
  const counters = {registrations: 0, assigned: 0, done: 0, failed: 0, cancelled: 0, rejected: 0, lost: 0, stale: 0, repeated: 0, gaps: 0, pauses: 0};
  let server = null, closed = false, halted = null, starts = 0, timer = null, due = null, nextPing = 0, told = false;

  const remember = (map, key, value) => { map.delete(key); map.set(key, value); if (map.size > REMEMBERED) map.delete(map.keys().next().value); };
  function emit(type, data) { for (const fn of [...listeners]) { try { fn(type, data); } catch { /* watching must not stop the fleet */ } } }
  // Free places may have changed. The queue hears it later, once, and never from inside one of its own calls.
  function changed() {
    arm();
    if (told || closed || halted) return;
    told = true;
    queueMicrotask(() => { told = false; if (!closed && !halted) for (const fn of [...capacity]) fn(); });
  }
  // The constant change between ready and busy is no news.
  function tellChange({workerId, from, to, reason}) {
    const calm = s => s === 'busy' ? 'ready' : s;
    if (calm(from) !== calm(to)) emit('fleet_worker', {worker: workerId, from, to, reason: reason ?? null});
  }

  /* ---------- time: one timer for everything ---------- */

  function arm() {
    awake();
    clearTimeout(timer); timer = null;
    if (closed || halted) return;
    const at = [registry.nextDeadline() ?? Infinity];
    if ([...links.values()].some(l => l.res)) at.push(nextPing);
    for (const r of runs.values()) if (r.releaseAt !== null) at.push(r.releaseAt);
    const next = Math.min(...at);
    if (next === Infinity) return;
    due = Math.max(next, clock());
    timer = setTimeout(tick, Math.min(due - clock() + 1, 2 ** 30));
  }
  // If this process was asleep, silence says nothing about the workers. Asked before anything else that happens here: after a sleep the
  // first message can be handled before the late timer.
  function awake() {
    if (due === null || clock() - due <= T.pauseMs) return;
    const late = clock() - due;
    due = null; counters.pauses++;
    registry.resumeAfterPause();
    for (const r of runs.values()) if (r.releaseAt !== null) r.releaseAt += late;
    emit('coordinator_paused', {ms: Math.round(late)});
  }
  function tick() {
    if (closed || halted) return;
    awake();
    const now = clock();
    if (now >= nextPing) { nextPing = now + pingMs; for (const l of links.values()) write(l, '{"type":"ping"}\n'); }
    const {losses, changed: news} = registry.expire();
    for (const x of losses) lose(x);
    for (const x of news) {
      tellChange(x);
      if (x.to !== 'unreachable') continue;
      const l = [...links.values()].find(y => y.workerId === x.workerId);
      if (l) part(l);
    }
    for (const r of [...runs.values()]) if (r.releaseAt !== null && now >= r.releaseAt) release(r);
    changed();
  }
  // This session is over. Runs whose loss was known, but not whether they still took a place, are over with it.
  function part(l, silent = true) {
    links.delete(l.session); hangUp(l);
    for (const r of [...runs.values()]) if (r.l === l && r.loss && r.releaseAt === null) free(r, silent);
  }

  /* ---------- commands ---------- */

  function write(l, line) {
    if (!l.res) return;
    if (l.res.writableLength > MAX_UNREAD) { hangUp(l); return; } // does not read; it will open a new stream and say how far it got
    l.res.write(line);
  }
  function command(l, message) {
    const m = {c: ++l.c, ...message};
    l.open.set(m.c, m); write(l, JSON.stringify(m) + '\n');
    return m.c;
  }
  const read = (l, seen) => { for (const c of l.open.keys()) if (c <= seen) l.open.delete(c); };
  function hangUp(l) {
    const res = l.res;
    if (!res) return;
    l.res = null; res.destroy();
    if (links.get(l.session) === l) { registry.stream(l.session, false); changed(); }
  }
  // Only what still makes sense is sent again: a start whose attempt is still wanted, the last word about draining, every cancel.
  function wanted(l, m) {
    if (m.type === 'start') { const r = runs.get(m.attempt); return !!r && !r.stopping && !r.loss; }
    if (m.type === 'drain' || m.type === 'resume') return ![...l.open.values()].some(x => x.c > m.c && (x.type === 'drain' || x.type === 'resume'));
    return true;
  }
  function openCommands(l, seen, res) {
    hangUp(l);
    read(l, seen);
    res.writeHead(200, {'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff'});
    res.write('{"type":"ping"}\n');
    l.res = res;
    res.on('close', () => { if (l.res === res) hangUp(l); }); res.on('error', () => { /* close follows */ });
    for (const [c, m] of [...l.open]) if (wanted(l, m)) write(l, JSON.stringify(m) + '\n'); else l.open.delete(c);
    nextPing ||= clock() + pingMs;
    registry.stream(l.session, true); changed();
  }

  /* ---------- one run ---------- */

  function run(job, ctx) {
    return new Promise((resolve, reject) => {
      if (closed || halted) throw err('shutting_down', null, {retryable: true, charged: false});
      awake();
      const candidates = registry.candidates(job, {avoid: job.avoid});
      if (!candidates.length) throw err(registry.why(job) ?? 'no_worker', null, {retryable: true, charged: false});
      const {worker, why} = router.choose(candidates, job), workerId = worker;
      const l = [...links.values()].find(x => x.workerId === workerId);
      if (!l) throw err('no_worker', null, {retryable: true, charged: false});
      const attempt = attemptId(job.id, epoch, job.attempt ?? ++starts);
      // Stored before anybody can act on it. If that fails it throws, and nothing is sent.
      let wanted;
      try { wanted = ctx.assigned?.({worker: workerId, incarnation: l.incarnation, attempt, why}); } catch (e) { halt(e); throw e; }
      if (wanted === false) throw err('aborted');
      const c = l.c + 1; // of the start command, so that the registry can tell from `seen` whether the worker has read it
      registry.assign(workerId, attempt, {workMs: expectedMs(candidates.find(x => x.workerId === workerId), job), c});
      const r = {attempt, c, l, workerId, incarnation: l.incarnation, ctx, resolve, reject, seq: 0, releaseAt: null,
        stopping: false, loss: null, packet: false, noted: new Set()};
      runs.set(attempt, r); counters.assigned++;
      ctx.settled?.catch(halt); // the end of this run could not be stored
      const {id, inputTokens, prompt, model, maxTokens, planKey, generation, predictedOutput, timeoutMs} = job;
      command(l, {type: 'start', attempt, job: JSON.parse(JSON.stringify({id, inputTokens, prompt, model, maxTokens, planKey, generation, predictedOutput, timeoutMs}))}); // no undefined fields
      ctx.signal?.addEventListener('abort', () => stop(r), {once: true});
      if (ctx.signal?.aborted) stop(r);
      changed();
    });
  }
  // The job no longer wants this run. It is over only when the worker says so, or when its lease ends.
  function stop(r) {
    if (r.stopping || runs.get(r.attempt) !== r || closed || halted) return;
    r.stopping = true;
    if (!r.loss && links.get(r.l.session) === r.l) command(r.l, {type: 'cancel', attempt: r.attempt});
  }
  // The place is free. From here on nothing about this attempt can change anything.
  function over(r, outcome, error) {
    if (runs.get(r.attempt) !== r) return;
    runs.delete(r.attempt); remember(finished, r.attempt, r.seq);
    if (!r.loss) registry.settle(r.attempt, REQUEST_FAULTS.has(error?.code) ? 'request_fault' : outcome);
    counters[outcome]++;
    changed();
    if (error) r.reject(r.stopping ? err('aborted') : error); else r.resolve();
  }
  const release = r => over(r, 'lost', r.loss);
  // A silent worker's request may still be in a model server that others use, so there the place is taken a little longer.
  function free(r, silent) {
    const shared = silent && [...links.values()].some(l => l.session !== r.l.session && l.backend.id === r.l.backend.id);
    if (shared) r.releaseAt = clock() + T.marginMs; else release(r);
  }
  // x: {attempt, why, charged} from the registry. The attempt can no longer change its job. What is left is when the place is free:
  // at once, unless nobody can know whether the worker runs it. Then it is told to stop, and the next list of what it holds decides.
  function lose({attempt, why, charged}) {
    const r = runs.get(attempt);
    if (!r || r.loss) return;
    r.loss = err(why, 'the worker process was lost', {retryable: true, charged, lostWorker: r.workerId});
    if (why !== 'start_unconfirmed') return free(r, why === 'lease_expired');
    if (!r.stopping && links.get(r.l.session) === r.l) command(r.l, {type: 'cancel', attempt});
  }

  /* ---------- messages ---------- */

  // An event that belongs to no current attempt, or to a job that no longer wants it. Counted, and nothing else.
  function stale(event, workerId, r = null) {
    if (event.type === 'cancelled') return;
    counters.stale++;
    if (!r || !r.noted.has(event.type)) emit('stale', {attempt: event.attempt, worker: workerId, message: event.type}); // not `type`: an event of the queue has its own
    r?.noted.add(event.type);
  }
  function apply(r, e) {
    const {ctx} = r;
    r.seq = e.seq;
    if (e.seq === 1 && e.type !== 'rejected' && e.type !== 'cancelled') registry.accepted(r.attempt);
    if (r.stopping && e.type !== 'accepted') stale(e, r.workerId, r);
    if (r.stopping && !FINAL.includes(e.type)) return;
    if (!r.packet && ['progress', 'text', 'usage'].includes(e.type)) { r.packet = true; ctx.upstream?.(); }
    if (e.type === 'headers') ctx.headers?.();
    else if (e.type === 'progress') ctx.progress?.({processed: e.processed, total: e.total});
    else if (e.type === 'text') { if (e.tokens !== undefined) ctx.tokens?.(e.tokens); ctx.text(e.text); }
    else if (e.type === 'usage') { const {attempt, seq, type, ...usage} = e; ctx.usage?.(usage); }
    else if (e.type === 'done') over(r, 'done');
    else if (e.type === 'rejected') over(r, 'rejected', err('rejected_' + e.reason, null, {retryable: true, charged: false, lostWorker: r.workerId}));
    else if (e.type === 'failed') over(r, 'failed', err(e.code, null, {retryable: e.retryable}));
    else if (e.type === 'cancelled') over(r, 'cancelled', err('worker_stopped', null, {retryable: true})); // we did not ask: as good as a loss
  }
  const acks = (ids, out = {}) => { for (const id of ids) { const seq = runs.get(id)?.seq ?? finished.get(id); if (seq !== undefined) out[id] = seq; } return out; };

  const calls = {
    register(body) {
      const m = check.register(body);
      if ((m.kind === 'synthetic') !== mock) throw refuse('wrong_kind', `this coordinator takes ${kind} workers only`);
      const {session, losses, stop: abort} = registry.register(m);
      counters.registrations++;
      const l = {session, workerId: m.workerId, incarnation: m.incarnation, backend: m.backend, c: 0, open: new Map(), res: null, drain: null}, old = [...links.values()].find(x => x.workerId === m.workerId);
      links.set(session, l);
      for (const x of losses) lose(x);
      for (const r of runs.values()) if (r.l === old && r.incarnation === m.incarnation && m.holding.includes(r.attempt)) { // it goes on with these
        r.l = l; r.c = 0; // it holds the attempt, so it has read the start; numbers begin again in the new session
        if (r.stopping || r.loss) command(l, {type: 'cancel', attempt: r.attempt});
      }
      if (old) { part(old, false); if (old.drain && old.incarnation === m.incarnation) command(l, {type: l.drain = old.drain}); }
      for (const fn of holders) fn(m.incarnation, m.holding);
      changed();
      return {session, epoch, heartbeatMs: T.heartbeatMs, selfStopMs: T.selfStopMs, leaseMs: T.leaseMs, stop: abort};
    },
    heartbeat(body) {
      const m = check.heartbeat(body), l = link(m.session);
      const {stop: abort, losses} = registry.heartbeat(m);
      read(l, m.seen);
      for (const x of losses) lose(x);
      const holding = new Set(m.holding);
      for (const r of [...runs.values()]) if (r.l === l && r.loss && r.releaseAt === null && m.seen >= r.c && !holding.has(r.attempt)) release(r); // an unconfirmed start: the worker has read past it and does not run it
      for (const fn of holders) fn(l.incarnation, m.holding);
      changed();
      return {n: m.n, stop: abort, ack: acks(m.holding)};
    },
    async events(body) {
      const m = check.events(body), l = link(m.session), ack = {}, old = new Set(), ends = [];
      registry.contact(m.session);
      for (const e of m.events) {
        const r = runs.get(e.attempt);
        if (!r || r.incarnation !== l.incarnation || r.loss) {
          const known = finished.get(e.attempt);
          if (!r && known >= e.seq) counters.repeated++; // the answer to its last message was lost
          else { stale(e, l.workerId, r); old.add(e.attempt); }
          ack[e.attempt] = Math.max(ack[e.attempt] ?? 0, e.seq, known ?? 0);
        } else {
          if (e.seq === r.seq + 1) {
            try { apply(r, e); } catch (x) { halt(x); throw x; }
            if (FINAL.includes(e.type)) ends.push(r.ctx.settled);
          } else if (e.seq <= r.seq) counters.repeated++; else counters.gaps++;
          ack[e.attempt] = r.seq;
        }
      }
      changed();
      // The worker may forget its events only when the queue has dealt with them and the store has written it down.
      await Promise.all(ends); await new Promise(r => setImmediate(r));
      return {ack, stale: [...old]};
    },
    leave(body) {
      const m = check.leave(body), l = link(m.session);
      for (const x of registry.leave(m.session).losses) lose(x);
      part(l, false); changed();
      return {};
    },
  };
  const link = session => links.get(session) ?? (() => { throw ended(session); })();

  async function handle(req, res) {
    guard(req);
    if (req.headers.origin !== undefined) throw new HttpError(403, 'bad_origin', 'this listener is not for web pages');
    if (!authorized(req.headers.authorization, token)) throw refuse('unauthorized', 'wrong or missing token');
    if (req.headers['x-fleet-protocol'] !== String(VERSION)) throw refuse('wrong_version', `this coordinator speaks version ${VERSION} of the fleet protocol`);
    const u = new URL(req.url, 'http://fleet'), name = /^\/fleet\/v1\/(\w+)$/.exec(u.pathname)?.[1];
    if (name === 'commands') {
      if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'GET only');
      const session = u.searchParams.get('session') ?? '', seen = Number(u.searchParams.get('seen') ?? 0);
      if (!/^[0-9a-f]{32}$/.test(session) || !Number.isSafeInteger(seen) || seen < 0) throw refuse('invalid_message', 'session and seen are needed');
      awake();
      const l = link(session);
      registry.contact(session);
      return openCommands(l, seen, res);
    }
    if (!name || !Object.hasOwn(calls, name)) throw new HttpError(404, 'not_found', 'unknown call');
    if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'POST only');
    const body = await readJson(req);
    if (closed || halted) return res.destroy();
    awake();
    const answer = await calls[name](body);
    if (halted) return res.destroy(); // not stored, so not acknowledged
    send(res, 200, answer);
  }
  function serve(req, res) {
    if (closed || halted) return res.destroy();
    handle(req, res).catch(e => {
      if (halted || res.headersSent) return res.destroy();
      const known = Number.isInteger(e.status);
      send(res, known ? e.status : 500, {error: {code: known ? e.code : 'internal', message: known ? e.message : 'internal error'}, ...(e.status === 410 ? {session: e.session} : {})});
    });
  }

  /* ---------- for serve.js and the pages ---------- */

  function setDraining(workerId, on) {
    const l = [...links.values()].find(x => x.workerId === workerId);
    if (!l) throw new HttpError(404, 'unknown_worker', 'no connected worker has this name');
    registry.drain(workerId, on); command(l, {type: l.drain = on ? 'drain' : 'resume'});
    changed();
  }
  // The store has failed: from this moment nothing is started, accepted or acknowledged. The process is about to end.
  function halt(error) {
    if (halted) return;
    halted = error ?? new Error('halted');
    clearTimeout(timer);
    for (const l of links.values()) { const res = l.res; l.res = null; res?.destroy(); }
    server?.closeAllConnections();
  }
  function snapshot({launcher = false, recovery = null} = {}) {
    const workers = registry.list().map(w => ({...w, startedJobs: w.startedJobs.map(j => ({...j, accepted: runs.get(j.attempt)?.seq > 0}))}));
    return {mode: 'fleet', kind, routing: router.strategy, strategies: [...STRATEGIES], epoch, launcher, recovery,
      times: {heartbeatMs: T.heartbeatMs, suspectMs: T.suspectMs, selfStopMs: T.selfStopMs, leaseMs: T.leaseMs}, free: registry.free(), workers, backends: registry.backends(), counters: {...counters}};
  }

  return {
    kind: 'fleet', mock, elastic: true, rates, fleetKind: kind, epoch,
    get modelId() { return [...new Set(registry.list().flatMap(w => GONE.includes(w.state) ? [] : w.models))].join(', ') || null; },
    free: () => closed || halted ? 0 : registry.free(),
    can: job => closed || halted ? 'no_worker' : registry.why(job),
    onCapacity(fn) { capacity.add(fn); return () => capacity.delete(fn); },
    onHolding(fn) { holders.add(fn); return () => holders.delete(fn); }, // fn(incarnation, [attempt]) whenever a process has said what it holds
    // Nobody is connected: then nothing is known, and a request may wait for whoever comes.
    unknownModel: model => registry.list().some(w => !GONE.includes(w.state)) && !registry.knows(model),
    run,
    onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    listen: () => new Promise((resolve, reject) => {
      server = http.createServer({requestTimeout: 10000, keepAliveTimeout: 15000}, serve);
      server.once('error', reject);
      server.listen(port, host, () => { server.off('error', reject); resolve(server.address().port); });
    }),
    snapshot,
    drain: workerId => setDraining(workerId, true),
    resume: workerId => setDraining(workerId, false),
    setRouting(strategy) { router.set(strategy); return router.strategy; },
    halt,
    // Runs that have not settled stay unsettled on purpose: a clean stop leaves their jobs open in the store, as a crash would.
    async close() {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      for (const l of links.values()) { const res = l.res; l.res = null; res?.end(); }
      if (!server?.listening) return;
      const gone = new Promise(r => server.close(r));
      server.closeIdleConnections();
      setTimeout(() => server.closeAllConnections(), 200).unref();
      await gone;
    },
  };
}
module.exports = {createFleet};
