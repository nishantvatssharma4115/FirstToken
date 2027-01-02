// Runs a workload of real prompts through the whole system: this client -> HTTP -> gateway process -> llama-server -> streamed text back.
// The plan is a list of runs. Every finished run is appended to a file at once, so an interrupted experiment continues where it stopped.
//
//   node real/run.mjs --plan real/plans/NAME.json [--limit N]     --limit: do at most N more runs now
//
// Nothing the model writes is stored: only times, counts, and a hash of each answer (to see whether two runs got the same answer).
import {createRequire} from 'node:module';
import {parseArgs} from 'node:util';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import {createSampler, environment, powerState, batteryLow, watchPauses} from './system.mjs';
import {sleep, rng, shuffle, readWorkload, round, mean, median} from './client.mjs';
const require = createRequire(import.meta.url);
const {startLlamaServer, findModel} = require('../runtime/llama-server.js');
const here = p => fileURLToPath(new URL('../' + p, import.meta.url));

// One trial: which prompts, and when each is sent. The same seed gives the same trial whatever the rule is.
//   Prompts are drawn in equal numbers from the four shapes (short or long prompt, short or long expected answer). Only this client knows
//   the shape; the gateway is never told.
//   Gaps are exponential, as for people who do not know of each other, and then stretched so that the work requested, estimated from the
//   calibration, is `load` times what the machine can do until the last arrival. Without that, 24 random gaps can miss the stated load
//   by a third. `burst`: everything arrives within half a second.
export function makeTrial({workload, count, seed, load, estimate, pattern = 'poisson', workers = 1}) {
  const r = rng(seed), all = shuffle(readWorkload(workload), r), rows = [];
  if (!count || count >= all.length) rows.push(...all);
  else { const shapes = ['SS', 'SL', 'LS', 'LL'].map(s => all.filter(x => x.shape === s)); for (let i = 0; rows.length < count; i++) rows.push(shapes[i % 4][Math.floor(i / 4)]); }
  const order = shuffle(rows, r), gaps = order.map(() => -Math.log(1 - r())), total = gaps.slice(0, -1).reduce((a, b) => a + b, 0);
  const span = pattern === 'burst' ? 500 : order.reduce((s, row) => s + estimate(row), 0) / workers / load; let t = 0;
  return order.map((row, k) => { const at = t; t += pattern === 'burst' ? span / order.length : span * gaps[k] / total; return {at, row}; });
}
// Work a prompt means for this machine, fixed before the comparison: size by characters, answer length by the calibration mean of its shape.
export function estimator(cal) {
  const a = cal.alone, shared = cal.workers > 1 ? cal.shared.meanServiceMs / a.meanServiceMs : 1;
  return row => shared * (a.overheadMs + a.readMsPerToken * (row.prompt.length / 4 + 30) + a.writeMsPerToken * Math.min(row.maxTokens, cal.answers.byShape[row.shape]));
}

const agent = new http.Agent({keepAlive: true, maxSockets: 200});
function call(port, method, path, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, method, path, agent, headers: body ? {'content-type': 'application/json'} : {}}, res => {
      let s = ''; res.setEncoding('utf8'); res.on('data', d => { s += d; }); res.on('end', () => resolve({status: res.statusCode, json: s ? JSON.parse(s) : null})); });
    req.on('error', reject); req.end(body && JSON.stringify(body));
  });
}
// Follow one answer as a user's browser would. Times on this process's own clock.
function follow(port, id, seen) {
  return new Promise((resolve, reject) => {
    http.get({host: '127.0.0.1', port, path: `/v1/jobs/${id}/stream`, agent}, res => {
      let buf = ''; res.setEncoding('utf8');
      res.on('data', d => {
        buf += d; let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const type = /^event: (.*)$/m.exec(block)?.[1], data = /^data: (.*)$/m.exec(block)?.[1];
          if (type && data) seen(type, JSON.parse(data));
        }
      });
      res.on('end', resolve); res.on('error', reject);
    }).on('error', reject);
  });
}

