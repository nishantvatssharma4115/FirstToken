'use strict';
// CLI.  node serve.js          start the gateway on 127.0.0.1:8787 (mock worker, FIFO)
//       node serve.js --smoke  start on a random port, run the 10-job burst once, print a result, exit
const {createGateway, configFromEnv, HOST} = require('./gateway');

async function smoke(overrides = {}) {
  const cfg = configFromEnv({});
  const gw = createGateway({...cfg, port: 0, ...overrides});
  const port = await gw.listen();
  const base = `http://${HOST}:${port}`;
  try {
    const burst = await fetch(base + '/demo/burst', {method: 'POST', body: '{}'}).then(r => r.json());
    const deadline = Date.now() + 30000;
    let s;
    do {
      await new Promise(r => setTimeout(r, 50));
      s = await fetch(base + '/state').then(r => r.json());
    } while (!(s.queued.length + s.running.length === 0) && Date.now() < deadline);
    const ok = s.summary.done === burst.ids.length && s.summary.failed === 0;
    return {ok, mock: true, policy: s.config.policy, summary: s.summary};
  } finally { await gw.close(); }
}

// Minimal health probe: GET http://127.0.0.1:<port>/health. Never leaves loopback. Returns {ok, reason?}.
async function healthCheck(port = process.env.FIRSTTOKEN_PORT || 8787, {timeoutMs = 3000} = {}) {
  const p = Number(port);
  if (!Number.isInteger(p) || p < 1 || p > 65535) return {ok: false, reason: 'invalid port'};
  try {
    const r = await fetch(`http://${HOST}:${p}/health`, {signal: AbortSignal.timeout(timeoutMs)});
    const j = await r.json();
    return r.status === 200 && j.ok === true ? {ok: true, mock: j.mock, queued: j.queued, running: j.running}
      : {ok: false, reason: 'unexpected response ' + r.status};
  } catch (e) { return {ok: false, reason: e.name === 'TimeoutError' ? 'timeout' : 'not reachable'}; }
}

async function main(argv) {
  if (argv.includes('--health')) {
    const r = await healthCheck();
    console.log(JSON.stringify(r));
    process.exitCode = r.ok ? 0 : 1;
    return;
  }
  if (argv.includes('--smoke')) {
    const r = await smoke();
    console.log(JSON.stringify(r, null, 2));
    process.exitCode = r.ok ? 0 : 1;
    return;
  }
  const cfg = configFromEnv();
  let extra = {};
  if (process.env.FIRSTTOKEN_WORKER === 'ollama') { // opt-in; needs an already-installed model, never pulls one
    const {createOllamaWorker, checkOllama} = require('./ollama-worker');
    const model = process.env.FIRSTTOKEN_OLLAMA_MODEL, baseUrl = process.env.FIRSTTOKEN_OLLAMA_URL || undefined;
    const a = await checkOllama({model, baseUrl});
    if (!a.available) throw new Error('Ollama not usable (' + a.reason + '); unset FIRSTTOKEN_WORKER to use the mock');
    // The gateway discards prompt text, so the demo sends one fixed placeholder prompt for every job.
    extra = {worker: createOllamaWorker({model, baseUrl, promptFor: () => 'Reply with one short sentence.', deadlineMs: cfg.timeoutMs})};
  }
  const gw = createGateway({...cfg, ...extra});
  const port = await gw.listen();
  console.log(`FirstToken gateway (${extra.worker ? 'OLLAMA worker, placeholder prompt' : 'MOCK worker'}) on http://${HOST}:${port}  policy=${gw.queue.config().policy}`);
  console.log('POST /demo/burst to run the 10-job burst; GET /events for the live stream. Ctrl-C to stop.');
  const stop = () => gw.close().then(() => process.exit(0));
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}

if (require.main === module) main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exit(1); });
module.exports = {smoke, healthCheck};
