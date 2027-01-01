// Measures the fleet with SYNTHETIC workers: real processes, messages, store and clocks, but no model and no computing. The plan, with what was
// expected, is fleet/PLAN.md. Nothing here says how fast several machines would be.
//   node fleet/measure.mjs overhead|scaling|capacity|routing|recovery|overload [--save] [--trials N]
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {createLauncher} from './launcher.mjs';
import {pairedInterval, jain} from '../real/analyze.mjs';
import {watchPauses} from '../real/system.mjs';

const wait = ms => new Promise(r => setTimeout(r, ms)), root = fileURLToPath(new URL('..', import.meta.url)), round = (v, d = 1) => Math.round(v * 10 ** d) / 10 ** d;
const mean = a => a.reduce((x, y) => x + y, 0) / a.length, sorted = a => [...a].sort((x, y) => x - y), quantile = (a, q) => { const s = sorted(a), p = (s.length - 1) * q, i = Math.floor(p); return s[i] + (s[Math.min(i + 1, s.length - 1)] - s[i]) * (p - i); };
function rng(seed) { let a = seed >>> 0; return () => { a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const between = (r, lo, hi) => Math.round(lo * (hi / lo) ** r()); // evenly spread on a logarithmic scale
// 70% short, 30% long requests. Service on a worker of speed 1: a quarter of a millisecond per token, then 10.1 pieces of 30 ms on average.
const sizes = (n, r) => Array.from({length: n}, () => r() < 0.7 ? between(r, 50, 1000) : between(r, 2000, 12000)), PIECES = 10.1, serviceMs = x => x * 0.25 + PIECES * 30;
// Arrival times with random gaps, stretched so that the work asked for is exactly `load` times what the pool can do until the last arrival.
function arrivals(list, r, {load, power}) {
  if (!load) return list.map(() => 0);
  const gaps = list.slice(1).map(() => -Math.log(1 - r())), span = list.reduce((s, x) => s + serviceMs(x), 0) / power / load, total = gaps.reduce((a, b) => a + b, 0); let t = 0;
  return [0, ...gaps.map(g => t += span * g / total)];
}

// macOS lets only 128 new connections wait (kern.ipc.somaxconn) and resets the rest, so at most 64 calls are open at a time.
let open = 0; const line = [];
async function call(...args) { if (open >= 64) await new Promise(r => line.push(r)); else open++; try { return await callNow(...args); } finally { if (line.length) line.shift()(); else open--; } }
async function callNow(base, method, path, body) {
  const r = await fetch(base + path, {method, headers: body ? {'content-type': 'application/json'} : {}, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10000)}), json = await r.json().catch(() => null);
  if (!r.ok) throw Object.assign(new Error(`${method} ${path}: ${r.status} ${json?.error ?? ''}`), {status: r.status}); return json;
}
async function until(what, ms, ask, every = 20) { const end = performance.now() + ms; for (;;) { let v = null; try { v = await ask(); } catch { /* away for a moment */ } if (v) return v; if (performance.now() > end) throw new Error(`waited ${ms} ms for ${what}`); await wait(every); } }
const fleetOf = base => call(base, 'GET', '/v1/fleet'), jobOf = (base, id) => call(base, 'GET', '/v1/jobs/' + id), over = j => ['done', 'failed', 'cancelled'].includes(j?.state);
const ready = (base, n) => until(`${n} ready workers`, 20000, async () => (await fleetOf(base)).workers.filter(w => w.state === 'ready').length >= n);

const running = new Set(); let quitting = false;
for (const s of ['SIGINT', 'SIGTERM']) process.once(s, async () => { quitting = true; await Promise.all([...running].map(f => f())); process.exit(1); });
async function pool({speeds, places = 1, env = {}}) {
  const l = createLauncher({workers: speeds.length, speeds, places, port: 0, fleetPort: 0, quiet: true, log: () => {}, env: {FIRSTTOKEN_MAX_QUEUE: '500', FIRSTTOKEN_TIMEOUT_MS: '120000', ...env}}), stop = () => l.stop(); running.add(stop);
  await l.start(); await ready(l.url, speeds.length);
  return {base: l.url, launcher: l, async stop() { await l.stop(); running.delete(stop); if (l.alive) throw new Error('processes are left'); }};
}
const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const {port} = s.address(); s.close(() => r(port)); }); });
async function single(workers) { // the ordinary server: queue and synthetic workers in one process
  const port = await freePort(), child = spawn(process.execPath, ['serve.js'], {cwd: root, stdio: 'ignore', env: {...process.env, FIRSTTOKEN_PORT: String(port), FIRSTTOKEN_DB: 'off', FIRSTTOKEN_WORKERS: String(workers), FIRSTTOKEN_MAX_QUEUE: '500', FIRSTTOKEN_TIMEOUT_MS: '120000'}});
  const stop = () => new Promise(r => { if (child.exitCode !== null) return r(); child.once('exit', r); child.kill('SIGTERM'); }); running.add(stop);
  const base = `http://127.0.0.1:${port}`; await until('the server', 10000, () => call(base, 'GET', '/v1/state'));
  return {base, async stop() { await stop(); running.delete(stop); }};
}

