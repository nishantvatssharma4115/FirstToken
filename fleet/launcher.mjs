// Starts one coordinator and some synthetic worker processes on this computer, and stops all of them again.
//   node fleet/launcher.mjs                     three workers, pages at http://127.0.0.1:8787/app/#/fleet
//   node fleet/launcher.mjs --demo worker       a worker dies before any text: another one takes over, then the dead one returns
//   node fleet/launcher.mjs --demo output       a worker dies after text was shown: the request is not run again
//   node fleet/launcher.mjs --demo coordinator  the coordinator dies and comes back: what is kept and what is not
//   node fleet/launcher.mjs --demo all
// Options: --workers 3 --places 1 --speeds 1,1,0.5 --port 8787 --fleet-port 8788 --db FILE
// The workers compute nothing. They are timers in separate processes: this shows coordination, not more computing power.
// Only processes started here are ever signalled. Each is known by its ChildProcess object, never by a number somebody sent.
import {fork} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.dirname(here);
const fault = (code, message) => Object.assign(new Error(message), {code});
const wait = ms => new Promise(r => setTimeout(r, ms));
const whole = (v, name, lo, hi) => { if (!Number.isInteger(v) || v < lo || v > hi) throw fault('invalid_request', `${name} must be a whole number ${lo}..${hi}`); return v; };
const MAX_WORKERS = 8, MAX_MS = 30000, MAX_COORDINATOR_STARTS = 4; // unexpected deaths of the coordinator within a minute

const gone = child => child.exitCode !== null || child.signalCode !== null;
const exited = child => gone(child) ? Promise.resolve() : new Promise(r => child.once('exit', r));
// SIGCONT first: a frozen process would not see a polite request.
async function end(child, graceMs) {
  if (!child || gone(child)) return;
  child.kill('SIGCONT'); child.kill('SIGTERM');
  const hard = setTimeout(() => child.kill('SIGKILL'), graceMs);
  await exited(child); clearTimeout(hard);
}

