// SYNTHETIC Ollama server for tests. It runs no model: every token, delay and count below is made up.
// It speaks the parts of the HTTP interface FirstToken uses (GET /api/tags, streaming POST /api/generate) on a random
// loopback port, so the worker is exercised over real sockets. It follows Ollama's published format as we understand it;
// nothing here has been compared with a real Ollama process.
//
//   const ollama = await startFakeOllama({parallel: 1, tokenMs: 5});
//   ollama.url, ollama.requests, ollama.set({...}), await ollama.close()
import http from 'node:http';

const DEFAULTS = {
  models: ['fake:latest'],   // names, or raw /api/tags entries
  parallel: 4,               // requests generating at once. The rest wait in this server's own queue, first come first served
  maxQueue: 512,             // waiting requests beyond this get 503
  loadMs: 0,                 // first use of a model pays this once
  msPerPromptToken: 0,       // prefill speed; a prompt token is 4 characters here
  tokenMs: 0,                // delay before each token after the first
  thinking: 0,               // reasoning chunks sent in the separate `thinking` field before the answer
  tokens: ['Hello', ' from', ' a', ' synthetic', ' server', '.'], // or (request, index) => text, with `count`
  count: null,               // number of answer tokens; default: length of `tokens`, never above options.num_predict
  split: false,              // cut every line inside the JSON and inside a multi-byte character, in separate packets
  tagsStatus: 200, tagsBody: null, tagsDelayMs: 0,
  status: 200, errorText: 'synthetic failure', location: null, // status other than 200: refuse with {error: errorText}
  errorAfter: null,          // after N packets: an {error} line in the stream
  stallAfter: null,          // after N packets: silence with the connection left open. 0 = never answers
  truncateAfter: null,       // after N packets: a clean end of stream without the final done line
  disconnectAfter: null,     // after N packets: the connection is dropped. 0 = dropped before any response
  finalFields: {},           // overrides for the final line
  behave: null,              // (request, index) => settings for this request only
};

