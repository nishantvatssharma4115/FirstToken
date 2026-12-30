'use strict';
// CLI.  node serve.js          start the gateway on 127.0.0.1:8787 (mock worker, FIFO)
//       node serve.js --smoke  start on a random port, run the 10-job burst once, print a result, exit
const path = require('node:path');
const {createGateway, configFromEnv, HOST} = require('./gateway');
const {isLoopback} = require('./runtime/http');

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
async function healthCheck(port = process.env.FIRSTTOKEN_PORT || 8787, {timeoutMs = 3000, bind = process.env.FIRSTTOKEN_BIND || HOST} = {}) {
  const host = ['0.0.0.0', '::', 'localhost'].includes(bind) ? HOST : bind.includes(':') ? `[${bind}]` : bind; // ask the address it listens on
  const p = Number(port);
  if (!Number.isInteger(p) || p < 1 || p > 65535) return {ok: false, reason: 'invalid port'};
  try {
    const r = await fetch(`http://${host}:${p}/health`, {signal: AbortSignal.timeout(timeoutMs)});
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
    const {createOllamaWorker, checkOllama, sizedPrompt} = require('./ollama-worker');
    const model = process.env.FIRSTTOKEN_OLLAMA_MODEL, baseUrl = process.env.FIRSTTOKEN_OLLAMA_URL || undefined;
    const a = await checkOllama({model, baseUrl});
    if (!a.available) throw new Error('Ollama not usable (' + a.reason + '); unset FIRSTTOKEN_WORKER to use the mock');
    // Jobs that only declare a size get a generated prompt of about that size; a real prompt is passed on as it is.
    extra = {worker: createOllamaWorker({model, baseUrl, promptFor: sizedPrompt, deadlineMs: cfg.timeoutMs})};
  }
  const db = process.env.FIRSTTOKEN_DB || path.join(__dirname, '.firsttoken', 'experiments.sqlite');
  const gw = createGateway({...cfg, ...extra, modelRoot: __dirname, dbFile: db === 'off' ? null : db});
  const port = await gw.listen();
  console.log(`FirstToken (${extra.worker ? 'local Ollama model' : 'MOCK worker, no model is running'}): http://${HOST}:${port}/app/`);
  console.log(`Policy ${gw.queue.config().policy}. Experiments are kept in ${gw.store.kind === 'sqlite' ? db : 'memory only' + (gw.store.reason ? ` (${db}: ${gw.store.reason})` : '')}. Ctrl-C to stop.`);
  console.log(gw.estimator.source === 'registry' ? `Answer lengths are predicted by ${gw.estimator.id}, the champion in the model registry.`
    : `Answer lengths are NOT predicted, a constant is used instead: ${gw.estimator.reason}.`);
  if (!isLoopback(cfg.bind)) console.warn(`WARNING: listening on ${cfg.bind}. Anyone who can reach this address can submit jobs and read results: there is no sign-in.`);
  let stopping = false;
  const stop = () => {
    if (stopping) process.exit(1); // asked twice: do not wait
    stopping = true;
    console.log('Finishing jobs that are already in (up to 10 s). Press Ctrl-C again to stop now.');
    gw.shutdown(10000).then(clean => { if (!clean) console.log('Some jobs were dropped.'); process.exit(0); });
  };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}

if (require.main === module) main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exit(1); });
module.exports = {smoke, healthCheck};