export function createLauncher({workers = 3, places = 1, speeds = [], port = 8787, fleetPort = 8788, db = null, env = {}, times = null, models = [], log = console.log, quiet = false} = {}) {
  whole(workers, 'workers', 0, MAX_WORKERS); whole(places, 'places', 1, 8);
  const token = randomBytes(32).toString('hex');
  const own = db ? null : mkdtempSync(path.join(tmpdir(), 'firsttoken-fleet-')); // a demonstration starts with an empty memory
  const file = db ?? path.join(own, 'fleet.sqlite');
  const members = new Map(); // workerId -> {child, incarnation, speed, places, models, thaw}
  let coordinator = null, everReady = false, stopping = null, nextNumber = 1, ports = {port, fleetPort}, deaths = [], expected = false;

  const start = (script, args, extra) => {
    const child = fork(script, args, {cwd: root, env: {...process.env, ...env, ...extra, FIRSTTOKEN_FLEET_TOKEN: token}, stdio: ['ignore', quiet ? 'ignore' : 'inherit', 'inherit', 'ipc']});
    child.on('error', e => log(`A process could not be started or reached: ${e.message}`));
    return child;
  };
  const tell = (child, message) => { if (child.connected) child.send(message, () => { /* it may die while we speak */ }); };

  async function startCoordinator() {
    expected = false;
    const child = coordinator = start(path.join(root, 'serve.js'), ['--fleet'],
      {FIRSTTOKEN_WORKERS: String(Math.min(8, Math.max(1, workers * places))), FIRSTTOKEN_PORT: String(ports.port), FIRSTTOKEN_FLEET_PORT: String(ports.fleetPort), FIRSTTOKEN_FLEET_DB: file, ...(times ? {FIRSTTOKEN_FLEET_TIMES: JSON.stringify(times)} : {}), FIRSTTOKEN_DB: process.env.FIRSTTOKEN_DB ?? 'off'});
    child.on('message', m => { if (m?.type === 'lab') lab(child, m); });
    child.on('exit', code => { if (coordinator === child && everReady && !expected && !stopping) revive(code); });
    const ready = await new Promise((resolve, reject) => {
      const late = setTimeout(() => reject(fault('coordinator_not_ready', 'the coordinator did not start within 15 s')), 15000);
      child.on('message', m => { if (m?.type === 'ready') { clearTimeout(late); resolve(m); } });
      child.once('exit', code => { clearTimeout(late); reject(fault('coordinator_not_ready', `the coordinator ended with code ${code} before it was ready`)); });
    });
    everReady = true;
    ports = {port: ready.port, fleetPort: ready.fleetPort}; // the same ones again after a restart, so workers and pages find it
  }
  // The coordinator stops itself when it cannot write its memory. It gets a few new chances, not endless ones.
  function revive(code) {
    const t = performance.now();
    deaths = [...deaths.filter(d => t - d < 60000), t];
    if (deaths.length >= MAX_COORDINATOR_STARTS) { log(`The coordinator ended ${deaths.length} times within a minute (last code ${code}). Stopping everything.`); process.exitCode = 1; return void stop(); }
    log(`The coordinator ended by itself (code ${code}). Starting it again.`);
    const before = coordinator;
    wait(300 * deaths.length).then(() => stopping || startCoordinator()).catch(e => {
      if (stopping) return;
      log(e.message);
      if (coordinator !== before && gone(coordinator)) return; // its own end has been counted and brings the next chance
      process.exitCode = 1; stop();
    });
  }

  function startWorker(workerId, {speed = 1, places: n = places, models = null, replaces = null} = {}) {
    const args = ['--kind', 'synthetic', '--id', workerId, '--places', String(n), '--speed', String(speed),
      ...(models ? ['--models', models] : []), ...(replaces ? ['--replaces', replaces] : [])];
    const child = start(path.join(here, 'worker.mjs'), args, {FIRSTTOKEN_FLEET_URL: `http://127.0.0.1:${ports.fleetPort}`});
    const member = {child, incarnation: null, speed, places: n, models, thaw: null};
    child.on('message', m => { if (m?.type === 'hello') member.incarnation = m.incarnation; });
    child.on('exit', () => clearTimeout(member.thaw));
    members.set(workerId, member);
    return member;
  }
  const member = id => members.get(id) ?? (() => { throw fault('unknown_worker', 'this launcher has started no worker with that name'); })();
  const living = id => { const m = member(id); if (gone(m.child)) throw fault('not_possible', `${id} is not running`); return m; };

  const actions = {
    add({speed = 1, places: n, models}) {
      if ([...members.values()].filter(m => !gone(m.child)).length >= MAX_WORKERS) throw fault('not_possible', `at most ${MAX_WORKERS} worker processes`);
      if (!(speed >= 0.1 && speed <= 10)) throw fault('invalid_request', 'speed must be 0.1 to 10');
      if (n !== undefined) whole(n, 'places', 1, 8);
      if (models !== undefined && !/^[\w.:\/-]{1,100}(,[\w.:\/-]{1,100}){0,7}$/.test(models)) throw fault('invalid_request', 'models must be names separated by commas');
      while (members.has('w' + nextNumber)) nextNumber++;
      const id = 'w' + nextNumber++; startWorker(id, {speed, places: n, models});
      return {workerId: id};
    },
    async kill({workerId}) { const {child} = living(workerId); child.kill('SIGKILL'); await exited(child); return {workerId}; },
    // Only after its end has been seen may a new process say that it replaces the old one.
    async restart({workerId}) {
      const m = member(workerId);
      if (!gone(m.child)) { m.child.kill('SIGKILL'); await exited(m.child); }
      if (members.get(workerId) !== m) throw fault('not_possible', `${workerId} is being restarted already`);
      startWorker(workerId, {speed: m.speed, places: m.places, models: m.models, replaces: m.incarnation});
      return {workerId};
    },
    isolate({workerId, ms = 8000}) { tell(living(workerId).child, {type: 'isolate', ms: whole(ms, 'ms', 100, MAX_MS)}); return {workerId, ms}; },
    slow({workerId, factor = 4}) {
      if (!(factor >= 1 && factor <= 20)) throw fault('invalid_request', 'factor must be 1 to 20');
      tell(living(workerId).child, {type: 'slow', factor}); return {workerId, factor};
    },
    freeze({workerId, ms = 10000}) {
      const m = living(workerId); whole(ms, 'ms', 100, MAX_MS);
      clearTimeout(m.thaw); m.child.kill('SIGSTOP');
      m.thaw = setTimeout(() => { if (!gone(m.child)) m.child.kill('SIGCONT'); }, ms);
      return {workerId, ms};
    },
    // Answered first and done a moment later, or nobody would hear the answer. SIGKILL: a crash, not a polite end.
    'restart-coordinator'() { setTimeout(() => { if (!stopping) crashCoordinator().catch(e => { log(e.message); process.exitCode = 1; stop(); }); }, 150); return {}; },
  };
  // Two requests at once are one crash.
  let crashing = null;
  const crashCoordinator = options => crashing ??= crashOnce(options).finally(() => { crashing = null; });
  async function crashOnce({downMs = 500} = {}) {
    const child = coordinator; expected = true;
    child.kill('SIGKILL'); await exited(child); await wait(downMs);
    if (!stopping) await startCoordinator();
  }
  async function act(action, args = {}) {
    if (!Object.hasOwn(actions, action)) throw fault('invalid_request', 'unknown action');
    if (stopping) throw fault('not_possible', 'everything is being stopped');
    return actions[action](args);
  }
  function lab(child, {n, action, type, ...args}) {
    act(action, args).then(result => tell(child, {type: 'lab', n, ok: true, result}),
      e => tell(child, {type: 'lab', n, ok: false, code: e.code ?? 'internal', message: e.code ? e.message : 'internal error'}));
  }

  // Coordinator first, so that running requests can finish on workers that still exist.
  function stop() {
    return stopping ??= (async () => {
      await end(coordinator, 12000);
      await Promise.all([...members.values()].map(m => { clearTimeout(m.thaw); return end(m.child, 3000); }));
      if (own) rmSync(own, {recursive: true, force: true});
    })();
  }
  function stopNow() { for (const c of [coordinator, ...[...members.values()].map(m => m.child)]) if (c && !gone(c)) c.kill('SIGKILL'); if (own) rmSync(own, {recursive: true, force: true}); }

  return {
    async start() {
      try { await startCoordinator(); } catch (e) { await stop(); throw e; }
      for (let i = 0; i < workers; i++) startWorker('w' + nextNumber++, {speed: speeds[i] ?? 1, models: models[i] ?? null});
      return this;
    },
    act, crashCoordinator, stop, stopNow,
    get url() { return `http://127.0.0.1:${ports.port}`; },
    get alive() { return [coordinator, ...[...members.values()].map(m => m.child)].filter(c => c && !gone(c)).length; },
  };
}