export async function runOnce({port, trial, policy, params = {}, workers, dropLate = false, deadlineMs}) {
  await call(port, 'POST', '/v1/reset'); // free the slots of a previous run first
  for (;;) { const r = await call(port, 'POST', '/v1/config', {policy, params, workers, dropLate}); if (r.status === 200) break; if (r.status !== 409) throw new Error('config: ' + JSON.stringify(r.json)); await sleep(100); }
  for (;;) { const s = (await call(port, 'GET', '/v1/state')).json; if (s.workers.every(w => w.state === 'idle') && !s.queued.length) break; await sleep(50); } // a stopped call may still be ending
  const begin = performance.now() + 50, rows = [];
  await Promise.all(trial.map(async ({at, row}, i) => {
    await sleep(Math.max(0, begin + at - performance.now()));
    const sent = performance.now(), out = rows[i] = {id: row.id, at: round(sent - begin, 1), state: 'refused'}, hash = createHash('sha256');
    const r = await call(port, 'POST', '/v1/jobs', {prompt: row.prompt, maxTokens: row.maxTokens, ...(deadlineMs ? {deadlineMs} : {})}); // nothing else about the prompt is sent
    if (r.status !== 202) { out.error = r.json?.error ?? r.status; return; }
    out.job = r.json.id;
    await follow(port, out.job, (type, d) => {
      if (type === 'text') { hash.update(d.text); if (d.text.trim()) { out.clientFirst ??= performance.now() - sent; out.clientLast = performance.now() - sent; } }
      else if (type === 'end') { out.clientEnd = performance.now() - sent; out.state = d.state; out.error = d.error ?? undefined; }
    });
    out.answer = hash.digest('hex').slice(0, 12);
  }));
  const end = performance.now();
  for (const out of rows) {
    if (!out.job) continue;
    const {json: j} = await call(port, 'GET', '/v1/jobs/' + out.job), t = j.timing, e = j.engine ?? {};
    Object.assign(out, {order: j.startOrder, promptTokens: j.inputTokens, readTokens: e.promptTokens, cached: e.cachedTokens, answerTokens: e.outputTokens, finish: e.finishReason, passed: j.bypassed, worker: j.worker,
      wait: t.dispatched, packet: j.firstPacketMs, reading: t.reading, first: j.firstTextMs, last: t.generated, released: t.released, received: t.received, readMs: e.promptEvalMs, writeMs: e.evalMs, ...(j.predictedBy ? {predicted: j.predictedOutput, low: j.predictedLow, high: j.predictedHigh, predictedBy: j.predictedBy} : {})});
    for (const k of Object.keys(out)) if (typeof out[k] === 'number') out[k] = round(out[k], 2);
    delete out.job;
  }
  return {begin, end, rows};
}

export const listening = port => new Promise(resolve => { const s = net.connect(port, '127.0.0.1', () => { s.destroy(); resolve(true); }).on('error', () => resolve(false)); });
export const freePort = () => new Promise(resolve => { const s = net.createServer().listen(0, '127.0.0.1', () => { const {port} = s.address(); s.close(() => resolve(port)); }); });

// Model server and gateway, each in its own process, as when a person runs `node serve.js --real`.
// shared: a model server that is already running and belongs to the caller, who also stops it.
export const startModel = slots => { const model = findModel(here('.firsttoken/models'), process.env.FIRSTTOKEN_LLAMA_MODEL); return startLlamaServer({model, parallel: slots, context: 4096}).then(server => ({model, server})); };
export async function startSystem({slots, workers, rates, env = {}, shared = null}) {
  const {model, server} = shared ?? await startModel(slots);
  const port = await freePort(), gateway = spawn(process.execPath, [here('serve.js'), '--real'], {stdio: ['ignore', 'ignore', 'inherit'], detached: true, // Ctrl-C reaches only this program, which then ends the run in order
    env: {...process.env, FIRSTTOKEN_LLAMA_URL: server.url, FIRSTTOKEN_PORT: String(port), FIRSTTOKEN_DB: 'off', FIRSTTOKEN_WORKERS: String(workers), FIRSTTOKEN_TIMEOUT_MS: '180000', FIRSTTOKEN_MAX_QUEUE: '500', FIRSTTOKEN_RETRIES: '0', ...(rates ? {FIRSTTOKEN_LLAMA_RATES: `${rates.inputRate},${rates.outputRate}`} : {}), ...env}});
  const awake = spawn('caffeinate', ['-i', '-w', String(process.pid)], {stdio: 'ignore'}); awake.on('error', () => {}); awake.unref(); // only for as long as this runs. Without unref each would wait for the other to end
  const kill = () => gateway.kill('SIGKILL'); process.once('exit', kill);
  for (let n = 0; !await listening(port); n++) { if (n > 200 || gateway.exitCode !== null) { if (!shared) await server.stop(); throw new Error('the gateway did not start'); } await sleep(50); }
  return {port, server, model, pids: [gateway.pid], async stop() { awake.kill(); process.off('exit', kill); gateway.kill('SIGTERM'); await new Promise(r => gateway.exitCode !== null ? r() : gateway.once('exit', r)); if (!shared) await server.stop(); }};
}

