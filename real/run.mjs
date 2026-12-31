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
import {createSampler, environment, powerState} from './system.mjs';
import {sleep, rng, shuffle, readWorkload, round, mean, median} from './client.mjs';
const require = createRequire(import.meta.url);
const {startLlamaServer, findModel} = require('../runtime/llama-server.js');
const here = p => fileURLToPath(new URL('../' + p, import.meta.url));

// Poisson arrivals at `load` times what the machine can finish, for a random draw of prompts. The same seed gives the same prompts at
// the same moments whatever the rule is. `burst`: everything arrives within half a second, in the order drawn.
export function makeTrial({workload, count, seed, load, serviceMs, workers, pattern = 'poisson'}) {
  const r = rng(seed), rows = shuffle(readWorkload(workload), r).slice(0, count ?? Infinity); let t = 0;
  return rows.map(row => { const at = t; t += pattern === 'burst' ? 500 / rows.length : -Math.log(1 - r()) * serviceMs / workers / load; return {at, row}; });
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
      wait: t.dispatched, packet: j.firstPacketMs, reading: t.reading, first: j.firstTextMs, last: t.generated, released: t.released, received: t.received, readMs: e.promptEvalMs, writeMs: e.evalMs});
    for (const k of Object.keys(out)) if (typeof out[k] === 'number') out[k] = round(out[k], 2);
    delete out.job;
  }
  return {begin, end, rows};
}

const listening = port => new Promise(resolve => { const s = net.connect(port, '127.0.0.1', () => { s.destroy(); resolve(true); }).on('error', () => resolve(false)); });
const freePort = () => new Promise(resolve => { const s = net.createServer().listen(0, '127.0.0.1', () => { const {port} = s.address(); s.close(() => resolve(port)); }); });

// Model server and gateway, each in its own process, as when a person runs `node serve.js --real`.
export async function startSystem({slots, workers}) {
  const model = findModel(here('.firsttoken/models'), process.env.FIRSTTOKEN_LLAMA_MODEL), server = await startLlamaServer({model, parallel: slots, context: 4096});
  const port = await freePort(), gateway = spawn(process.execPath, [here('serve.js'), '--real'], {stdio: ['ignore', 'ignore', 'inherit'],
    env: {...process.env, FIRSTTOKEN_LLAMA_URL: server.url, FIRSTTOKEN_PORT: String(port), FIRSTTOKEN_DB: 'off', FIRSTTOKEN_WORKERS: String(workers), FIRSTTOKEN_TIMEOUT_MS: '180000', FIRSTTOKEN_MAX_QUEUE: '500', FIRSTTOKEN_RETRIES: '0'}});
  const kill = () => gateway.kill('SIGKILL'); process.once('exit', kill);
  for (let n = 0; !await listening(port); n++) { if (n > 200 || gateway.exitCode !== null) { await server.stop(); throw new Error('the gateway did not start'); } await sleep(50); }
  return {port, server, model, async stop() { process.off('exit', kill); gateway.kill('SIGTERM'); await new Promise(r => gateway.exitCode !== null ? r() : gateway.once('exit', r)); await server.stop(); }};
}

// Every trial runs once under every rule, in an order drawn for that trial, so that no rule always goes first.
export function schedule(plan) {
  return plan.conditions.flatMap(c => Array.from({length: c.trials}, (_, k) => {
    const seed = plan.seed + 1000 * (c.index ?? plan.conditions.indexOf(c)) + k;
    return shuffle(plan.policies, rng(seed ^ 0x5bd1e995)).map((p, position) => ({key: `${c.id}/${k}/${p.name}`, condition: c.id, trial: k, seed, policy: p, position}));
  })).sort((a, b) => a.trial - b.trial); // one trial of every condition, then the next: stopping early leaves whole trials
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const {values: args} = parseArgs({options: {plan: {type: 'string'}, limit: {type: 'string'}}});
  const plan = JSON.parse(fs.readFileSync(args.plan, 'utf8')), file = here(`real/data/${plan.name}.jsonl`);
  fs.mkdirSync(here('real/data'), {recursive: true});
  const planHash = createHash('sha256').update(JSON.stringify(plan)).digest('hex').slice(0, 12), corpus = JSON.parse(fs.readFileSync(here('workloads/manifest.json'), 'utf8'));
  const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
  if (old.some(o => o.planHash !== planHash)) throw new Error(`${file} was made with a different plan. Give the changed plan a new name.`);
  const todo = schedule(plan).filter(s => !old.some(o => o.key === s.key)).slice(0, args.limit ? Number(args.limit) : undefined);
  console.log(`${plan.name}: ${old.length} runs done, ${todo.length} to do now`);
  if (todo.length) {
    const sys = await startSystem({slots: plan.slots, workers: plan.workers}), sampler = createSampler({pid: sys.server.pid}).start(), env = await environment({server: sys.server, model: sys.model});
    let stop = false; process.on('SIGINT', () => { stop = true; console.log('stopping after this run'); }); process.on('SIGTERM', () => { stop = true; });
    try {
      // Warm-up on development prompts, thrown away: the first requests after loading are not typical.
      await runOnce({port: sys.port, trial: makeTrial({workload: 'smoke', count: 4, seed: 1, load: 2, serviceMs: 1000, workers: plan.workers}), policy: 'fifo', workers: plan.workers});
      for (const s of todo) {
        if (stop) break;
        const c = plan.conditions.find(x => x.id === s.condition), trial = makeTrial({...c, workload: plan.workload, count: c.count ?? plan.count, seed: s.seed, serviceMs: plan.serviceMs, workers: plan.workers});
        const {begin, end, rows} = await runOnce({port: sys.port, trial, policy: s.policy.policy, params: s.policy.params, dropLate: s.policy.dropLate, deadlineMs: plan.deadlineMs, workers: plan.workers});
        const machine = Object.fromEntries(Object.entries(sampler.between(begin, end)).map(([k, v]) => [k, Array.isArray(v) ? v : round(v, 2)]));
        fs.appendFileSync(file, JSON.stringify({key: s.key, planHash, condition: s.condition, trial: s.trial, seed: s.seed, policy: s.policy.name, position: s.position, ...await powerState(), startedAt: new Date().toISOString().slice(0, 19), tookMs: round(end - begin, 0), corpus: corpus.version, environment: env, machine, requests: rows}) + '\n');
        const f = rows.map(x => x.clientFirst).filter(Number.isFinite), bad = rows.filter(x => x.state !== 'done').length;
        console.log(`${s.key.padEnd(28)} ${((end - begin) / 1000).toFixed(0).padStart(4)} s  first text mean ${(mean(f) / 1000).toFixed(2)} median ${(median(f) / 1000).toFixed(2)} max ${(Math.max(...f) / 1000).toFixed(2)} s${bad ? `  NOT DONE: ${bad}` : ''}  free ${machine.memoryFreeMin}%`);
        if (machine.memoryFreeMin !== null && machine.memoryFreeMin < 8) { console.log('Memory is almost used up. Stopping here to protect the machine; run the same command to continue.'); break; }
      }
    } finally { sampler.stop(); agent.destroy(); await sys.stop(); }
  }
}
