// INVENTED DATA. Serves the browser application with a made up fleet, so that the pages Worker fleet and Failure lab can be looked at
// without a coordinator, a worker process or a model:   node testing/fleet-fixture.mjs [port] [fleet | script | empty | hand | single]
//   script  the same, and after a few seconds a fixed sequence runs: a burst, a worker lost before text, one lost after text, a restart
//   fleet   three invented workers that do what the buttons of the Failure lab ask for (default)
//   empty   a coordinator without workers        hand  workers without a launcher: the controls are off        single  one process, no fleet
// Nothing here uses fleet/*.js. It speaks the public API of docs/FLEET.md section 12 from memory, so it proves nothing about the real one.
// Every page that it serves says at the top that its numbers are invented.
import http from 'node:http';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), LABEL = 'Invented data. This is the fixture testing/fleet-fixture.mjs, not a running system.';
const MOUNTS = [['/app/', 'web/app'], ['/lib/scheduler/', 'scheduler'], ['/lib/sim/', 'sim'], ['/lib/advisor/', 'advisor'], ['/lib/ml/', 'ml']];
const TYPES = {'.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json'};
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'";
const TIMES = {heartbeatMs: 1000, suspectMs: 2500, selfStopMs: 5000, leaseMs: 6000}, BURST = [4000, 9000, 300, 120, 800, 60, 500, 200, 90, 400], RATE = 1500, WRITE_MS = 1600;
const STRATEGIES = ['round_robin', 'weighted_round_robin', 'least_outstanding', 'least_work', 'power_of_two'], hex = () => Math.random().toString(16).slice(2, 10).padEnd(8, '0');