// Sends requests at given times, each one after the last was accepted: the length of an answer depends on the number in the order of arrival, so
// only then does every rule get the same work. Reads every one back when all are over. Times come from the coordinator's clock.
async function play(base, list, at = list.map(() => 0), {during} = {}) {
  const t0 = performance.now() + 30, side = during?.(t0), ids = [];
  for (let i = 0; i < list.length; i++) { const early = t0 + at[i] - performance.now(); if (early > 0) await wait(early); ids.push((await call(base, 'POST', '/v1/jobs', {inputTokens: list[i]})).id); }
  const jobs = []; for (const id of ids) jobs.push(await until(id + ' to end', 120000, async () => { const j = await jobOf(base, id); return over(j) && j; }, 30)); await side;
  const inMemory = jobs.every(j => Number.isFinite(j.arrivedAt)); // after 200 requests the first ones come from the store, without this clock
  return {jobs, makespan: inMemory ? Math.max(...jobs.map(j => j.arrivedAt + j.totalMs)) - jobs[0].arrivedAt : null, first: jobs.map(j => j.firstTextMs), total: jobs.map(j => j.totalMs)};
}
const sameWork = (rows, what) => { if (new Set(rows.map(x => x.work)).size !== 1) throw new Error(`${what}: the answers were not the same, so the comparison is not fair`); };
const reset = base => call(base, 'POST', '/v1/reset').then(() => until('an empty queue', 30000, async () => { const s = await call(base, 'GET', '/v1/state'); return !s.queued.length && s.workers.every(w => w.state === 'idle'); }));
function summary({jobs, makespan, first, total}, sizesSent, speed) {
  const shown = first.filter(Number.isFinite), alone = jobs.map((j, i) => (sizesSent[i] * 0.25 + (j.outputTokens ?? PIECES) * 30) / speed);
  return {requests: jobs.length, done: jobs.filter(j => j.state === 'done').length, failed: jobs.filter(j => j.state === 'failed').map(j => j.error), secondAttempts: jobs.filter(j => j.attempts > 1).length, firstMs: round(mean(shown)), p90Ms: round(quantile(shown, 0.9)), longestMs: round(Math.max(...shown)), totalMs: round(mean(total)), makespanMs: makespan === null ? null : round(makespan), work: createHash('sha256').update(jobs.map(j => j.outputTokens).join()).digest('hex').slice(0, 12), jain: round(jain(alone.map((a, i) => a / total[i])), 4),
    byWorker: Object.fromEntries([...Map.groupBy(jobs, j => j.assignment?.worker ?? j.attemptLog?.at(-1)?.worker ?? 'none')].sort().map(([w, l]) => [w, l.length]))};
}
const diff = (a, b, k) => { if ([...a, ...b].some(x => !Number.isFinite(x[k]))) return null; const v = pairedInterval(a.map((x, i) => x[k] - b[i][k])); return {...v, percent: round(100 * v.difference / mean(b.map(x => x[k])))}; };
// 24 comparisons with round robin: an interval that holds for all of them together is 5.9 / 2.571 times as wide (Bonferroni, 6 trials).
const strictly = v => v.trials === 6 && Math.abs(v.difference) > (v.high - v.difference) * 5.9 / 2.571;
const clear = v => v.low > 0 ? 'higher' : v.high < 0 ? 'lower' : 'undecided';

