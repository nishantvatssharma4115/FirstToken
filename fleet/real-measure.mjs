// What does a worker process of its own cost when the work is real? One model server with four places, and three ways to reach it:
//   alone   the gateway itself, four places                      one   one worker process with four places            two   two worker processes with two places each
// The same prompts in the same order, everybody at once, arrival order. The order of the setups changes from trial to trial. The places and the graphics chip are
// the same in all three, so this measures the cost of coordination. It cannot show more speed from more hardware, because there is no more hardware.
//   node fleet/real-measure.mjs [--trials N]      finished trials are kept, run it again to continue (plan: 6 trials)
//   node fleet/real-measure.mjs --report          writes research/results/fleet-real.json
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn, execFileSync} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {startModel, startSystem, runOnce, onlyOne, trialJournal, listening, freePort, makeTrial} from '../real/run.mjs';
import {deal} from '../real/length-trials.mjs';
import {pairedInterval, unevenTrials} from '../real/analyze.mjs';
import {environment, powerState, batteryLow, watchPauses, createSampler} from '../real/system.mjs';
import {mean, median, round, save, sleep} from '../real/client.mjs';

const here = p => fileURLToPath(new URL('../' + p, import.meta.url)), FILE = here('real/data/fleet-real.jsonl');
const ORDER = [['alone', 'one', 'two'], ['two', 'alone', 'one'], ['one', 'two', 'alone'], ['two', 'one', 'alone'], ['alone', 'two', 'one'], ['one', 'alone', 'two']]; // every setup twice in every place
const PLAN = {name: 'fleet-real', trials: 6, count: 24, split: 'train', limit: 256, slots: 4, seed: 4101, policy: 'fifo', pattern: 'burst', setups: {alone: null, one: [4], two: [2, 2]}};
const planHash = createHash('sha256').update(JSON.stringify(PLAN)).digest('hex').slice(0, 12);
// At most `limit` tokens for everybody, sent within half a second in a fixed order.
const trialOf = k => deal(PLAN)[k].map((row, i) => ({at: i * 500 / PLAN.count, row: {id: row.id, prompt: row.prompt, maxTokens: PLAN.limit}}));
const cpuOf = pids => execFileSync('ps', ['-o', 'rss=,time=', '-p', pids.join(',')], {encoding: 'utf8'}).trim().split('\n').reduce((s, l) => { const [, rss, m, sec] = /(\d+)\s+(?:\d+:)?(\d+):([\d.]+)/.exec(l); return {rssMB: s.rssMB + rss / 1024, cpuMs: s.cpuMs + 1000 * (60 * m + +sec)}; }, {rssMB: 0, cpuMs: 0});

async function startFleet(places, shared) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'firsttoken-real-measure-')), children = [], port = await freePort(), fleetPort = await freePort();
  const env = {...process.env, FIRSTTOKEN_PORT: String(port), FIRSTTOKEN_FLEET_PORT: String(fleetPort), FIRSTTOKEN_FLEET_URL: `http://127.0.0.1:${fleetPort}`, FIRSTTOKEN_FLEET_TOKEN: randomBytes(32).toString('hex'), FIRSTTOKEN_FLEET_DB: path.join(dir, 'fleet.sqlite'), FIRSTTOKEN_DB: 'off',
    FIRSTTOKEN_WORKERS: String(PLAN.slots), FIRSTTOKEN_TIMEOUT_MS: '180000', FIRSTTOKEN_MAX_QUEUE: '500', FIRSTTOKEN_RETRIES: '0'};
  const start = (...args) => { const c = spawn(process.execPath, args, {cwd: here('.'), env, stdio: ['ignore', 'ignore', 'inherit'], detached: true}); c.over = new Promise(r => c.once('exit', r)); children.push(c); return c; };
  const end = async c => { if (c.exitCode === null && c.signalCode === null) { c.kill('SIGTERM'); const hard = setTimeout(() => c.kill('SIGKILL'), 12000); await c.over; clearTimeout(hard); } };
  const kill = () => children.forEach(c => c.kill('SIGKILL')); process.once('exit', kill);
  const stop = async () => { await end(children[0]); await Promise.all(children.slice(1).map(end)); process.off('exit', kill); fs.rmSync(dir, {recursive: true, force: true}); };
  try {
    start('serve.js', '--fleet', '--real'); for (let n = 0; !await listening(port); n++) { if (n > 200) throw new Error('the coordinator did not start'); await sleep(50); }
    places.forEach((n, i) => start('fleet/worker.mjs', '--kind', 'llama', '--id', 'm' + (i + 1), '--places', String(n), '--url', shared.server.url));
    for (let n = 0; ; n++) { const f = await (await fetch(`http://127.0.0.1:${port}/v1/fleet`)).json(); if (f.workers.filter(w => w.state === 'ready').length === places.length) break; if (n > 300) throw new Error('the workers did not register'); await sleep(50); }
  } catch (e) { await stop(); throw e; }
  return {port, pids: children.map(c => c.pid), stop, left: () => children.filter(c => c.exitCode === null && c.signalCode === null).length};
}