// The invented coordinator. `mode` as above. Everything is moved by step(), which the server calls every 50 ms.
export function createFixture({mode = 'fleet', now = () => performance.now()} = {}) {
  let origin = now(), epoch = 3, seq = 0, nextJob = 0, nextWorker = 0, routing = 'least_work', recovery = null, away = false;
  const clients = new Set(), jobs = new Map(), stored = new Map(), workers = new Map(), later = [], totals = {submitted: 0, done: 0, failed: 0, cancelled: 0};
  const clock = () => now() - origin, at = (ms, fn) => later.push({at: now() + ms, fn}), over = j => ['done', 'failed', 'cancelled'].includes(j.state);
  const emit = (type, data = {}) => { const ev = {seq: ++seq, type, t: clock(), ...data}; if (data.id && jobs.has(data.id)) ev.job = view(jobs.get(data.id)); for (const c of clients) c(type, ev); };
  const view = ({secret, readUntil, writeUntil, pauseUntil, avoid, ...j}) => ({...j, lifecycle: [...j.lifecycle], waitingFor: waitingFor(jobs.get(j.id))});
  const live = w => !['unreachable', 'left'].includes(w.state), mine = w => [...jobs.values()].filter(j => j.assignment?.worker === w.workerId && ['running', 'streaming'].includes(j.state));
  const roomIn = w => w.state === 'ready' ? Math.min(w.places - mine(w).length, backend(w.backend).places - used(w.backend)) : 0, backend = id => ({id, places: id === 'shared-timer' ? 2 : 1});
  const used = id => [...workers.values()].filter(w => w.backend === id).reduce((n, w) => n + mine(w).length, 0);
  function waitingFor(j) { if (!j || j.state !== 'queued') return null; if (j.pauseUntil > clock()) return 'retry'; const ready = [...workers.values()].filter(w => w.state === 'ready'); return !ready.length ? 'no_worker' : ready.some(w => roomIn(w) > 0) ? null : ready.some(w => mine(w).length < w.places) ? 'backend_full' : 'workers_for_model_busy'; }
  function set(w, to, reason = null) { if (w.state === to) return; const from = w.state; w.state = to; w.reason = reason; emit('fleet_worker', {worker: w.workerId, from, to, reason}); }
  function addWorker({workerId = 'w' + ++nextWorker, places = 1, speed = 1, own = `synthetic-${workerId}`} = {}) {
    const w = {workerId, incarnation: hex(), state: null, reason: null, kind: 'synthetic', places, backend: own, speed, slow: 1, done: 0, failed: 0, lost: 0, heard: clock(), since: clock(), silentUntil: 0, drained: false};
    workers.set(workerId, w); at(300, () => set(w, 'ready')); return w;
  }
  const mark = (j, state) => { j.state = state; j.lifecycle.push({state, t: clock()}); };
  function submit(b) {
    const size = b.prompt ? Math.ceil(b.prompt.length / 4) : b.inputTokens, j = {id: 'job-' + String(++nextJob).padStart(6, '0'), state: 'queued', mock: true, inputTokens: size, sizeSource: b.prompt ? 'estimate_chars_div_4' : 'declared', tenant: 'default', priority: 1, model: null, bypassed: 0,
      arrivedAt: clock(), dispatchedAt: null, waitMs: null, firstTextMs: null, totalMs: null, outputTokens: null, attempts: 0, error: null, assignment: null, phase: null, timing: {}, lifecycle: [{state: 'queued', t: clock()}], secret: Boolean(b.prompt), avoid: null, pauseUntil: 0};
    jobs.set(j.id, j); totals.submitted++; emit('arrival', {id: j.id, inputTokens: size}); return j;
  }
  function end(j, state, error = null) { j.error = error; j.totalMs = clock() - j.arrivedAt; mark(j, state); totals[state]++; emit({done: 'completion', failed: 'job_error', cancelled: 'cancellation'}[state], {id: j.id, totalMs: j.totalMs, error}); }
  function lose(w, why = 'lease_expired') {
    for (const j of mine(w)) {
      const shown = j.firstTextMs !== null, a = j.assignment; w.lost++;
      emit('attempt_lost', {id: j.id, attempt: a.attempt, worker: w.workerId, why, next: shown ? 'failed' : 'requeued', because: shown ? 'interrupted_after_output' : 'no_output_yet'});
      if (shown) { end(j, 'failed', 'interrupted_after_output'); continue; }
      j.avoid = w.workerId; j.assignment = null; j.dispatchedAt = null; j.pauseUntil = clock() + 400; mark(j, 'queued'); emit('retry', {id: j.id, attempt: j.attempts, delayMs: 400, error: why});
    }
  }
  function step() {
    for (const x of later.filter(x => x.at <= now())) { later.splice(later.indexOf(x), 1); x.fn(); }
    if (away) return; const t = clock();
    for (const w of workers.values()) {
      if (w.state === null || w.state === 'left') continue;
      const silent = w.silentUntil > t; if (!silent && w.state !== 'unreachable') w.heard = t;
      if (silent && w.state !== 'unreachable') { const quiet = t - w.heard; if (quiet >= TIMES.leaseMs) { set(w, 'unreachable', 'lease_expired'); lose(w); } else if (quiet >= TIMES.suspectMs) set(w, 'suspect', 'no_contact'); }
      else if (!silent && w.state !== 'unreachable') set(w, w.drained ? 'draining' : 'ready');
      else if (!silent) { w.heard = t; set(w, 'ready'); }
    }
    for (const j of jobs.values()) {
      if (!['running', 'streaming'].includes(j.state)) continue; const w = workers.get(j.assignment.worker); if (w.silentUntil > t) { j.readUntil += 50; j.writeUntil += 50; continue; }
      if (j.state === 'running' && t >= j.readUntil) { j.firstTextMs = t - j.arrivedAt; j.writeUntil = t + WRITE_MS * w.slow / w.speed; mark(j, 'streaming'); emit('first_text', {id: j.id, firstTextMs: j.firstTextMs}); }
      else if (j.state === 'streaming' && t >= j.writeUntil) { j.outputTokens = 12; w.done++; end(j, 'done'); }
    }
    for (const j of jobs.values()) {
      if (j.state !== 'queued' || j.pauseUntil > t) continue; const free = [...workers.values()].filter(w => roomIn(w) > 0), rest = free.filter(w => w.workerId !== j.avoid), list = rest.length ? rest : free; if (!list.length) continue;
      const cost = w => Math.round(1000 * j.inputTokens * w.slow / (RATE * w.speed) + WRITE_MS * w.slow / w.speed), w = list.reduce((a, b) => cost(b) < cost(a) ? b : a), busy = workers.size - free.length;
      Object.assign(j, {dispatchedAt: t, waitMs: t - j.arrivedAt, readUntil: t + 1000 * j.inputTokens * w.slow / (RATE * w.speed), attempts: j.attempts + 1}); mark(j, 'running');
      j.assignment = {worker: w.workerId, incarnation: w.incarnation, attempt: `${j.id}.${epoch}.${j.attempts}`, why: {strategy: routing, considered: list.length, excluded: {...(busy ? {busy} : {}), ...(rest.length && rest.length < free.length ? {avoided: 1} : {})}, values: Object.fromEntries(list.map(x => [x.workerId, cost(x)]))}};
      emit('dispatch', {id: j.id, worker: w.workerId, attempt: j.attempts}); emit('assigned', {id: j.id, attempt: j.assignment.attempt, worker: w.workerId, why: j.assignment.why});
    }
  }
  function restart() { // what comes back, what must be sent again, what had shown text
    away = true; for (const c of clients) c(null); clients.clear();
    at(900, () => {
      const old = clock(); origin = now() + 0; epoch++; seq = 0; away = false; recovery = {restored: 0, resubmit: 0, interrupted: 0, exhausted: 0, at: Date.now()};
      for (const j of [...jobs.values()]) {
        if (over(j)) { stored.set(j.id, j); jobs.delete(j.id); continue; }
        const error = j.firstTextMs !== null ? 'interrupted_after_output' : j.secret ? 'resubmit_required' : null; j.arrivedAt -= old; j.assignment = null; j.dispatchedAt = null;
        if (error) { recovery[j.secret ? 'resubmit' : 'interrupted']++; Object.assign(j, {state: 'failed', error, totalMs: -j.arrivedAt}); stored.set(j.id, j); jobs.delete(j.id); continue; }
        recovery.restored++; j.lifecycle = [{state: 'queued', t: j.arrivedAt}]; j.state = 'queued'; j.pauseUntil = 1500;
      }
      for (const w of workers.values()) { w.heard = 0; w.silentUntil = Math.max(0, w.silentUntil - old); if (live(w)) { w.state = null; at(400, () => set(w, 'ready')); } }
    });
  }
  const need = id => workers.get(id) ?? (() => { throw Object.assign(new Error('this launcher has started no worker with that name'), {status: 404, code: 'unknown_worker'}); })();
  const lab = {
    add: () => ({workerId: addWorker().workerId}), kill: b => { const w = need(b.workerId); if (w.silentUntil === Infinity) throw Object.assign(new Error(`${b.workerId} is not running`), {status: 409, code: 'not_possible'}); w.silentUntil = Infinity; return b; }, slow: b => { need(b.workerId).slow = b.factor ?? 4; return b; },
    isolate: b => { need(b.workerId).silentUntil = clock() + (b.ms ?? 8000); return b; }, freeze: b => { need(b.workerId).silentUntil = clock() + (b.ms ?? 10000); return b; },
    drain: b => { need(b.workerId).drained = true; return b; }, resume: b => { need(b.workerId).drained = false; return b; },
    restart: b => { const w = need(b.workerId); lose(w, 'worker_replaced'); Object.assign(w, {incarnation: hex(), silentUntil: 0, slow: 1, drained: false, heard: clock()}); return b; }, 'restart-coordinator': () => { at(150, restart); return {}; },
  };
  if (!['single', 'empty'].includes(mode)) { addWorker({places: 1}); addWorker({places: 2, own: 'shared-timer'}); addWorker({places: 2, speed: .6, own: 'shared-timer'}); }
  const burst = () => { const was = [...jobs.values()].filter(j => !over(j)); jobs.clear(); for (const k of Object.keys(totals)) totals[k] = 0; emit('reset', {cancelled: was.length}); return BURST.map(n => submit({inputTokens: n}).id); };
  if (mode === 'script') { // the fixed sequence, in milliseconds after the start
    const holder = text => [...workers.values()].find(w => mine(w).some(j => (j.firstTextMs !== null) === text));
    at(3000, burst); at(4200, () => { const w = holder(false); if (w) w.silentUntil = Infinity; }); at(14000, () => { for (const w of workers.values()) if (w.silentUntil === Infinity) lab.restart(w); });
    at(18000, () => { burst(); for (const w of workers.values()) w.slow = 3; }); const hit = () => { const w = holder(true); if (w) w.silentUntil = clock() + 9000; else at(50, hit); }; at(18500, hit);
    at(34000, () => { for (const w of workers.values()) w.slow = 1; burst(); submit({prompt: 'an invented private text '.repeat(400)}); }); at(36000, restart);
  }
  const config = () => ({policy: 'fifo', policyLabel: 'Arrival order', params: {}, maxQueue: 64, workers: 1, timeoutMs: 30000, dropLate: false});
  return {step, emit, burst, lab, get away() { return away; }, mode,
    join(send) { clients.add(send); return () => clients.delete(send); },
    state() { const all = [...jobs.values()].map(view); return {mode: 'mock', mock: true, modelId: 'invented', now: clock(), lastSeq: seq, nextId: null, config: config(), jobs: all, queued: all.filter(j => j.state === 'queued'), running: all.filter(j => ['running', 'streaming'].includes(j.state)), workers: [], totals: {...totals}, summary: {goalMs: 1000, done: totals.done, failed: totals.failed}}; },
    fleet() {
      if (mode === 'single') return {mode: 'single'};
      const t = clock(), ids = [...new Set([...workers.values()].map(w => w.backend))];
      return {mode: 'fleet', kind: 'synthetic', routing, strategies: STRATEGIES, epoch, times: TIMES, launcher: mode !== 'hand', recovery, counters: {},
        workers: [...workers.values()].filter(w => w.state).map(w => ({workerId: w.workerId, incarnation: w.incarnation, state: w.state === 'ready' && mine(w).length >= w.places ? 'busy' : w.state, reason: w.reason, kind: w.kind, places: w.places, active: mine(w).length, models: ['invented-model'], backend: backend(w.backend),
          speed: {inputRate: RATE * w.speed / w.slow, outputRate: 8 * w.speed / w.slow}, done: w.done, failed: w.failed, lost: w.lost, lastContactMs: t - w.heard, since: w.since, startedJobs: mine(w).map(j => ({id: j.id, attempt: j.assignment.attempt, sinceMs: t - j.dispatchedAt}))})),
        backends: ids.map(id => ({...backend(id), active: used(id), held: 0}))};
    },
    job: id => jobs.has(id) ? view(jobs.get(id)) : stored.has(id) ? view(stored.get(id)) : null, submit: b => view(submit(b)), cancel(id) { const j = jobs.get(id); if (j && !over(j)) end(j, 'cancelled'); return j && view(j); },
    route(s) { if (STRATEGIES.includes(s)) routing = s; return routing; },
  };
}

