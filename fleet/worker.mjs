// One worker process of the fleet. It opens every connection itself and needs no port.
//   node fleet/worker.mjs --kind synthetic --id w1 --places 2 --speed 1 --fail 0 --models a,b
//   node fleet/worker.mjs --kind llama --id m1 --url http://127.0.0.1:8080      a llama-server that is ALREADY running
// Where the coordinator is: FIRSTTOKEN_FLEET_URL (default http://127.0.0.1:8788). Its token: FIRSTTOKEN_FLEET_TOKEN, or the file
// .firsttoken/fleet-token. --replaces INCARNATION is for a supervisor that has seen the old process end.
// A synthetic worker computes nothing. It waits 0.25 ms per input token and 30 ms per piece of text, both divided by --speed.
import {randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
const require = createRequire(import.meta.url);
const {createAgent} = require('./agent.js');
const {createMockWorker, sleep} = require('../mock-worker.js');

// Other worker processes may keep the same model server busy, and then it never looks as if it had let go of our request. The longest
// such wait that was measured is 3.7 s. It must stay below the 5 s after which a run counts as stuck and the worker as not ready.
const RELEASE_MS = 4000;
const MS_PER_INPUT_TOKEN = 0.25, MS_PER_PIECE = 30;

// The text depends on the job alone (its planKey and size, see mock-worker.js), so two runs of one job can be compared.
// `fail`: the share of runs that crash before any text. The same seed gives the same sequence of crashes.
export function syntheticAdapter({speed = 1, fail = 0, seed = 'w'} = {}) {
  let factor = 1, state = 0x811c9dc5;
  for (const c of seed) state = Math.imul(state ^ c.charCodeAt(0), 0x01000193);
  const random = () => { // mulberry32
    state = (state + 0x6D2B79F5) | 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const mock = createMockWorker({msPerInputToken: MS_PER_INPUT_TOKEN / speed, chunkMs: MS_PER_PIECE / speed, sleepFn: (ms, signal) => sleep(ms * factor, signal)});
  return {rates: mock.rates,
    slow(f) { factor = f; }, // from the next wait on
    run(job, ctx) {
      if (random() < fail) mock.injectFault({kind: 'crash'}); // the run that starts on the next line takes it
      return mock.run(job, ctx);
    }};
}

// Never loads a model: it waits until the server answers, and is not ready whenever the server is not.
async function llamaAdapter(url, log) {
  const {createLlamaWorker} = require('../llama-worker.js'), {sizedPrompt} = require('../ollama-worker.js');
  const worker = createLlamaWorker({baseUrl: url, promptFor: sizedPrompt, releaseTimeoutMs: RELEASE_MS});
  for (let told = null; ;) {
    const h = await worker.health({fresh: true});
    if (h.ok && worker.maxParallel) return worker;
    if (told !== h.reason) log(`waiting for the model server at ${url}: ${told = h.reason}`);
    await new Promise(r => setTimeout(r, 1000));
  }
}

function options(argv) {
  const known = ['kind', 'id', 'places', 'speed', 'fail', 'models', 'url', 'replaces'], o = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i].replace(/^--/, '');
    if (!argv[i].startsWith('--') || !known.includes(name) || argv[i + 1] === undefined) throw new Error(`usage: --${known.join(' X --')} X; not understood: ${argv[i]}`);
    o[name] = argv[i + 1];
  }
  const number = (k, d, lo, hi, whole) => { const v = o[k] === undefined ? d : Number(o[k]); if (!(v >= lo && v <= hi) || (whole && !Number.isInteger(v))) throw new Error(`--${k} must be ${lo} to ${hi}`); return v; };
  const kind = o.kind ?? 'synthetic';
  if (!['synthetic', 'llama'].includes(kind)) throw new Error('--kind must be synthetic or llama');
  if (!/^[a-z0-9-]{1,32}$/.test(o.id ?? '')) throw new Error('--id must be 1 to 32 small letters, digits or dashes');
  if (kind === 'llama' && !o.url) throw new Error('--url of a running llama-server is needed');
  return {kind, id: o.id, places: o.places === undefined ? null : number('places', 1, 1, 64, true), speed: number('speed', 1, 0.01, 100), fail: number('fail', 0, 0, 1),
    models: o.models?.split(',').filter(Boolean) ?? null, url: o.url, replaces: o.replaces ?? null};
}
function readToken() {
  const file = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), '.firsttoken', 'fleet-token');
  if (process.env.FIRSTTOKEN_FLEET_TOKEN) return process.env.FIRSTTOKEN_FLEET_TOKEN;
  try { return readFileSync(file, 'utf8').trim(); } catch { throw new Error(`no token: set FIRSTTOKEN_FLEET_TOKEN, or start the coordinator first, which makes ${file}`); }
}

async function main() {
  const o = options(process.argv.slice(2)), incarnation = randomBytes(16).toString('hex'), token = readToken();
  const log = text => console.error(`[${o.id}] ${text}`);
  const launched = typeof process.send === 'function'; // the launcher gives its children a channel
  let agent = null, stopping = false;
  const stop = () => {
    if (stopping) process.exit(1); // asked twice: do not wait
    stopping = true;
    // The launcher ends a child that is still there after 3 s, and by then the coordinator is gone anyway.
    Promise.resolve(agent?.stop({graceMs: launched ? 2000 : 30000})).then(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGHUP', launched ? () => { /* as below */ } : stop);
  process.on('SIGINT', launched ? () => { /* Ctrl-C reaches the whole group; the launcher decides who ends when */ } : stop);

  let adapter = null;
  if (launched) {
    process.on('disconnect', () => process.exit(0)); // the launcher is gone, however it ended
    process.on('message', m => {
      if (m?.type === 'isolate' && m.ms > 0 && m.ms <= 600000) { log(`cut off for ${m.ms} ms`); agent?.isolate(m.ms); }
      else if (m?.type === 'slow' && m.factor >= 0.1 && m.factor <= 1000) { log(`slower by ${m.factor}`); adapter?.slow?.(m.factor); }
    });
    process.send({type: 'hello', workerId: o.id, incarnation}, () => { /* a closed channel ends this process by itself */ });
  }
  let places = o.places ?? 1, models = o.models ?? ['mock-worker'], backend = {id: `synthetic-${o.id}`, places};
  if (o.kind === 'synthetic') adapter = syntheticAdapter({speed: o.speed, fail: o.fail, seed: o.id});
  else {
    adapter = await llamaAdapter(o.url, log);
    const at = new URL(o.url);
    places = Math.min(o.places ?? adapter.maxParallel, adapter.maxParallel); models = [adapter.modelId];
    backend = {id: `llama-${at.hostname === 'localhost' ? '127.0.0.1' : at.hostname.replace(/[[\]]/g, '')}-${at.port || 80}`, places: adapter.maxParallel}; // the same for everybody who uses this server
  }
  if (stopping) return;
  agent = createAgent({url: process.env.FIRSTTOKEN_FLEET_URL || 'http://127.0.0.1:8788', token, workerId: o.id, incarnation, replaces: o.replaces, places, models, backend, kind: o.kind, adapter, log,
    onFatal: () => process.exit(1)});
  await agent.start();
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(e => { console.error(e.message); process.exit(1); });