async function measure(limit) {
  const letGo = onlyOne(here('.firsttoken/measuring')), journal = trialJournal(FILE), lost = journal.setAside(); if (lost) console.log(`${lost} runs of a trial that was cut off are set aside`);
  const old = fs.existsSync(FILE) ? fs.readFileSync(FILE, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []; if (old.some(o => o.planHash !== planHash)) throw new Error('the file was made with another plan');
  const todo = Array.from({length: PLAN.trials}, (_, k) => k).filter(k => !old.some(o => o.trial === k)).slice(0, limit); console.log(`${PLAN.trials - Array.from({length: PLAN.trials}, (_, k) => k).filter(k => !old.some(o => o.trial === k)).length} of ${PLAN.trials} trials done, ${todo.length} to do now`);
  if (!todo.length) return letGo();
  const power = await powerState(); if (power.lowPowerMode) throw new Error('Low Power Mode is on, and the machine is several times slower then');
  const shared = await startModel(PLAN.slots), pauses = watchPauses(), sampler = createSampler({pid: shared.server.pid}).start(), env = await environment({server: shared.server, model: shared.model}), awake = spawn('caffeinate', ['-i', '-w', String(process.pid)], {stdio: 'ignore'}); awake.on('error', () => {}); awake.unref();
  let stop = false, sys = null; for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => { stop = true; console.log('stopping after this run'); });
  try {
    for (const k of todo) {
      if (stop) break; let n = 0, slept = 0;
      for (const setup of ORDER[k]) {
        if (stop || await batteryLow()) { stop = true; console.log('Stopping here (asked to, or the battery is below 20%). Run the same command to continue.'); break; }
        const places = PLAN.setups[setup], workers = places ? undefined : PLAN.slots; sys = places ? await startFleet(places, shared) : await startSystem({slots: PLAN.slots, workers: PLAN.slots, shared});
        await runOnce({port: sys.port, trial: makeTrial({workload: 'smoke', seed: 1, pattern: 'burst'}).slice(0, 6), policy: 'fifo', workers});
        pauses.longest(); const before = cpuOf(sys.pids), startedAt = new Date().toISOString().slice(0, 19), {begin, end, rows} = await runOnce({port: sys.port, trial: trialOf(k), policy: PLAN.policy, workers}), after = cpuOf(sys.pids);
        slept = pauses.longest(); await sys.stop(); sys = null; const now = await powerState();
        journal.add({key: `${k}/${setup}`, planHash, condition: 'burst', trial: k, policy: setup, position: ORDER[k].indexOf(setup), ...now, ...(slept ? {sleptMs: slept} : {}), startedAt, tookMs: round(end - begin, 0), own: {rssMB: round(after.rssMB, 0), cpuMs: round(after.cpuMs - before.cpuMs, 0)}, machine: sampler.between(begin, end), environment: env, requests: rows.map(({predicted, low, high, ...r}) => r)});
        n++; const free = sampler.between(begin, end).memoryFreeMin; console.log(`trial ${k} ${setup.padEnd(6)} ${((end - begin) / 1000).toFixed(0)} s, finished ${rows.filter(r => r.state === 'done').length} of ${rows.length}, free memory ${free}%`);
        if (slept || now.lowPowerMode) { slept ||= 1; stop = now.lowPowerMode; break; } if (free !== null && free < 8) { stop = true; console.log('Memory is almost used up. Stopping here.'); }
      }
      if (n === 3 && !slept) journal.keep(); else journal.setAside();
    }
  } finally { await sys?.stop(); journal.setAside(); sampler.stop(); pauses.stop(); awake.kill(); await shared.server.stop(); letGo(); }
}