export async function startFakeOllama(options = {}) {
  let cfg = {...DEFAULTS, ...options}, running = 0, tagsServed = 0;
  const waiting = [], sockets = new Set(), requests = [], loaded = new Map();
  const clock = () => performance.now();
  const ns = ms => Math.round(ms * 1e6);
  const pause = ms => new Promise(r => setTimeout(r, ms));
  const json = (res, status, body, headers = {}) => { res.writeHead(status, {'content-type': 'application/json; charset=utf-8', ...headers}); res.end(JSON.stringify(body)); };

  function tags() {
    if (cfg.tagsBody !== null) return cfg.tagsBody;
    return {models: cfg.models.map(m => typeof m === 'string'
      ? {name: m, model: m, modified_at: '2026-01-01T00:00:00Z', size: 1234567, digest: '0'.repeat(64), details: {family: 'synthetic'}} : m)};
  }

  // The hidden queue: a request holds one of `parallel` places while it generates.
  function acquire(r) {
    if (running < cfg.parallel) { running++; return Promise.resolve(true); }
    return new Promise(resolve => { r.leaveQueue = () => { waiting.splice(waiting.indexOf(entry), 1); resolve(false); }; const entry = {resolve}; waiting.push(entry); });
  }
  function release() {
    const next = waiting.shift();
    if (next) next.resolve(true); else running--;
  }

  async function write(res, line, split) {
    const bytes = Buffer.from(line + '\n');
    if (!split) return res.write(bytes);
    const cuts = [Math.floor(bytes.length / 3)];
    const multi = bytes.findIndex(b => b >= 0xc0); // first byte of a multi-byte character
    if (multi >= 0) cuts.push(multi + 1);
    let from = 0;
    for (const to of [...new Set(cuts)].sort((a, b) => a - b).concat(bytes.length)) {
      if (res.destroyed) return;
      res.write(bytes.subarray(from, to)); from = to;
      await pause(1); // lets the piece leave as its own packet
    }
  }

  async function generate(req, res, body) {
    const index = requests.length;
    const r = {index, model: body.model, prompt: body.prompt, options: body.options ?? {}, body, receivedAt: clock(), startedAt: null, firstByteAt: null,
      closedAt: null, tokensSent: 0, packetsSent: 0, outcome: 'open', leaveQueue: null};
    requests.push(r);
    const c = {...cfg, ...(cfg.behave?.(body, index) ?? {})};
    const gone = () => res.destroyed || r.closedAt !== null;
    res.on('close', () => { r.closedAt = clock(); if (r.outcome === 'open') r.outcome = 'client_closed'; r.leaveQueue?.(); });
    const refuse = (status, text, headers) => { r.outcome = 'refused_' + status; json(res, status, {error: text}, headers); };

    if (c.status !== 200) return refuse(c.status, c.errorText, c.location ? {location: c.location} : {});
    if (typeof body.model !== 'string' || typeof body.prompt !== 'string') return refuse(400, 'missing model or prompt');
    if (!tags().models.some(m => m.name === body.model || m.name === body.model + ':latest')) return refuse(404, `model '${body.model}' not found`);
    if (running >= c.parallel && waiting.length >= c.maxQueue) return refuse(503, 'server busy, please try again. maximum pending requests exceeded');

    if (!await acquire(r)) return;
    r.leaveQueue = null;
    try {
      r.startedAt = clock();
      if (!loaded.has(body.model)) loaded.set(body.model, pause(c.loadMs));
      await loaded.get(body.model);
      const loadMs = clock() - r.startedAt, promptTokens = Math.ceil(body.prompt.length / 4);
      const prefillMs = promptTokens * c.msPerPromptToken;
      if (prefillMs) await pause(prefillMs);

      const limit = body.options?.num_predict ?? Infinity;
      const answer = Math.min(c.count ?? (Array.isArray(c.tokens) ? c.tokens.length : 6), limit);
      const packets = c.thinking + answer, evalStart = clock();
      const drop = () => { r.outcome = 'dropped'; res.socket?.destroySoon(); }; // what was written is delivered first
      for (let i = 0; ; i++) {
        if (gone()) return;
        if (i === c.disconnectAfter) return drop();
        if (i === c.stallAfter) { r.outcome = 'stalled'; await new Promise(resolve => res.on('close', resolve)); r.outcome = 'client_closed'; return; }
        if (i === c.truncateAfter) { r.outcome = 'truncated'; return res.end(); }
        if (i === c.errorAfter) { r.outcome = 'errored'; await write(res, JSON.stringify({error: c.errorText}), c.split); return res.end(); }
        if (i >= packets) break;
        if (i > 0 && c.tokenMs) { await pause(c.tokenMs); if (gone()) return; }
        // Like Ollama, send the response header only with the first token: a client cannot tell a slow
        // model load from a slow connection by looking at the header.
        if (i === 0) { res.writeHead(200, {'content-type': 'application/x-ndjson'}); res.socket?.setNoDelay(true); r.firstByteAt = clock(); }
        const k = i - c.thinking, base = {model: body.model, created_at: new Date().toISOString()};
        const line = k < 0 ? {...base, response: '', thinking: `[thinking ${i + 1}] `, done: false}
          : {...base, response: typeof c.tokens === 'function' ? c.tokens(body, k) : c.tokens[k % c.tokens.length], done: false};
        await write(res, JSON.stringify(line), c.split);
        r.packetsSent++; if (k >= 0) r.tokensSent++;
      }
      if (gone()) return;
      r.outcome = 'done';
      await write(res, JSON.stringify({model: body.model, created_at: new Date().toISOString(), response: '', done: true, done_reason: answer === limit ? 'length' : 'stop',
        context: [1, 2, 3], total_duration: ns(clock() - r.receivedAt), load_duration: ns(loadMs), prompt_eval_count: promptTokens,
        prompt_eval_duration: ns(prefillMs), eval_count: packets, eval_duration: ns(clock() - evalStart), ...c.finalFields}), c.split);
      res.end();
    } finally { release(); }
  }

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/api/tags') {
      tagsServed++;
      return void pause(cfg.tagsDelayMs).then(() => json(res, cfg.tagsStatus, tags()));
    }
    if (req.method !== 'POST' || req.url !== '/api/generate') { res.writeHead(404, {'content-type': 'text/plain'}); return void res.end('404 page not found'); }
    const parts = [];
    req.on('data', d => parts.push(d));
    req.on('end', () => {
      let body;
      try { body = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { return json(res, 400, {error: 'invalid JSON'}); }
      generate(req, res, body).catch(() => res.destroy());
    });
  });
  server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)); s.on('error', () => {}); });
  const listen = port => new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
  await listen(0);
  const {port} = server.address();

  return {
    synthetic: true, port, url: `http://127.0.0.1:${port}`, requests,
    get openConnections() { return sockets.size; },
    get generating() { return running; },
    get queued() { return waiting.length; },
    get tagsServed() { return tagsServed; },
    set(changes) { cfg = {...cfg, ...changes}; },
    async close() { for (const s of sockets) s.destroy(); await new Promise(r => server.close(r)); },
    reopen: () => listen(port), // same address again, for recovery tests
  };
}