const STUDIES = {
  async overhead(trials = 6) {
    const r = rng(11), one = sizes(60, r).map(x => Math.min(x, 800)), rows = [], load = [];
    const modes = {single: () => single(1), fleet: () => pool({speeds: [1]})}, many = {single: () => single(8), fleet: () => pool({speeds: [1], places: 8})};
    for (let t = 0; t < trials; t++) {
      const row = {trial: t}; for (const m of t % 2 ? ['fleet', 'single'] : ['single', 'fleet']) {
        const s = await modes[m](); await play(s.base, [100, 100, 100]); await reset(s.base); const first = [], total = [];
        for (const x of one) { const p = await play(s.base, [x]); const j = p.jobs[0], out = j.outputTokens; first.push(j.firstTextMs); total.push(j.totalMs); (row[m + 'Out'] ??= []).push(out); }
        row[m] = {firstMs: round(mean(first), 2), totalMs: round(mean(total), 2)}; await s.stop();
      }
      if (row.singleOut.join() !== row.fleetOut.join()) throw new Error('the two modes did not give the same answers'); delete row.singleOut; delete row.fleetOut; rows.push(row); console.log(row);
    }
    for (let t = 0; t < 3; t++) { const row = {trial: t}; for (const m of t % 2 ? ['fleet', 'single'] : ['single', 'fleet']) { const s = await many[m](); const p = await play(s.base, Array(200).fill(1)); row[m] = {makespanMs: round(p.makespan), answersPerSecond: round(200000 / p.makespan)}; await s.stop(); } load.push(row); console.log(row); }
    const of = m => rows.map(x => x[m]), d = k => pairedInterval(rows.map(x => x.fleet[k] - x.single[k]));
    return {rows, perRequest: {firstText: d('firstMs'), total: d('totalMs')}, load, loadDifferencePercent: round(100 * (mean(load.map(x => x.fleet.makespanMs)) / mean(load.map(x => x.single.makespanMs)) - 1)), means: {single: mean(of('single').map(x => x.firstMs)), fleet: mean(of('fleet').map(x => x.firstMs))}};
  },
  async scaling(trials = 4) {
    const setups = {'1 process': {speeds: [2]}, '2 processes': {speeds: [2, 2]}, '4 processes': {speeds: [2, 2, 2, 2]}, '1 process with 4 places': {speeds: [2], places: 4}}, rows = [], names = Object.keys(setups);
    for (let t = 0; t < trials; t++) { const list = sizes(40, rng(100 + t)); for (let i = 0; i < names.length; i++) { const name = names[(i + t) % names.length], s = await pool(setups[name]); rows.push({setup: name, trial: t, position: i, ...summary(await play(s.base, list), list, 2)}); console.log(name, t, rows.at(-1).makespanMs); await s.stop(); } sameWork(rows.slice(-names.length), 'scaling'); }
    const of = n => rows.filter(x => x.setup === n), base = of('1 process');
    return {rows, times: Object.fromEntries(Object.keys(setups).map(n => [n, {makespanMs: round(mean(of(n).map(x => x.makespanMs))), speedup: round(mean(of(n).map((x, i) => base[i].makespanMs / x.makespanMs)), 2)}]))};
  },
  async capacity(trials = 4) { // speed 10, so a request takes about 35 ms and the coordinator has to hurry
    const rows = [], n = 400, sizesOfPool = [1, 2, 4, 8];
    for (let t = 0; t < trials; t++) for (let i = 0; i < 4; i++) {
      const processes = sizesOfPool[(i + t) % 4], s = await pool({speeds: Array(processes).fill(10), places: 8}); await play(s.base, Array(40).fill(1)); await reset(s.base); const t0 = performance.now();
      const ids = await Promise.all(Array.from({length: n}, async () => (await call(s.base, 'POST', '/v1/jobs', {inputTokens: 1})).id)), accepted = performance.now() - t0;
      // Asking costs the coordinator time too, so only the last ten are asked, every 20 ms. Then all are read.
      for (const id of ids.slice(-10)) await until(id, 60000, async () => over(await jobOf(s.base, id))); const took = performance.now() - t0;
      const jobs = []; for (const id of ids) jobs.push(await until(id, 60000, async () => { const j = await jobOf(s.base, id); return over(j) && j; }));
      rows.push({processes, places: 8 * processes, trial: t, position: i, done: jobs.filter(j => j.state === 'done').length, acceptedMs: round(accepted), tookMs: round(took), perSecond: round(1000 * n / took)}); console.log(rows.at(-1)); await s.stop();
    }
    return {rows, table: [1, 2, 4, 8].map(k => { const g = rows.filter(x => x.processes === k); return {processes: k, places: 8 * k, perSecond: round(mean(g.map(x => x.perSecond))), lowest: Math.min(...g.map(x => x.perSecond)), highest: Math.max(...g.map(x => x.perSecond)), done: g.reduce((a, x) => a + x.done, 0), requests: n * g.length}; })};
  },
  async routing(trials = 6) {
    const POOLS = {equal: [2, 2, 2, 2], unequal: [4, 2, 1, 1]}, LOADS = {light: 0.4, busy: 0.85, burst: null}, rules = ['round_robin', 'weighted_round_robin', 'least_outstanding', 'least_work', 'power_of_two'], rows = [];
    for (const [pn, speeds] of Object.entries(POOLS)) {
      const s = await pool({speeds}), power = speeds.reduce((a, b) => a + b, 0); let k = 0;
      for (let t = 0; t < trials; t++) for (const [ln, load] of Object.entries(LOADS)) {
        const r = rng(1000 + 10 * t + Object.keys(LOADS).indexOf(ln)), list = sizes(40, r), at = arrivals(list, r, {load, power}), turn = k++;
        for (let i = 0; i < rules.length; i++) { // every rule takes every place in turn
          const rule = rules[(i + turn) % rules.length]; await reset(s.base); await call(s.base, 'POST', '/v1/fleet/routing', {strategy: rule});
          rows.push({pool: pn, load: ln, trial: t, rule, position: i, ...summary(await play(s.base, list, at), list, power / speeds.length)});
        }
        sameWork(rows.slice(-5), `${pn} ${ln} ${t}`); console.log(pn, ln, t, rows.slice(-5).map(x => `${x.rule} ${x.firstMs}`).join(' | '));
      }
      await s.stop();
    }
    const table = []; for (const pn of Object.keys(POOLS)) for (const ln of Object.keys(LOADS)) { const of = rule => rows.filter(x => x.pool === pn && x.load === ln && x.rule === rule), base = of('round_robin');
      for (const rule of rules) { const g = of(rule), m = k => round(mean(g.map(x => x[k])), k === 'jain' ? 3 : 0), d = rule === 'round_robin' ? null : Object.fromEntries(['firstMs', 'longestMs', 'totalMs', 'makespanMs', 'jain'].map(k => { const v = diff(g, base, k); return [k, k === 'firstMs' ? {...v, conclusion: clear(v), strict: strictly(v)} : v]; }));
        table.push({pool: pn, load: ln, rule, firstMs: m('firstMs'), p90Ms: m('p90Ms'), longestMs: m('longestMs'), totalMs: m('totalMs'), makespanMs: m('makespanMs'), jain: m('jain'), done: g.reduce((a, x) => a + x.done, 0), requests: g.reduce((a, x) => a + x.requests, 0), versusRoundRobin: d}); } }
    return {pools: POOLS, loads: LOADS, rows, table};
  },
  async recovery(trials = 10) {
    const rows = [], r = rng(5), start = async s => { const id = (await call(s.base, 'POST', '/v1/jobs', {inputTokens: 16000})).id; return {id, j: await until('a start', 5000, async () => { const j = await jobOf(s.base, id); return j.assignment && j; }, 5)}; };
    for (const kind of ['kill', 'freeze']) for (let t = 0; t < trials; t++) { // a fresh pool every time: a worker that has died often is given a rest
      const s = await pool({speeds: [0.5, 0.5]}); const {id, j} = await start(s), victim = j.assignment.worker; await wait(200 + 1000 * r()); const t0 = performance.now();
      await s.launcher.act(kind, {workerId: victim, ...(kind === 'freeze' ? {ms: 12000} : {})});
      const noticed = await until('the loss to be noticed', 20000, async () => (await fleetOf(s.base)).workers.find(w => w.workerId === victim)?.state === 'unreachable', 10) && performance.now() - t0;
      const again = await until('the second attempt', 20000, async () => { const x = await jobOf(s.base, id); return x.attempts === 2 && x.assignment?.worker !== victim && x.state !== 'queued' && x; }, 10) && performance.now() - t0;
      const end = await until('the end', 30000, async () => { const x = await jobOf(s.base, id); return over(x) && x; }); rows.push({kind, trial: t, noticedMs: round(noticed, 0), runningAgainMs: round(again, 0), state: end.state, attempts: end.attempts}); console.log(rows.at(-1));
      await s.stop();
    }
    for (let t = 0; t < trials; t++) {
      const s = await pool({speeds: [0.5, 0.5]}); const {id} = await start(s); await wait(200 + 1000 * r()); const t0 = performance.now(), crash = s.launcher.crashCoordinator({downMs: 0}); await wait(5);
      const answers = await until('an answer', 20000, () => call(s.base, 'GET', '/v1/state'), 5) && performance.now() - t0;
      const back = await until('both workers', 20000, async () => (await fleetOf(s.base)).workers.filter(w => ['ready', 'busy'].includes(w.state)).length === 2, 10) && performance.now() - t0;
      const again = await until('the request to run', 30000, async () => { const x = await jobOf(s.base, id); return ['running', 'streaming', 'done'].includes(x.state) && x; }, 10) && performance.now() - t0;
      const end = await until('the end', 40000, async () => { const x = await jobOf(s.base, id); return over(x) && x; }); await crash; await s.stop(); rows.push({kind: 'coordinator', trial: t, answersAgainMs: round(answers, 0), workersBackMs: round(back, 0), runningAgainMs: round(again, 0), state: end.state, attempts: end.attempts}); console.log(rows.at(-1));
    }
    const of = (k, f) => rows.filter(x => x.kind === k).map(x => x[f]), five = a => ({median: round(quantile(a, 0.5), 0), lowest: Math.min(...a), highest: Math.max(...a)});
    return {note: 'The pause of 0.5 s that the launcher normally makes before it starts the coordinator again was set to 0 here.', rows, kill: {noticed: five(of('kill', 'noticedMs')), runningAgain: five(of('kill', 'runningAgainMs'))}, freeze: {noticed: five(of('freeze', 'noticedMs')), runningAgain: five(of('freeze', 'runningAgainMs'))}, coordinator: {answersAgain: five(of('coordinator', 'answersAgainMs')), workersBack: five(of('coordinator', 'workersBackMs')), runningAgain: five(of('coordinator', 'runningAgainMs'))}, allDone: rows.every(x => x.state === 'done')};
  },
  async overload(trials = 5) {
    const WATCH = 45000, speeds = [2, 2, 2, 2], power = 8, rows = [], phase = (r, seconds, load) => { const list = [], at = []; let t = 0; while (t < seconds * 1000) { const [x] = sizes(1, r); list.push(x); at.push(t); t += serviceMs(x) / power / load * 2 * r(); } return {list, at}; };
    for (let t = 0; t < trials; t++) for (let i = 0; i < 3; i++) {
      const [name, policy, kill] = [['arrival order', 'fifo'], ['shortest first', 'short'], ['arrival order, one worker lost', 'fifo', true]][(i + t) % 3];
      const s = await pool({speeds}); await call(s.base, 'POST', '/v1/config', {policy}); const r = rng(500 + t), a = phase(r, 6, 0.5), b = phase(r, 5, 1.8), c = phase(r, WATCH / 1000, 0.5), list = [...a.list, ...b.list, ...c.list], at = [...a.at, ...b.at.map(x => x + 6000), ...c.at.map(x => x + 11000)], depth = [];
      const p = await play(s.base, list, at, {async during(t0) { if (kill) setTimeout(() => s.launcher.act('kill', {workerId: 'w2'}).catch(() => {}), t0 + 8000 - performance.now()); while (performance.now() < t0 + 11000 + WATCH) { const st = await call(s.base, 'GET', '/v1/state'); depth.push([Math.round(performance.now() - t0), st.queued.length]); await wait(50); } }});
      const end = 11000, empty = depth.find(([x, n]) => x > end && n === 0)?.[0] ?? null; rows.push({trial: t, setup: name, position: i, emptyAfterMs: empty === null ? null : empty - end, deepest: Math.max(...depth.map(d => d[1])), ...summary(p, list, 2), waitedOver3s: p.first.filter(x => x > 3000).length, depth: depth.filter((_, i) => i % 10 === 0)}); const {depth: _, byWorker, ...show} = rows.at(-1); console.log(show); await s.stop();
    }
    const of = n => rows.filter(x => x.setup === n), names = [...new Set(rows.map(x => x.setup))];
    return {rows, table: names.map(n => ({setup: n, ...Object.fromEntries(['emptyAfterMs', 'deepest', 'firstMs', 'longestMs', 'waitedOver3s', 'done', 'requests', 'secondAttempts'].map(k => [k, of(n).some(x => x[k] === null) ? null : round(mean(of(n).map(x => x[k])))]))})), against: Object.fromEntries(names.slice(1).map(n => [n, Object.fromEntries(['emptyAfterMs', 'firstMs', 'longestMs'].map(k => [k, diff(of(n), of(names[0]), k)]))]))};
  },
};