// Every trial runs once under every rule. The order follows a Williams square: over four trials each rule is once first, second, third and
// fourth, and once directly after every other rule. So a machine that slowly changes favours nobody, if trials come in fours.
export const SQUARE = [[0, 1, 3, 2], [1, 2, 0, 3], [2, 3, 1, 0], [3, 0, 2, 1]];
export function schedule(plan) {
  return plan.conditions.flatMap((c, index) => Array.from({length: c.trials}, (_, k) => {
    const rules = SQUARE[(k + index) % 4].map(i => plan.policies[i]).filter(p => p && (!c.policies || c.policies.includes(p.name)));
    return rules.map((p, position) => ({key: `${c.id}/${k}/${p.name}`, condition: c.id, trial: k, seed: plan.seed + 1000 * index + k, policy: p, position}));
  })).flat().sort((a, b) => a.trial - b.trial); // one trial of every condition, then the next: stopping early leaves whole trials
}

// One measurement at a time on this machine's model: a second one would slow the first and spoil both. Returns the function that lets go.
export function onlyOne(file) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  for (let again = false; ; again = true) {
    try { fs.writeFileSync(file, String(process.pid), {flag: 'wx'}); break; } catch (e) { if (e.code !== 'EEXIST' || again) throw e; }
    const pid = Number(fs.readFileSync(file, 'utf8')); let alive = pid > 0;
    try { if (alive) process.kill(pid, 0); } catch (e) { alive = e.code === 'EPERM'; }
    if (alive) throw new Error(`another measurement is running (process ${pid})`);
    fs.rmSync(file, {force: true}); // its program ended without tidying up
  }
  const free = () => fs.rmSync(file, {force: true}); process.once('exit', free); return () => { process.off('exit', free); free(); };
}
// The runs of a trial that is not whole yet. Each one is on the disk as soon as it is finished, so a crash or an empty battery loses none.
export function trialJournal(file) {
  const open = file.replace('.jsonl', '.open.jsonl'), aside = file.replace('.jsonl', '.set-aside.jsonl');
  const move = to => { if (!fs.existsSync(open)) return 0; const text = fs.readFileSync(open, 'utf8'), whole = text.slice(0, text.lastIndexOf('\n') + 1); if (whole) fs.appendFileSync(to, whole); fs.rmSync(open); return whole.split('\n').length - 1; };
  return {add: record => fs.appendFileSync(open, JSON.stringify(record) + '\n'), keep: () => move(file), setAside: () => move(aside)};
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const {values: args} = parseArgs({options: {plan: {type: 'string'}, limit: {type: 'string'}}});
  const plan = JSON.parse(fs.readFileSync(args.plan, 'utf8')), file = here(`real/data/${plan.name}.jsonl`);
  fs.mkdirSync(here('real/data'), {recursive: true}); const letGo = onlyOne(here('.firsttoken/measuring')), journal = trialJournal(file), lost = journal.setAside();
  if (lost) console.log(`${lost} runs of a trial that was cut off are set aside; that trial starts again`);
  const planHash = createHash('sha256').update(JSON.stringify(plan)).digest('hex').slice(0, 12), corpus = JSON.parse(fs.readFileSync(here(plan.design === 'length' ? 'workloads/length/manifest.json' : 'workloads/manifest.json'), 'utf8'));
  const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
  if (old.some(o => o.planHash !== planHash)) throw new Error(`${file} was made with a different plan. Give the changed plan a new name.`);
  // A trial is only worth something whole, and in one session. A trial that was interrupted is done again from its beginning.
  const steps = schedule(plan), whole = s => steps.filter(x => x.condition === s.condition && x.trial === s.trial).every(x => old.some(o => o.key === x.key));
  const keep = old.filter(whole), broken = old.length - keep.length;
  if (broken) { fs.appendFileSync(file.replace('.jsonl', '.set-aside.jsonl'), old.filter(o => !whole(o)).map(o => JSON.stringify(o) + '\n').join('')); fs.writeFileSync(file, keep.map(o => JSON.stringify(o) + '\n').join('')); console.log(`${broken} runs of interrupted trials set aside; those trials start again`); }
  const cal = JSON.parse(fs.readFileSync(here('research/results/real-calibration.json'), 'utf8')), estimate = estimator(cal);
  if (cal.workers !== plan.workers && plan.workers > 1) throw new Error('the calibration was made for another number of workers');
  // plan.design 'length': the trials of the study of predicted work (length-trials.mjs), with a predictor that is named in the plan.
  const lengthTrial = plan.design === 'length' ? (await import('./length-trials.mjs')).lengthTrial : null;
  let todo = steps.filter(s => !whole(s));
  if (args.limit) { const last = todo[Number(args.limit) - 1]; if (last) todo = todo.slice(0, todo.findLastIndex(s => s.condition === last.condition && s.trial === last.trial) + 1); } // up to a whole trial
  console.log(`${plan.name}: ${keep.length} of ${steps.length} runs done, ${todo.length} to do now`);
  if (todo.length) {
    // Low Power Mode makes this machine several times slower, so a change ends the experiment. Mains or battery is only recorded, and
    // the analysis names it if it changed.
    const {lowPowerMode} = await powerState();
    if (lowPowerMode !== cal.environment.lowPowerMode) throw new Error('Low Power Mode is not as it was during calibration. Calibrate again.');
    const sys = await startSystem({slots: plan.slots, workers: plan.workers, rates: cal.rates, env: plan.lengthModel ? {FIRSTTOKEN_LENGTH_MODEL: plan.lengthModel} : {}}), sampler = createSampler({pid: sys.server.pid}).start(), pauses = watchPauses(), env = await environment({server: sys.server, model: sys.model}), session = Date.now().toString(36);
    let stop = false; process.on('SIGINT', () => { stop = true; console.log('stopping after this run'); }); for (const s of ['SIGTERM', 'SIGHUP']) process.on(s, () => { stop = true; });
    try {
      const rates = (await call(sys.port, 'GET', '/v1/models')).json.rates;
      if (rates?.inputRate !== cal.rates.inputRate) throw new Error('the gateway does not use the calibrated speeds, so rules that weigh them would decide wrongly');
      if (plan.lengthModel) { const p = (await call(sys.port, 'GET', '/v1/prediction')).json; if (p.estimator?.source !== 'registry' || p.estimator.id !== plan.lengthModel) throw new Error('the predictor of the plan is not in use: ' + (p.estimator?.reason ?? 'none')); }
      // Warm-up on development prompts, thrown away: the first requests after loading are not typical.
      await runOnce({port: sys.port, trial: makeTrial({workload: 'smoke', seed: 1, pattern: 'burst'}), policy: 'fifo', workers: plan.workers});
      const warmUp = () => runOnce({port: sys.port, trial: makeTrial({workload: 'smoke', seed: 1, pattern: 'burst'}), policy: 'fifo', workers: plan.workers});
      const trials = [...Map.groupBy(todo, s => s.condition + '/' + s.trial).values()];
      for (let n = 0; n < trials.length && !stop;) {
        let finished = 0, slept = 0;
        for (const s of trials[n]) {
          if (stop) break;
          const c = plan.conditions.find(x => x.id === s.condition), trial = lengthTrial ? lengthTrial({...c, split: plan.split, count: plan.count, seed: plan.seed, trial: s.trial, cal}) : makeTrial({...c, workload: plan.workload, count: c.count ?? plan.count, seed: s.seed, estimate, workers: plan.workers});
          pauses.longest(); const startedAt = new Date().toISOString().slice(0, 19);
          const {begin, end, rows} = await runOnce({port: sys.port, trial, policy: s.policy.policy, params: s.policy.params, dropLate: s.policy.dropLate, deadlineMs: plan.deadlineMs, workers: plan.workers});
          slept = pauses.longest();
          const prediction = plan.lengthModel ? (await call(sys.port, 'GET', '/v1/prediction')).json.live : null;
          const after = await powerState(); if (after.lowPowerMode !== lowPowerMode) { console.log('Low Power Mode was switched. This trial is set aside and the experiment stops here.'); stop = true; break; }
          const machine = Object.fromEntries(Object.entries(sampler.between(begin, end)).map(([k, v]) => [k, Array.isArray(v) ? v : round(v, 2)]));
          finished++; journal.add({key: s.key, planHash, condition: s.condition, trial: s.trial, seed: s.seed, policy: s.policy.name, position: s.position, session, ...after, ...(slept ? {sleptMs: slept} : {}), startedAt, tookMs: round(end - begin, 0), corpus: corpus.version, rates, environment: env, machine, ...(prediction ? {prediction} : {}), requests: rows});
          if (slept) break;
          if (await batteryLow()) { console.log('The battery is below 20% and the charger is not connected. Stopping here; run the same command to continue.'); stop = true; }
          const bad = rows.filter(x => x.state !== 'done').length; // no result of a rule is shown while the experiment runs
          console.log(`${s.key.padEnd(28)} ${((end - begin) / 1000).toFixed(0).padStart(4)} s${bad ? `  NOT DONE: ${bad}` : ''}  free memory ${machine.memoryFreeMin}%  writing ${round(median(rows.filter(x => x.answerTokens > 20).map(x => x.writeMs / x.answerTokens)), 1)} ms per token`);
          if (machine.memoryFreeMin !== null && machine.memoryFreeMin < 8) { console.log('Memory is almost used up. Stopping here to protect the machine; run the same command to continue.'); stop = true; }
        }
        // Only whole trials count. Everything else is kept in its own file, so that nothing disappears.
        if (!slept && finished === trials[n].length) { journal.keep(); n++; continue; }
        journal.setAside();
        if (slept && !stop) { console.log(`The computer slept for ${Math.round(slept / 1000)} s. This trial is set aside and starts again.`); await warmUp(); }
      }
    } finally { journal.setAside(); sampler.stop(); pauses.stop(); agent.destroy(); await sys.stop(); }
  }
  letGo();
}
