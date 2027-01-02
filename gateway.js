'use strict';
// Local HTTP gateway: the unversioned routes, and the wiring for the v1 API (runtime/api-v1.js) and the web application.
// Listens on loopback unless FIRSTTOKEN_BIND says otherwise.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const {createQueue, HttpError, liveReason} = require('./queue');
const {createMockWorker} = require('./mock-worker');
const {runComparison, formatReport} = require('./compare');
const {createHistory, replay} = require('./history');
const {send, readJson, sizeFrom, openSse, requestId, hostGuard, parseHosts, checkBind, isLoopback} = require('./runtime/http');
const {createStatic} = require('./runtime/static');
const {createStreams} = require('./runtime/streams');
const {createMetrics} = require('./runtime/metrics');
const {openStore} = require('./runtime/store');
const {loadChampion} = require('./runtime/estimator');
const {loadLengthModel} = require('./runtime/length-model');
const {createIdempotency} = require('./runtime/idempotency');
const {createExperiments} = require('./runtime/experiments');
const {createApi} = require('./runtime/api-v1');
const {BURST, SCENARIOS} = require('./runtime/workloads');

const HOST = '127.0.0.1';
const VERSION = (() => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version || 'dev'; } catch { return 'dev'; } })();

const WEB = path.join(__dirname, 'web');
const STATIC = {
  '/': [path.join(__dirname, 'FirstToken.html'), 'text/html; charset=utf-8'], // offline dashboard, unchanged
  '/live': [path.join(WEB, 'live.html'), 'text/html; charset=utf-8'],
  '/live.css': [path.join(WEB, 'live.css'), 'text/css; charset=utf-8'],
  '/live.js': [path.join(WEB, 'live.js'), 'text/javascript; charset=utf-8'],
};

function configFromEnv(env = process.env) {
  const num = (k, d) => env[k] === undefined || env[k] === '' ? d : (/^\d+$/.test(env[k]) ? Number(env[k]) : NaN);
  const c = {port: num('FIRSTTOKEN_PORT', 8787), policy: env.FIRSTTOKEN_POLICY ?? 'fifo',
    cap: num('FIRSTTOKEN_CAP', 3), historyFile: env.FIRSTTOKEN_HISTORY_FILE || null, maxQueue: num('FIRSTTOKEN_MAX_QUEUE', 64),
    workers: num('FIRSTTOKEN_WORKERS', 1), timeoutMs: num('FIRSTTOKEN_TIMEOUT_MS', 30000), maxRetries: num('FIRSTTOKEN_RETRIES', 2),
    bind: checkBind(env.FIRSTTOKEN_BIND || HOST), allowedHosts: parseHosts(env.FIRSTTOKEN_ALLOWED_HOSTS)};
  if (!Number.isInteger(c.port) || c.port < 0 || c.port > 65535) throw new Error('FIRSTTOKEN_PORT must be 0..65535');
  return c;
}