function report() {
  const runs = fs.readFileSync(FILE, 'utf8').trim().split('\n').map(l => JSON.parse(l)), trials = [...new Set(runs.map(r => r.trial))], at = (t, s) => runs.find(r => r.trial === t && r.policy === s), setups = Object.keys(PLAN.setups);
  const M = {firstMs: r => r.requests.every(q => Number.isFinite(q.clientFirst)) ? mean(r.requests.map(q => q.clientFirst)) : NaN, firstOfTheFirstFourMs: r => mean(r.requests.filter(q => q.order <= 4).map(q => q.clientFirst)), worstMs: r => Math.max(...r.requests.map(q => q.clientFirst)), finishAllMs: r => r.tookMs, writeMsPerToken: r => median(r.requests.filter(q => q.answerTokens > 20).map(q => q.writeMs / q.answerTokens)), answerTokens: r => r.requests.reduce((s, q) => s + q.answerTokens, 0), ownCpuMsPerRequest: r => r.own.cpuMs / r.requests.length, ownMemoryMB: r => r.own.rssMB, finished: r => r.requests.filter(q => q.state === 'done').length};
  const silent = runs.flatMap(r => r.requests.filter(q => q.state !== 'done' || !Number.isFinite(q.clientFirst)).map(q => `${r.key} ${q.id} ${q.state}`)); if (silent.length) throw new Error('requests without an answer, so the means are not comparable: ' + silent.join(', '));
  const table = Object.fromEntries(setups.map(s => [s, Object.fromEntries(Object.entries(M).map(([k, f]) => [k, round(mean(trials.map(t => f(at(t, s)))), 1)]))]));
  const compare = (a, b) => Object.fromEntries(['firstMs', 'worstMs', 'finishAllMs'].map(k => { const base = mean(trials.map(t => M[k](at(t, b)))), i = pairedInterval(trials.map(t => M[k](at(t, a)) - M[k](at(t, b)))), edge = 0.05 * base; return [k, {difference: round(i.difference, 0), low: round(i.low, 0), high: round(i.high, 0), percent: round(100 * i.difference / base, 1), verdict: i.low > -edge && i.high < edge ? 'practically equal' : i.high < 0 ? 'sooner' : i.low > 0 ? 'later' : 'undecided'}]; }));
  const same = (a, b) => { let n = 0, s = 0; for (const t of trials) at(t, a).requests.forEach((q, i) => { n++; s += q.answer === at(t, b).requests[i].answer; }); return round(s / n, 3); };
  const out = {kind: 'real model, real worker processes, one laptop', what: 'What a worker process of its own costs. One model server with four places in every setup, so no setup has more hardware than another', plan: PLAN, planHash, trials: trials.length, requests: runs.reduce((s, r) => s + r.requests.length, 0), power: [...new Set(runs.map(r => r.power))], environment: runs[0].environment,
    setups: table, comparisons: {'one worker process against the gateway alone': compare('one', 'alone'), 'two worker processes against one': compare('two', 'one'), 'two worker processes against the gateway alone': compare('two', 'alone')}, sameAnswers: {one: same('one', 'alone'), two: same('two', 'alone')}, uneven: unevenTrials(runs),
    perTrial: trials.map(t => ({trial: t, order: ORDER[t], power: at(t, 'alone').power, ...Object.fromEntries(setups.map(s => [s, {firstMs: round(M.firstMs(at(t, s)), 0), finishAllMs: at(t, s).tookMs}]))})), split: {two: runs.filter(r => r.policy === 'two').map(r => Object.values(r.requests.reduce((a, q) => ({...a, [q.worker]: (a[q.worker] ?? 0) + 1}), {})))}};
  console.table(table); for (const [k, v] of Object.entries(out.comparisons)) console.log(k, JSON.stringify(v)); console.log(out.uneven, out.sameAnswers, out.power); save('fleet-real', out);
}
if (process.argv.includes('--report')) report(); else { const i = process.argv.indexOf('--trials'); await measure(i > 0 ? Number(process.argv[i + 1]) : Infinity); process.exit(0); }