export function serveFixture(port = 8791, mode = 'fleet') {
  const fix = createFixture({mode}), beat = setInterval(fix.step, 50);
  const json = (res, status, body) => { res.writeHead(status, {'content-type': 'application/json', 'cache-control': 'no-store'}); res.end(JSON.stringify(body)); }, no = (res, status, error, message) => json(res, status, {error, message});
  const read = async req => { let s = ''; for await (const c of req) { s += c; if (s.length > 1e6) throw new Error('too large'); } return s ? JSON.parse(s) : {}; };
  const sse = (req, res) => { res.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-store'}); return (type, data) => type === null ? res.destroy() : res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`); };
  const server = http.createServer(async (req, res) => {
    try {
      const p = decodeURIComponent(new URL(req.url, 'http://x').pathname), post = req.method === 'POST', b = post ? await read(req) : {};
      if (p.startsWith('/v1/')) {
        if (fix.away) return res.destroy(); // the invented coordinator is down for a moment
        if (p === '/v1/state') return json(res, 200, fix.state());
        if (p === '/v1/fleet') return json(res, 200, fix.fleet());
        if (p === '/v1/events') { const send = sse(req, res); send('snapshot', fix.state()); res.on('close', fix.join(send)); return; }
        if (p === '/v1/policies') return json(res, 200, {policies: [{id: 'fifo', label: 'Arrival order', summary: 'Whoever came first goes first.', goodWhen: 'always the same', badWhen: 'sizes differ', params: {}, live: true}]});
        if (p === '/v1/explain') return json(res, 200, {order: []});
        if (p === '/v1/models') return json(res, 200, {mode: 'mock', selected: 'invented', available: []});
        if (p === '/v1/demo/burst' && post) return json(res, 202, {ids: fix.burst()});
        if (p === '/v1/jobs' && post) return b.prompt || b.inputTokens ? json(res, 202, fix.submit(b)) : no(res, 400, 'invalid_size', 'send exactly one of prompt or inputTokens');
        if (p === '/v1/fleet/routing' && post) return json(res, 200, {routing: fix.route(b.strategy)});
        if (p === '/v1/fleet/lab' && post) { if (fix.mode === 'single' || (fix.mode === 'hand' && !['drain', 'resume'].includes(b.action))) return no(res, 409, 'no_launcher', 'no launcher is present'); if (!Object.hasOwn(fix.lab, b.action)) return no(res, 400, 'invalid_request', 'unknown action'); return json(res, 200, fix.lab[b.action](b)); }
        const m = /^\/v1\/jobs\/([^/]+)(\/stream)?$/.exec(p), j = m && fix.job(m[1]); if (!j) return no(res, 404, 'not_found', 'not in this fixture');
        if (m[2]) { const send = sse(req, res); send('text', {i: 0, text: '[invented text] '}); send('end', {state: j.state, error: j.error}); return res.end(); }
        return json(res, 200, req.method === 'DELETE' ? fix.cancel(m[1]) : j);
      }
      if (p === '/' || p === '/app') { res.writeHead(302, {location: '/app/'}); return res.end(); }
      const q = p.endsWith('/') ? p + 'index.html' : p, mount = MOUNTS.find(([prefix]) => q.startsWith(prefix)), base = mount && path.join(root, mount[1]), file = mount && path.normalize(path.join(base, q.slice(mount[0].length))), type = file && TYPES[path.extname(file)];
      if (!type || !file.startsWith(base + path.sep)) return no(res, 404, 'not_found', 'not in this fixture');
      let body = await readFile(file); if (q === '/app/index.html') body = body.toString().replace('<main id="view"', `<p class="note">${LABEL}</p>\n<main id="view"`);
      res.writeHead(200, {'content-type': type, 'cache-control': 'no-store', 'content-security-policy': CSP}); res.end(body);
    } catch (e) { if (!res.headersSent) no(res, e.status ?? 404, e.code ?? 'not_found', e.message); else res.destroy(); }
  });
  server.on('close', () => clearInterval(beat));
  return new Promise(done => server.listen(port, '127.0.0.1', () => done(server)));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[3] ?? 'fleet', server = await serveFixture(Number(process.argv[2] ?? 8791), mode);
  console.log(`${LABEL}\nMode: ${mode}. http://127.0.0.1:${server.address().port}/app/#/fleet`);
}