function createGateway(opts = {}) {
  const {port = 8787, worker = opts.fleet?.worker ?? createMockWorker(), now, historyFile = null, dbFile = null, bind = HOST, allowedHosts = [],
    modelRoot = null, lengthModel = null, fleet = null, onFatal = null, ...qopts} = opts; // modelRoot: the folder with mlops/registry.json and ml/artifacts/. Without it, no model is loaded
  // lengthModel: the id of a model in mlops/length/ that predicts from the prompt. For live requests only, and only when it is named
  // fleet: fleet/coordinator.js, for worker processes of their own (docs/FLEET.md). onFatal(error): the job store has failed, the process must end
  const history = createHistory({file: historyFile}); // opt-in: disabled without a file
  const streams = createStreams(), metrics = createMetrics({version: VERSION}), store = openStore(dbFile);
  const champion = loadChampion(modelRoot), live = lengthModel ? loadLengthModel(modelRoot ?? __dirname, lengthModel, {servedModel: () => worker.mock === false ? worker.modelId ?? null : null}) : champion, idempotency = createIdempotency({store: fleet?.store ?? null});
  const fleetOptions = fleet && {...fleet.queueOptions, fatal(error, open) {
    fleet.halt(error);
    for (const id of open) streams.output('end', id, {state: 'open', error: 'store_unavailable'});
    onFatal?.(error);
  }};
  const queue = createQueue({maxRetries: 2, breakerThreshold: 3, ...qopts, ...fleetOptions, worker, now, output: streams.output, estimator: live.create(),
    observe(ev) { metrics.observe(ev); idempotency.observe(ev, id => queue.inspect(id)); }});
  fleet?.attach(queue); // jobs of an earlier life come back before anybody can send new ones
  const checkHost = hostGuard({bind, allowedHosts}), files = createStatic(__dirname);
  const sockets = new Set();
  let server, lastCompare = null;

  // Start a demo workload from an empty queue. Everything is checked before the previous run is wiped.
  function burst({scenario = 'mixed', ...patch}) {
    if (!Object.hasOwn(SCENARIOS, scenario)) throw new HttpError(400, 'invalid_scenario', 'scenario must be one of ' + Object.keys(SCENARIOS).join(', '));
    const next = queue.checkConfigure(patch), work = SCENARIOS[scenario];
    if (work.length > next.maxQueue + next.workers) throw new HttpError(409, 'queue_too_small', 'maxQueue too small for the burst');
    queue.reset(); // fresh run so results never mix
    if (Object.keys(patch).length) queue.configure(patch);
    // The sizes were made up for the mock worker. A real model has a fixed amount of room, so the whole set is scaled down to fit it.
    const room = worker.roomFor?.(), largest = Math.max(...work.map(j => j.inputTokens)), k = Number.isFinite(room) && largest > room * 0.9 ? room * 0.9 / largest : 1;
    const ids = work.map(j => queue.submit({...j, inputTokens: Math.max(1, Math.round(j.inputTokens * k)), sizeSource: 'declared'}).id), s = queue.snapshot();
    return {mock: s.mock, policy: s.config.policy, scenario, ids};
  }
  const experiments = createExperiments({queue, worker, now, store, champion});
  const api = createApi({queue, worker, streams, metrics, experiments, burst, liveReason, champion: live, traceChampion: champion, idempotency, fleet, local: isLoopback(bind), root: __dirname, modelRoot: modelRoot ?? __dirname, version: VERSION, startedAt: Date.now()});

  // Comparisons get the worker to themselves. They stop when the caller disconnects, so live jobs never wait for nobody.
  async function exclusively(res, run) {
    const ac = new AbortController(), lease = queue.lease('comparison');
    res.on?.('close', () => { if (!res.writableEnded) ac.abort(); });
    try { return await run({worker, now, slots: lease.slots, signal: ac.signal, estimator: champion.create}); } finally { lease.release(); }
  }

  function sse(res) {
    const out = openSse(res), snap = queue.snapshot();
    out.write('snapshot', snap, snap.lastSeq);
    out.onClose(queue.subscribe(ev => out.write(ev.type, ev, ev.seq)));
  }

  async function route(req, res) {
    const cut = req.url.indexOf('?'), path = cut < 0 ? req.url : req.url.slice(0, cut), m = req.method;
    checkHost(req); // DNS rebinding and cross-site writes
    if (api.owns(path)) return api.handle(req, res, path, new URLSearchParams(cut < 0 ? '' : req.url.slice(cut)));
    if (files.owns(path)) return files.serve(req, res, path);

    if (m === 'GET' && STATIC[path]) {
      const [file, type] = STATIC[path];
      let body;
      try { body = fs.readFileSync(file); } catch { throw new HttpError(404, 'not_built', path === '/' ? 'run node build.js to create FirstToken.html' : 'asset missing'); }
      res.writeHead(200, {'content-type': type, 'cache-control': 'no-store', 'content-length': body.length,
        'x-content-type-options': 'nosniff',
        ...(path === '/live' ? {'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'"} : {})});
      return res.end(body);
    }
    if (path === '/health' && m === 'GET') {
      const c = queue.counts;
      return send(res, 200, {ok: true, mock: queue.snapshot().mock, config: queue.config(), queued: c.queued, running: c.running,
        listeners: c.listeners, retainedJobs: c.jobs, retainedEvents: c.events});
    }
    if (path === '/events' && m === 'GET') return sse(res);
    if (path === '/jobs' && m === 'GET') { const s = queue.snapshot(); return send(res, 200, {jobs: s.jobs, summary: s.summary}); }
    if (path === '/jobs' && m === 'POST') { const b = await readJson(req); return send(res, 202, queue.submit({...sizeFrom(b), prompt: b.prompt})); }
    const jm = /^\/jobs\/(job-\d{6,})$/.exec(path); // ids grow a digit after 999,999 jobs
    if (jm && m === 'GET') {
      const j = queue.get(jm[1]);
      if (!j) throw new HttpError(404, 'not_found', 'unknown job');
      return send(res, 200, j);
    }
    if (jm && m === 'DELETE') return send(res, 200, queue.cancel(jm[1]));
    if (path === '/state' && m === 'GET') return send(res, 200, queue.snapshot());
    if (path === '/config' && m === 'POST') return send(res, 200, queue.configure(await readJson(req)));
    if (path === '/reset' && m === 'POST') { worker.clearFaults?.(); queue.reset(); return send(res, 200, queue.snapshot()); }
    if (path === '/demo/burst' && m === 'POST') {
      const body = await readJson(req);
      const patch = {}; for (const k of ['policy', 'cap']) if (body[k] !== undefined) patch[k] = body[k];
      return send(res, 202, burst(patch));
    }
    if (path === '/compare' && m === 'POST') {
      const b = await readJson(req);
      const r = await exclusively(res, ctx => runComparison({...ctx, seed: b.seed, count: b.count, cap: b.cap, policies: b.policies,
        metric: b.metric, runTimeoutMs: b.runTimeoutMs, timeoutMs: b.timeoutMs}));
      lastCompare = r;
      history.record(r, worker);
      return send(res, 200, {...r, report: formatReport(r)});
    }
    if (path === '/compare' && m === 'GET') {
      if (!lastCompare) throw new HttpError(404, 'no_comparison', 'no comparison has been run yet');
      return send(res, 200, lastCompare);
    }
    if (path === '/history' && m === 'GET') return send(res, 200, {...history.status(), records: history.list()});
    if (path === '/history' && m === 'DELETE') { history.clear(); return send(res, 200, history.status()); }
    const hm = /^\/history\/(run-\d{6})(\/replay)?$/.exec(path);
    if (hm && !hm[2] && m === 'GET') {
      const r = history.get(hm[1]);
      if (!r) throw new HttpError(404, 'not_found', 'unknown history record');
      return send(res, 200, r);
    }
    if (hm && hm[2] && m === 'POST') {
      const r = history.get(hm[1]);
      if (!r) throw new HttpError(404, 'not_found', 'unknown history record');
      const b = await readJson(req);
      return send(res, 200, await exclusively(res, ctx => replay(r, {...ctx, runTimeoutMs: b.runTimeoutMs, timeoutMs: b.timeoutMs})));
    }
    throw new HttpError(/^\/(history|health|events|jobs|state|config|reset|demo|compare)/.test(path) ? 405 : 404, 'not_found', 'no such route');
  }

  const handler = (req, res) => {
    res.requestId = requestId(req); res.headOnly = req.method === 'HEAD';
    res.on?.('finish', () => metrics.request(req.method, res.statusCode));
    route(req, res).catch(e => {
      if (res.headersSent) return res.destroy();
      const known = e instanceof HttpError;
      if (known) metrics.rejected(e.code);
      send(res, known ? e.status : 500, {error: known ? e.code : 'internal', message: known ? e.message : 'internal error', requestId: res.requestId}, known ? e.headers : undefined);
    });
  };

  return {
    queue, handler, BURST, store, estimator: live.info,
    fleetPort: null,
    async listen() {
      if (fleet) this.fleetPort = await fleet.listen();
      server = http.createServer(handler);
      server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, bind, () => resolve(server.address().port));
      });
    },
    // Stop admitting, let admitted jobs finish for up to graceMs, then close. Resolves false if some had to be dropped.
    async shutdown(graceMs = 10000) { const clean = await queue.drain(graceMs); await this.close(); return clean; },
    async close() {
      queue.close(); store.close();
      await fleet?.close(); // after the queue: what is still running stays open in the store
      for (const s of sockets) s.destroy();
      if (server?.listening) await new Promise(r => server.close(r));
    },
  };
}

module.exports = {createGateway, configFromEnv, BURST, HOST};
