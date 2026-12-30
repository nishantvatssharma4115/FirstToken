'use strict';
// Local HTTP gateway (127.0.0.1 only). Prompt text is read for a size estimate and discarded.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const {createQueue, HttpError, validateConfig} = require('./queue');
const {createMockWorker} = require('./mock-worker');
const {runComparison, formatReport} = require('./compare');
const {createHistory, replay} = require('./history');

const MAX_BODY = 256 * 1024, MAX_PROMPT_CHARS = 200000, HOST = '127.0.0.1', SSE_BUFFER = 256 * 1024;
// Repeatable demo: one busy job, one long job, eight small jobs. Sizes are input tokens (declared, mock).
const BURST = [4000, 9000, 300, 120, 800, 60, 500, 200, 90, 400];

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
    workers: num('FIRSTTOKEN_WORKERS', 1), timeoutMs: num('FIRSTTOKEN_TIMEOUT_MS', 30000)};
  if (!Number.isInteger(c.port) || c.port < 0 || c.port > 65535) throw new Error('FIRSTTOKEN_PORT must be 0..65535');
  return c;
}

function createGateway(opts = {}) {
  const {port = 8787, worker = createMockWorker(), now, historyFile = null, ...qopts} = opts;
  const history = createHistory({file: historyFile}); // opt-in: disabled without a file
  const queue = createQueue({worker, now, ...qopts});
  const sockets = new Set();
  let server, comparing = false, lastCompare = null;

  const send = (res, status, body) => {
    const s = JSON.stringify(body);
    res.writeHead(status, {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
      'content-length': Buffer.byteLength(s)});
    res.end(s);
  };

  function readJson(req) {
    return new Promise((resolve, reject) => {
      let size = 0; const parts = [];
      let over = false;
      req.on('data', c => {
        size += c.length;
        if (over) return; // discard the rest so the 413 can be delivered
        if (size > MAX_BODY) { over = true; parts.length = 0; reject(new HttpError(413, 'too_large', 'body too large')); return; }
        parts.push(c);
      });
      req.on('error', reject);
      req.on('end', () => {
        if (!size) return resolve({});
        try {
          const v = JSON.parse(Buffer.concat(parts).toString('utf8'));
          if (!v || typeof v !== 'object' || Array.isArray(v)) throw 0;
          resolve(v);
        } catch { reject(new HttpError(400, 'bad_json', 'body must be a JSON object')); }
      });
    });
  }

  function sizeFrom(body) {
    const has = k => body[k] !== undefined;
    if (has('prompt') === has('inputTokens')) throw new HttpError(400, 'invalid_size', 'send exactly one of prompt or inputTokens');
    if (has('inputTokens')) return {inputTokens: body.inputTokens, sizeSource: 'declared'};
    if (typeof body.prompt !== 'string' || !body.prompt.length || body.prompt.length > MAX_PROMPT_CHARS)
      throw new HttpError(400, 'invalid_prompt', `prompt must be 1..${MAX_PROMPT_CHARS} characters`);
    // Explicit estimate, not a tokenizer: ceil(characters / 4). The text is not stored.
    return {inputTokens: Math.max(1, Math.ceil(body.prompt.length / 4)), sizeSource: 'estimate_chars_div_4'};
  }

  function sse(req, res) {
    res.writeHead(200, {'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store',
      connection: 'keep-alive', 'x-accel-buffering': 'no'});
    const write = (type, data, id) => res.write(`${id ? 'id: ' + id + '\n' : ''}event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    const snap = queue.snapshot();
    write('snapshot', snap, String(snap.lastSeq));
    const off = queue.subscribe(ev => {
      if (res.writableLength > SSE_BUFFER) { off(); res.destroy(); return; } // slow listener: drop it
      write(ev.type, ev, String(ev.seq));
    });
    const hb = setInterval(() => res.write(': keep-alive\n\n'), 15000);
    hb.unref?.();
    const cleanup = () => { off(); clearInterval(hb); };
    req.on('close', cleanup); res.on('close', cleanup); res.on('error', cleanup);
  }

  async function route(req, res) {
    const url = new URL(req.url, 'http://x');
    const path = url.pathname, m = req.method;
    // Reject DNS-rebinding and cross-site writes.
    const host = req.headers.host || '';
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) throw new HttpError(403, 'bad_host', 'forbidden host');
    const origin = req.headers.origin;
    if (origin && origin !== 'http://' + host && m !== 'GET') throw new HttpError(403, 'bad_origin', 'cross-origin write refused');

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
    if (path === '/events' && m === 'GET') return sse(req, res);
    if (path === '/jobs' && m === 'GET') { const s = queue.snapshot(); return send(res, 200, {jobs: s.jobs, summary: s.summary}); }
    if (path === '/jobs' && m === 'POST') return send(res, 202, await queue.submit(sizeFrom(await readJson(req))));
    const jm = /^\/jobs\/(job-\d{6})$/.exec(path);
    if (jm && m === 'GET') {
      const j = queue.get(jm[1]);
      if (!j) throw new HttpError(404, 'not_found', 'unknown job');
      return send(res, 200, j);
    }
    if (jm && m === 'DELETE') return send(res, 200, queue.cancel(jm[1]));
    if (path === '/state' && m === 'GET') return send(res, 200, queue.snapshot());
    if (path === '/config' && m === 'POST') return send(res, 200, queue.configure(await readJson(req)));
    if (path === '/reset' && m === 'POST') { queue.reset(); return send(res, 200, queue.snapshot()); }
    if (path === '/demo/burst' && m === 'POST') {
      const body = await readJson(req);
      const patch = {}; for (const k of ['policy', 'cap']) if (body[k] !== undefined) patch[k] = body[k];
      const next = validateConfig({...queue.config(), ...patch}); // validate before wiping anything
      if (BURST.length > next.maxQueue + next.workers) throw new HttpError(409, 'queue_too_small', 'maxQueue too small for the burst');
      queue.reset(); // fresh run so results never mix
      if (Object.keys(patch).length) queue.configure(patch);
      const ids = BURST.map(inputTokens => queue.submit({inputTokens, sizeSource: 'declared'}).id);
      return send(res, 202, {mock: queue.snapshot().mock, policy: queue.config().policy, ids});
    }
    if (path === '/compare' && m === 'POST') {
      if (comparing) throw new HttpError(409, 'compare_running', 'a comparison is already running');
      const b = await readJson(req);
      comparing = true;
      try {
        const r = await runComparison({worker, now, seed: b.seed, count: b.count, cap: b.cap, policies: b.policies,
          metric: b.metric, runTimeoutMs: b.runTimeoutMs, timeoutMs: b.timeoutMs});
        lastCompare = r;
        history.record(r, worker);
        return send(res, 200, {...r, report: formatReport(r)});
      } finally { comparing = false; }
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
      if (comparing) throw new HttpError(409, 'compare_running', 'a comparison is already running');
      const b = await readJson(req);
      comparing = true;
      try { return send(res, 200, await replay(r, {worker, now, runTimeoutMs: b.runTimeoutMs, timeoutMs: b.timeoutMs})); } finally { comparing = false; }
    }
    throw new HttpError(/^\/(history|health|events|jobs|state|config|reset|demo|compare)/.test(path) ? 405 : 404, 'not_found', 'no such route');
  }

  const handler = (req, res) => {
    route(req, res).catch(e => {
      if (res.headersSent) return res.destroy();
      if (e instanceof HttpError) return send(res, e.status, {error: e.code, message: e.message});
      send(res, 500, {error: 'internal', message: 'internal error'});
    });
  };

  return {
    queue, handler, BURST,
    listen() {
      server = http.createServer(handler);
      server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, HOST, () => resolve(server.address().port));
      });
    },
    async close() {
      queue.close();
      for (const s of sockets) s.destroy();
      if (server?.listening) await new Promise(r => server.close(r));
    },
  };
}

module.exports = {createGateway, configFromEnv, BURST, HOST};