const name = process.argv[2], value = k => { const i = process.argv.indexOf('--' + k); return i < 0 ? undefined : process.argv[i + 1]; };
if (!Object.hasOwn(STUDIES, name)) throw new Error('which study? ' + Object.keys(STUDIES).join(', '));
const pauses = watchPauses(), began = performance.now(), out = await STUDIES[name](value('trials') ? Number(value('trials')) : undefined);
if (!quitting) {
  const code = createHash('sha256'); for (const f of ['fleet/agent.js', 'fleet/coordinator.js', 'fleet/fleet.js', 'fleet/protocol.js', 'fleet/registry.js', 'fleet/router.js', 'fleet/store.js', 'fleet/worker.mjs', 'fleet/measure.mjs', 'queue.js', 'gateway.js', 'mock-worker.js']) code.update(fs.readFileSync(new URL('../' + f, import.meta.url)));
  const report = {kind: 'synthetic workers, real processes', what: `Fleet study "${name}"`, warning: 'The workers wait instead of computing. This measures coordination on one laptop, not computing power.', environment: {at: new Date().toISOString(), cpu: os.cpus()[0].model, node: process.version, loadAverage: os.loadavg().map(x => round(x, 2)), longestPauseMs: pauses.longest(), codeSha256: code.digest('hex').slice(0, 16)}, tookSeconds: round((performance.now() - began) / 1000, 0), ...out};
  const {rows, ...rest} = out; console.log(JSON.stringify(rest, (k, v) => typeof v === 'number' ? round(v, 3) : v, 1));
  if (process.argv.includes('--save')) { fs.writeFileSync(new URL(`../research/results/fleet-${name}.json`, import.meta.url), JSON.stringify(report, null, 1) + '\n'); console.log(`saved research/results/fleet-${name}.json`); }
}
