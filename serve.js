'use strict';
// CLI.  node serve.js          start the gateway on 127.0.0.1:8787 (mock worker, FIFO)
//       node serve.js --real   the same with a real language model: starts the installed llama-server with the model file in
//                              .firsttoken/models/ and stops it again on exit. Never downloads anything (docs/REAL_MODEL.md)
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

// The real model. Either a llama-server that is already running (FIRSTTOKEN_LLAMA_URL) or one started here.
// There is no way back to the mock worker from here: if the model cannot be used, this fails and says why.
async function realWorker(cfg, env = process.env) {
  const {createLlamaWorker} = require('./llama-worker'), {startLlamaServer, findModel} = require('./runtime/llama-server'), {sizedPrompt} = require('./ollama-worker');
  const number = (k, d) => env[k] === undefined || env[k] === '' ? d : Number(env[k]);
  const context = number('FIRSTTOKEN_LLAMA_CONTEXT', 4096), slots = Math.max(cfg.workers, number('FIRSTTOKEN_LLAMA_SLOTS', 2)), cache = env.FIRSTTOKEN_LLAMA_CACHE === 'on';
  if (!Number.isInteger(context) || context < 512 || !Number.isInteger(slots) || slots > 8) throw new Error('FIRSTTOKEN_LLAMA_CONTEXT must be at least 512 and FIRSTTOKEN_LLAMA_SLOTS at most 8');
  let server = null, url = env.FIRSTTOKEN_LLAMA_URL;
  if (!url) {
    const model = findModel(path.join(__dirname, '.firsttoken', 'models'), env.FIRSTTOKEN_LLAMA_MODEL);
    console.log(`Loading ${path.basename(model)} ...`);
    server = await startLlamaServer({model, parallel: slots, context, cache});
    console.log(`Model loaded in ${(server.loadMs / 1000).toFixed(1)} s.`);
  }
  // Speeds for the rules that weigh reading against writing: given, or from the calibration of this same model file, or unknown.
  let rates; const given = /^([\d.]+),([\d.]+)$/.exec(env.FIRSTTOKEN_LLAMA_RATES ?? '');
  if (given) rates = {inputRate: Number(given[1]), outputRate: Number(given[2])};
  const worker = createLlamaWorker({baseUrl: url ?? server.url, rates, cachePrompt: cache, promptFor: sizedPrompt, deadlineMs: cfg.timeoutMs});
  const h = await worker.health();
  if (!h.ok) { await server?.stop(); throw new Error(`the model server cannot be used (${h.reason})`); }
  if (!rates) try {
    const c = JSON.parse(require('node:fs').readFileSync(path.join(__dirname, 'research', 'results', 'real-calibration.json'), 'utf8'));
    if (c.environment.model.file === worker.info.file) worker.rates = c.rates;
  } catch { /* not calibrated: rules then use the scheduler's nominal speeds */ }
  if (worker.maxParallel && cfg.workers > worker.maxParallel) throw new Error(`FIRSTTOKEN_WORKERS is ${cfg.workers}, but the model server runs only ${worker.maxParallel} at once`);
  return {worker, server};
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
  const real = argv.includes('--real') || process.env.FIRSTTOKEN_WORKER === 'llama';
  if (real && process.env.FIRSTTOKEN_TIMEOUT_MS === undefined) cfg.timeoutMs = 120000; // a real answer takes seconds, and the limit covers reading the prompt too
  let extra = {}, modelServer = null;
  if (!real && !['', 'mock', 'ollama'].includes(process.env.FIRSTTOKEN_WORKER ?? '')) throw new Error(`FIRSTTOKEN_WORKER=${process.env.FIRSTTOKEN_WORKER} is not known. Use "mock" or "ollama", or start with --real for a llama.cpp model.`); // never fall back to the mock in silence
  if (real) { ({worker: extra.worker, server: modelServer} = await realWorker(cfg)); extra.goalMs = 10000; } // a small computer needs seconds; the study uses the same goal
  else if (process.env.FIRSTTOKEN_WORKER === 'ollama') { // opt-in; needs an already-installed model, never pulls one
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
  console.log(`FirstToken (${real ? 'real local model ' + extra.worker.modelId : extra.worker ? 'local Ollama model' : 'MOCK worker, no model is running'}): http://${HOST}:${port}/app/`);
  console.log(`Policy ${gw.queue.config().policy}. Experiments are kept in ${gw.store.kind === 'sqlite' ? db : 'memory only' + (gw.store.reason ? ` (${db}: ${gw.store.reason})` : '')}. Ctrl-C to stop.`);
  console.log(gw.estimator.source === 'registry' ? `Answer lengths are predicted by ${gw.estimator.id}, the champion in the model registry.`
    : `Answer lengths are NOT predicted, a constant is used instead: ${gw.estimator.reason}.`);
  if (!isLoopback(cfg.bind)) console.warn(`WARNING: listening on ${cfg.bind}. Anyone who can reach this address can submit jobs and read results: there is no sign-in.`);
  let stopping = false;
  const stop = () => {
    if (stopping) process.exit(1); // asked twice: do not wait
    stopping = true;
    console.log('Finishing jobs that are already in (up to 10 s). Press Ctrl-C again to stop now.');
    gw.shutdown(10000).then(async clean => { if (!clean) console.log('Some jobs were dropped.'); await modelServer?.stop(); process.exit(0); });
  };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}

if (require.main === module) main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exit(1); });
module.exports = {smoke, healthCheck, realWorker};
