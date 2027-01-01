'use strict';
// The worker's side of the internal protocol (docs/FLEET.md sections 3 to 6). It opens every connection, runs what it is told to run
// through an adapter (run(job, ctx), the same interface as every worker here) and reports each attempt as numbered events.
// The rule behind all of it: without a recent answer from the coordinator this process must assume that its work was given away.
const http = require('node:http');
const {VERSION, LIMITS, TIMES, check} = require('./protocol');
const {createLineParser} = require('../runtime/upstream');

const MAX_TEXT = LIMITS.textBytes / 4, MAX_ANSWER = 1024 * 1024; // MAX_TEXT in UTF-16 units, of at most 3 bytes each
const SAFE_CODE = /^[\w.-]{1,40}$/;
const DEFAULTS = {stuckMs: TIMES.stuckMs, retryMs: 250, maxRetryMs: 2000, idInUseMs: 1000};
const USAGE = ['promptTokens', 'cachedTokens', 'outputTokens', 'loadMs', 'promptEvalMs', 'evalMs'];
const err = (code, message, extra) => Object.assign(new Error(message || code), {code, ...extra});

// adapter: {run(job, ctx), health?() -> {ok, reason}, maxParallel?}. rates: nominal speed, if the adapter has one.
// onFatal(error): the worker cannot go on (wrong token, or a defect in one of the two programs); the process should end.
function createAgent({url, token, workerId, incarnation, replaces = null, places = 1, models = [], backend, kind = 'synthetic', adapter, rates = adapter?.rates,
  clock = () => performance.now(), times = {}, random = Math.random, log = () => {}, onFatal = () => {}} = {}) {
  const T = {...DEFAULTS, ...times}, origin = new URL(url), agent = new http.Agent({keepAlive: true, maxSockets: 4});
  let phase = 'starting'; // starting, registering, ready, recovering (lost contact, asking again), stopped
  let session = null, epoch = null, beatEvery = 1000, selfStopMs = 5000;
  let lastGood = 0;       // when the last heartbeat that was answered had been SENT, by this process's clock
  let n = 0, seen = 0, draining = false, healthy = true, everRegistered = false;
  let stream = null, lastLine = 0, isolatedUntil = -Infinity, pushing = false, flushing = false, beating = false, pushFailures = 0, pushAfter = -Infinity;
  // Two limits follow the heartbeat the coordinator asks for, so that a coordinator with other times needs no other workers.
  const scaled = ms => ms * beatEvery / TIMES.heartbeatMs;
  const requestMs = () => T.requestMs ?? Math.max(500, scaled(TIMES.requestMs)), silentMs = () => T.silentMs ?? scaled(TIMES.silentMs);
  let registration = 0;   // number of the present registration loop, so that an older one ends itself
  const work = new Map(); // attempt -> A, in the order they came. Exactly what `holding` lists
  const finished = new Set(); // the last attempts that are over, so that a repeated start never runs twice
  const requests = new Set(), timers = {}, stats = {done: 0, failed: 0, inTokens: 0, inMs: 0, outTokens: 0, outMs: 0};
  const stopped = () => phase === 'stopped';
  const later = (name, ms, fn) => { clearTimeout(timers[name]); if (!stopped()) timers[name] = setTimeout(fn, Math.max(0, ms)); };
  const running = () => { let k = 0; for (const a of work.values()) if (!a.settled) k++; return k; };
  const stuck = () => [...work.values()].some(a => a.stuck);
  const isReady = () => healthy && !stuck();
  const room = () => Math.min(places, adapter.maxParallel ?? places);

  /* ---------- talking ---------- */

  function call(path, body) {
    return new Promise((resolve, reject) => {
      if (clock() < isolatedUntil) return reject(err('isolated'));
      const text = JSON.stringify(body);
      const req = http.request({agent, host: origin.hostname, port: origin.port, path: '/fleet/v1/' + path, method: 'POST',
        headers: {authorization: 'Bearer ' + token, 'x-fleet-protocol': String(VERSION), 'content-type': 'application/json', 'content-length': Buffer.byteLength(text)}});
      const limit = setTimeout(() => req.destroy(err('request_timeout')), requestMs()), over = () => { clearTimeout(limit); requests.delete(req); };
      const broken = e => { over(); reject(e); };
      requests.add(req);
      req.on('error', broken);
      req.on('response', res => {
        let size = 0; const parts = [];
        res.on('data', d => { size += d.length; if (size > MAX_ANSWER) req.destroy(err('answer_too_large')); else parts.push(d); });
        res.on('error', broken); res.on('close', () => { if (!res.complete) broken(err('answer_cut')); });
        res.on('end', () => {
          over();
          let json = null; try { json = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { /* treated as no answer */ }
          if (res.statusCode === 200 && json) return resolve(json);
          reject(err(json?.error?.code ?? 'bad_answer', json?.error?.message, {status: res.statusCode}));
        });
      });
      req.end(text);
    });
  }
  const isDefect = e => [400, 401, 403, 404, 413, 426].includes(e.status);
  function fatal(e) {
    if (stopped()) return;
    log(`cannot go on: ${e.code} ${e.message}`);
    shut(); onFatal(e);
  }
  // `of` is the session the failed call had named. An answer about an older session says nothing about the present one.
  function refused(e, of) {
    if (stopped() || of !== session) return true;
    if (e.status === 410) { log('the coordinator has ended this session'); startOver(); return true; }
    if (isDefect(e)) { fatal(e); return true; }
    return false;
  }

  /* ---------- time ---------- */

  // Called before anything else whenever this process wakes up for any reason: it may have been frozen for a long time, and then the
  // first thing in its inbox is no permission to go on. Returns false if the work had to be given up.
  function onTime() {
    if (session === null || clock() - lastGood <= selfStopMs) return true;
    log('no answer from the coordinator for too long: all work is stopped and its results are dropped');
    startOver();
    return false;
  }
  function watch() { later('watch', lastGood + selfStopMs - clock() + 1, () => { if (session !== null && onTime()) watch(); }); }
  function startOver() {
    for (const a of [...work.values()]) discard(a);
    phase = 'recovering';
    register();
  }

  /* ---------- attempts ---------- */

  function forget(a) {
    work.delete(a.id); finished.add(a.id);
    if (finished.size > 1000) finished.delete(finished.values().next().value);
  }
  function abort(a) {
    if (a.settled || a.ac.signal.aborted) return;
    a.timer = setTimeout(() => { a.stuck = true; log(`${a.id} does not stop`); beat(); }, T.stuckMs);
    a.ac.abort();
  }
  // Nobody wants the result any more. The attempt stays in `holding` until the adapter has really let go.
  function discard(a) {
    a.obsolete = true; a.events = []; a.bytes = 0;
    if (a.settled) forget(a); else abort(a);
  }
  function put(a, type, data = {}) {
    if (a.obsolete || a.final) return;
    const last = a.events.at(-1);
    if (type === 'progress' && last?.type === 'progress' && last.seq > a.sent) { Object.assign(last, data); return; } // only the newest matters
    const event = {attempt: a.id, seq: a.seq + 1, type, ...data}, size = Buffer.byteLength(JSON.stringify(event)) + 1;
    const ends = ['rejected', 'done', 'failed', 'cancelled'].includes(type);
    if (!ends && a.bytes + size > LIMITS.backlogBytes) { a.verdict ??= {code: 'output_backlog', retryable: false}; return abort(a); }
    a.seq++; a.bytes += size; a.sizes.set(event.seq, size); a.events.push(event);
    if (ends) a.final = true;
    flush();
  }
  const create = (id, settled) => {
    const a = {id, seq: 0, sent: 0, bytes: 0, events: [], sizes: new Map(), ac: new AbortController(), settled, final: false, cancelled: false, obsolete: false, stuck: false, verdict: null, timer: null, tokens: undefined};
    work.set(id, a);
    return a;
  };
  function begin(id, job) {
    if (work.has(id) || finished.has(id)) return; // a repeated command: what there is to say about it is in the outbox already
    const why = draining ? 'draining' : !isReady() ? 'not_ready' : running() >= room() ? 'full' : job.model && !models.includes(job.model) ? 'model' : null;
    const a = create(id, why !== null);
    if (why) return put(a, 'rejected', {reason: why});
    put(a, 'accepted');
    const live = () => !a.final && !a.obsolete && !a.verdict && onTime(); // also after a pause: what was computed while frozen is not sent
    const ctx = {signal: a.ac.signal, upstream() {},
      headers() { if (live()) put(a, 'headers'); },
      progress(p) { if (live() && Number.isFinite(p?.processed) && Number.isFinite(p.total)) put(a, 'progress', {processed: p.processed, total: p.total}); },
      tokens(k) { if (Number.isInteger(k) && k >= 0) a.tokens = k; },
      text(s) {
        if (typeof s !== 'string' || !s || !live()) return;
        for (let from = 0; from < s.length;) {
          let to = Math.min(s.length, from + MAX_TEXT);
          if (to < s.length && /[\uD800-\uDBFF]/.test(s[to - 1])) to--; // do not cut a character in two
          put(a, 'text', {text: s.slice(from, to), ...(to === s.length && a.tokens !== undefined ? {tokens: a.tokens} : {})});
          from = to;
        }
        a.tokens = undefined;
      },
      usage(u) {
        if (!u || !live()) return;
        const clean = {};
        for (const k of USAGE) if (Number.isFinite(u[k]) && u[k] >= 0) clean[k] = u[k];
        if (u.finishReason === 'stop' || u.finishReason === 'length') clean.finishReason = u.finishReason;
        if (clean.promptEvalMs > 0 && clean.promptTokens > 0) { stats.inTokens += clean.promptTokens; stats.inMs += clean.promptEvalMs; }
        if (clean.evalMs > 0 && clean.outputTokens > 0) { stats.outTokens += clean.outputTokens; stats.outMs += clean.evalMs; }
        put(a, 'usage', clean);
      }};
    let p;
    try { p = Promise.resolve(adapter.run({...job}, ctx)); } catch (e) { p = Promise.reject(e); }
    p.then(() => settle(a, null), e => settle(a, e ?? err('worker_error')));
  }
  function settle(a, e) {
    clearTimeout(a.timer); a.settled = true; a.stuck = false;
    onTime();
    if (a.obsolete) { if (work.has(a.id)) forget(a); return beat(); } // the place is free again: say so at once
    if (a.verdict) e = a.verdict;
    else if (e && a.cancelled) return put(a, 'cancelled');
    if (!e) { stats.done++; return put(a, 'done'); }
    stats.failed++;
    put(a, 'failed', {code: SAFE_CODE.test(e.code) ? e.code : 'worker_error', retryable: e.retryable === true});
  }

  /* ---------- outbox ---------- */

  function flush() {
    if (flushing) return;
    flushing = true;
    setImmediate(() => { flushing = false; send(); }); // pieces made in the same moment travel together
  }
  function batch() {
    const waiting = [...work.values()].filter(a => a.events.length), events = []; let bytes = 0;
    const share = Math.max(1, Math.floor(LIMITS.events / Math.max(1, waiting.length))); // one talkative answer must not hold up the others
    for (const a of waiting) for (const e of a.events.slice(0, share)) {
      const size = a.sizes.get(e.seq);
      if (events.length >= LIMITS.events || (events.length && bytes + size > LIMITS.batchBytes)) return events;
      bytes += size; events.push(e); a.sent = Math.max(a.sent, e.seq);
    }
    return events;
  }
  function acknowledged(ack) {
    for (const [id, seq] of Object.entries(ack ?? {})) {
      const a = work.get(id);
      if (!a) continue;
      while (a.events.length && a.events[0].seq <= seq) { const e = a.events.shift(); a.bytes -= a.sizes.get(e.seq); a.sizes.delete(e.seq); }
      if (a.final && a.settled && !a.events.length) forget(a);
    }
  }
  async function send() {
    if (pushing || session === null || stopped() || !onTime()) return;
    if (clock() < pushAfter) return later('push', pushAfter - clock() + 1, send); // new text is no reason to shorten the rest after a failure
    const events = batch(), of = session;
    if (!events.length) return;
    pushing = true;
    let wait = 0;
    try {
      const answer = await call('events', {session: of, events});
      if (stopped() || !onTime() || of !== session) return;
      pushFailures = 0;
      acknowledged(answer.ack);
      for (const id of answer.stale ?? []) { const a = work.get(id); if (a) discard(a); }
    } catch (e) {
      if (refused(e, of)) return;
      wait = Math.min(T.maxRetryMs, T.retryMs * 2 ** Math.min(pushFailures++, 4)) * (0.5 + random() / 2); pushAfter = clock() + wait;
    } finally {
      pushing = false;
      if (!stopped() && session !== null && [...work.values()].some(a => a.events.length)) later('push', wait, send);
    }
  }

  /* ---------- heartbeat ---------- */

  const rate = (tokens, ms) => ms > 0 ? Math.round(tokens / ms * 1e5) / 100 : null;
  async function beat() {
    if (beating || session === null || stopped() || !onTime()) return;
    beating = true;
    const of = session, sentAt = clock();
    let next = beatEvery;
    try {
      const answer = await call('heartbeat', {session: of, n: ++n, ready: isReady(), places: room(), holding: [...work.keys()], draining, seen,
        stats: {active: running(), done: stats.done, failed: stats.failed, inputRate: rate(stats.inTokens, stats.inMs), outputRate: rate(stats.outTokens, stats.outMs), rssMB: Math.round(process.memoryUsage().rss / 1048576)}});
      if (stopped() || of !== session || !onTime()) return;
      lastGood = Math.max(lastGood, sentAt); watch();
      if (phase === 'recovering') phase = 'ready';
      acknowledged(answer.ack);
      for (const id of answer.stop ?? []) { const a = work.get(id); if (a) discard(a); }
    } catch (e) {
      if (refused(e, of)) return;
      phase = 'recovering'; next = Math.min(beatEvery, T.retryMs);
    } finally {
      beating = false;
      if (session !== null) later('beat', next, beat);
    }
    probe();
  }
  let probing = false;
  async function probe() {
    if (!adapter.health || probing) return;
    probing = true;
    const before = healthy;
    try { healthy = (await adapter.health()).ok === true; } catch { healthy = false; }
    probing = false;
    if (before !== healthy) { log(healthy ? 'the model server answers again' : 'the model server cannot be used'); beat(); }
  }

  /* ---------- commands ---------- */

  function obey(line) {
    lastLine = clock();
    if (!line.trim()) return;
    let m;
    try { m = check.command(JSON.parse(line)); } catch { throw err('bad_command', 'a command could not be read', {status: 400}); } // the parser's own message can quote a prompt
    if (m.type === 'ping' || m.c <= seen) return;
    seen = m.c;
    if (m.type === 'start') begin(m.attempt, m.job);
    else if (m.type === 'drain' || m.type === 'resume') { draining = m.type === 'drain'; beat(); }
    else if (m.type === 'cancel') {
      const a = work.get(m.attempt);
      if (!a) put(create(m.attempt, true), 'cancelled'); // never heard of it: then it is certainly not running here
      else if (!a.settled) { a.cancelled = true; abort(a); }
    }
  }
  function closeStream() { const s = stream; stream = null; clearTimeout(timers.stream); clearTimeout(timers.silent); s?.destroy(); }
  function openStream() {
    closeStream();
    if (stopped() || session === null) return;
    const of = session, again = () => { if (stream === req) { stream = null; later('stream', T.retryMs * (0.5 + random() / 2), openStream); } };
    if (clock() < isolatedUntil) { later('stream', T.retryMs, openStream); return; }
    const req = stream = http.request({agent: false, host: origin.hostname, port: origin.port, path: `/fleet/v1/commands?session=${of}&seen=${seen}`,
      headers: {authorization: 'Bearer ' + token, 'x-fleet-protocol': String(VERSION)}});
    const lines = createLineParser(line => { if (stream === req && onTime()) obey(line); }); // what is left in an old stream is ignored
    lastLine = clock();
    req.on('error', again); req.on('close', again);
    req.on('response', res => {
      res.on('error', again);
      if (res.statusCode !== 200) { res.resume(); if (stream === req && !refused(err('stream_refused', `commands: ${res.statusCode}`, {status: res.statusCode}), of)) req.destroy(); return; }
      res.on('data', d => { try { lines.push(d); } catch (e) { if (stream === req) fatal(e); } });
      res.on('end', again);
    });
    req.end();
    const listen = () => later('silent', lastLine + silentMs() - clock() + 1, () => {
      if (stream !== req || !onTime()) return;
      if (clock() - lastLine > silentMs()) openStream(); else listen();
    });
    listen();
  }

  /* ---------- registration ---------- */

  async function register() {
    const mine = ++registration;
    closeStream(); // nothing that is still in the old stream counts
    session = null; clearTimeout(timers.beat); clearTimeout(timers.watch); clearTimeout(timers.push);
    let wait = T.retryMs, told = null;
    while (!stopped() && mine === registration) {
      const sentAt = clock();
      try {
        const a = await call('register', {workerId, incarnation, ...(replaces && !everRegistered ? {replaces} : {}), places: room(), models, kind, backend, ...(rates ? {rates: {...rates}} : {}), ready: isReady(), holding: [...work.keys()], stopped: [...work.values()].filter(x => x.obsolete).map(x => x.id)});
        if (stopped() || mine !== registration) return;
        if (clock() - sentAt > a.selfStopMs) continue; // frozen between question and answer: that session is over already
        ({session, epoch, selfStopMs} = a); beatEvery = a.heartbeatMs;
        lastGood = sentAt; seen = 0; everRegistered = true; phase = 'ready'; pushFailures = 0; pushAfter = -Infinity;
        log(`registered, epoch ${epoch}`);
        for (const id of a.stop ?? []) { const x = work.get(id); if (x) discard(x); }
        watch(); openStream(); later('beat', beatEvery / 4, beat); flush();
        return;
      } catch (e) {
        if (stopped() || mine !== registration) return;
        if (isDefect(e) || (e.status === 409 && e.code !== 'id_in_use')) return fatal(e);
        if (told !== e.code) log(`not registered yet: ${told = e.code}`);
        const ms = e.status === 409 ? T.idInUseMs : (wait = Math.min(wait * 2, T.maxRetryMs)) * (0.5 + random() / 2);
        await new Promise(r => { timers.register = setTimeout(r, ms); });
      }
    }
  }
  function shut() {
    for (const a of [...work.values()]) { discard(a); clearTimeout(a.timer); }
    phase = 'stopped'; session = null; closeStream();
    for (const t of Object.values(timers)) clearTimeout(t);
    for (const r of requests) r.destroy();
    agent.destroy();
  }

  return {
    async start() { await probe(); if (phase !== 'starting') return; phase = 'registering'; register(); },
    drain() { draining = true; beat(); },
    // Finish what is running, say goodbye, be silent. After graceMs, or when nobody is there to hear a result, do not wait any more.
    async stop({graceMs = 30000} = {}) {
      if (stopped()) return;
      draining = true; beat();
      for (const end = clock() + graceMs; work.size && session !== null && !stopped() && clock() < end;) await new Promise(r => setTimeout(r, 10));
      if (stopped()) return;
      const of = session;
      for (const a of [...work.values()]) discard(a);
      if (of !== null) await call('leave', {session: of}).catch(() => { /* the lease will end */ });
      shut();
    },
    // For the laboratory: no message gets in or out for a while, the work goes on. Exactly what a broken cable does.
    isolate(ms) {
      isolatedUntil = clock() + ms;
      const s = stream; stream = null; s?.destroy();
      for (const r of [...requests]) r.destroy(err('isolated'));
      later('stream', T.retryMs, openStream);
    },
    state: () => ({phase, workerId, incarnation, session, epoch, draining, ready: isReady(), active: running(), places: room(), holding: [...work.keys()], seen, isolated: clock() < isolatedUntil, done: stats.done, failed: stats.failed}),
  };
}
module.exports = {createAgent};