async function main(argv) {
  const get = (name, d) => { const i = argv.indexOf('--' + name); return i < 0 ? d : argv[i + 1]; };
  const {DEMOS, runDemo} = await import('./demos.mjs');
  const demo = get('demo', null), names = demo === 'all' ? Object.keys(DEMOS) : demo ? [demo] : [];
  for (const n of names) if (!Object.hasOwn(DEMOS, n)) throw new Error(`--demo must be one of ${Object.keys(DEMOS).join(', ')}, all`);
  const speeds = (get('speeds', '') || '').split(',').filter(Boolean).map(Number);
  if (speeds.some(s => !(s >= 0.1 && s <= 10))) throw new Error('--speeds must be numbers from 0.1 to 10');
  const common = {port: Number(get('port', names.length ? 0 : 8787)), fleetPort: Number(get('fleet-port', names.length ? 0 : 8788))};
  let launcher = null, asked = 0;
  const onSignal = () => {
    if (asked++) { launcher?.stopNow(); process.exit(1); }
    console.log('Stopping the coordinator, then the workers. Press Ctrl-C again to stop at once.');
    Promise.resolve(launcher?.stop()).then(() => process.exit());
  };
  process.on('SIGINT', onSignal); process.on('SIGTERM', onSignal); process.on('SIGHUP', onSignal);

  if (names.length) { // each on its own fresh system
    let ok = true;
    for (const name of names) {
      launcher = createLauncher({...common, ...DEMOS[name].system, quiet: true});
      try { await launcher.start(); ok = await runDemo(name, launcher, console.log) && ok; } finally { await launcher.stop(); }
      if (launcher.alive) { ok = false; console.log(`${launcher.alive} processes are still running.`); } else console.log('All processes of this demonstration have ended.\n');
    }
    process.exit(ok ? 0 : 1);
  }
  launcher = createLauncher({...common, workers: Number(get('workers', 3)), places: Number(get('places', 1)), speeds, db: get('db', null)});
  await launcher.start();
  console.log(`\nWorker fleet: ${launcher.url}/app/#/fleet\nFailure lab:  ${launcher.url}/app/#/failures/fleet\nSynthetic workers, no model is running. Ctrl-C stops everything.`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exit(1); });
