// A real model behind real worker processes: one llama-server, one coordinator, two worker processes. Needs the model (docs/REAL_MODEL.md).
// Each part says what should happen, acts, and compares. No prompt and no answer is saved. A check that it works, not a measurement of speed.
//   node fleet/real-check.mjs [--save]
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
const {startLlamaServer, findModel} = createRequire(import.meta.url)('../runtime/llama-server.js');

const root = fileURLToPath(new URL('..', import.meta.url)), wait = ms => new Promise(r => setTimeout(r, ms)), SLOTS = 4;
const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const {port} = s.address(); s.close(() => r(port)); }); });
async function until(what, ms, ask) { const end = performance.now() + ms; for (;;) { let v = null; try { v = await ask(); } catch { /* not there yet */ } if (v) return v; if (performance.now() > end) throw new Error(`waited ${ms / 1000} s for ${what}`); await wait(20); } }
const prompts = fs.readFileSync(path.join(root, 'workloads/development.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
const model = findModel(path.join(root, '.firsttoken', 'models')); if (!model) throw new Error('no model file');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'firsttoken-real-fleet-')), children = [], results = [];
const [port, fleetPort, modelPort] = [await freePort(), await freePort(), await freePort()], base = `http://127.0.0.1:${port}`;
const env = {...process.env, FIRSTTOKEN_PORT: String(port), FIRSTTOKEN_FLEET_PORT: String(fleetPort), FIRSTTOKEN_FLEET_URL: `http://127.0.0.1:${fleetPort}`, FIRSTTOKEN_FLEET_TOKEN: randomBytes(32).toString('hex'), FIRSTTOKEN_FLEET_DB: path.join(dir, 'fleet.sqlite'), FIRSTTOKEN_DB: 'off', FIRSTTOKEN_WORKERS: String(SLOTS)};
const start = (...args) => { const c = spawn(process.execPath, args, {cwd: root, env, stdio: 'ignore'}); c.over = new Promise(r => c.once('exit', r)); children.push(c); return c; };
const end = async (c, signal = 'SIGTERM') => { if (c.exitCode === null && c.signalCode === null) { c.kill(signal); const hard = setTimeout(() => c.kill('SIGKILL'), 12000); await c.over; clearTimeout(hard); } };
const call = async (method, p, body) => { const r = await fetch(base + p, {method, headers: body ? {'content-type': 'application/json'} : {}, body: body && JSON.stringify(body), signal: AbortSignal.timeout(20000)}), j = await r.json(); if (!r.ok) throw new Error(`${p}: ${r.status} ${j.error}`); return j; };
const job = id => call('GET', '/v1/jobs/' + id), over = id => until(id, 120000, async () => { const j = await job(id); return ['done', 'failed', 'cancelled'].includes(j.state) && j; });
const send = (prompt, maxTokens) => call('POST', '/v1/jobs', {prompt, maxTokens}).then(j => j.id), worker = (id, server) => start('fleet/worker.mjs', '--kind', 'llama', '--id', id, '--url', server.url);
const workers = n => until(`${n} ready workers`, 30000, async () => (await call('GET', '/v1/fleet')).workers.filter(w => w.state === 'ready').length >= n);
const expect = (what, ok, seen) => { results.push({what, ok: !!ok, seen}); console.log(`${ok ? 'As expected' : 'DIFFERENT  '}  ${what}: ${seen}`); };
// The pieces of an answer have numbers. This counts those that are missing or came twice.
async function pieces(id) { const text = await (await fetch(`${base}/v1/jobs/${id}/stream`, {signal: AbortSignal.timeout(20000)})).text(), n = [...text.matchAll(/^event: text\ndata: (.*)$/gm)].map(m => JSON.parse(m[1]).i); return {count: n.length, clean: n.every((v, i) => v === i)}; }

let server = null, most = 0, watch = null, waited = 0;
async function stopAll() { clearInterval(watch); for (const c of children) if (c === children[0]) await end(c); await Promise.all(children.slice(1).map(c => end(c))); await server?.stop(); fs.rmSync(dir, {recursive: true, force: true}); }
for (const s of ['SIGINT', 'SIGTERM']) process.once(s, () => stopAll().then(() => process.exit(1)));
try {
  server = await startLlamaServer({model, parallel: SLOTS, context: 4096, port: modelPort});
  watch = setInterval(async () => { try { const t = await (await fetch(server.url + '/metrics')).text(), get = k => Number(new RegExp(`^llamacpp:${k} (\\d+)`, 'm').exec(t)?.[1] ?? 0); most = Math.max(most, get('requests_processing')); waited = Math.max(waited, get('requests_deferred')); } catch { /* ending */ } }, 100);
  start('serve.js', '--fleet', '--real'); await until('the coordinator', 20000, () => call('GET', '/v1/state'));
  const procs = {m1: worker('m1', server), m2: worker('m2', server)}; await workers(2);

  console.log('\n1. Twelve real prompts at once. Expected: all finished, both processes used, never more than 4 at once in the model server.');
  const ids = await Promise.all(prompts.slice(0, 12).map(p => send(p.prompt, 48))), jobs = []; for (const id of ids) jobs.push(await over(id));
  const by = jobs.reduce((a, j) => ({...a, [j.assignment.worker]: (a[j.assignment.worker] ?? 0) + 1}), {}), runs = []; for (const id of ids) runs.push(await pieces(id));
  expect('all finished on the first attempt', jobs.every(j => j.state === 'done' && j.attempts === 1), `${jobs.filter(j => j.state === 'done').length} of 12`);
  expect('the answers are complete and nothing came twice', runs.every(r => r.clean && r.count > 0), `${runs.filter(r => r.clean).length} of 12`);
  expect('both processes worked', Object.keys(by).length === 2, JSON.stringify(by));
  expect('at most 4 at once in the model server, nobody waited inside it', most <= SLOTS && waited === 0, `most ${most}, waiting ${waited}`);

  console.log('\n2. A process is killed while the model reads a long prompt. Expected: the other one answers, 2 attempts.');
  const long = prompts.map(p => p.prompt).sort((a, b) => b.length - a.length)[0], a = await send(long, 32);
  const v1 = (await until('the start', 10000, async () => { const j = await job(a); return j.state === 'running' && j.assignment && j; })).assignment.worker; await wait(300);
  const before = await job(a); const t1 = performance.now(); await end(procs[v1], 'SIGKILL'); const done = await over(a), p2 = await pieces(a);
  expect('no text had been shown when it was killed', before.firstTextMs === null, before.state);
  expect('another process finished it', done.state === 'done' && done.attempts === 2 && done.assignment.worker !== v1, `${done.state}, ${done.attempts} attempts, ${v1} then ${done.assignment.worker}, ${((performance.now() - t1) / 1000).toFixed(1)} s after the kill`);
  expect('its answer is complete and nothing came twice', p2.clean && p2.count > 0, `${p2.count} pieces`);

  console.log('\n3. A process is killed while it writes. Expected: the request fails with its reason and is not run again.');
  procs.m3 = worker('m3', server); await workers(2);
  const b = await send('Write a long story about a lighthouse keeper, at least four hundred words.', 400);
  const v2 = (await until('the first text', 20000, async () => { const j = await job(b); return j.state === 'streaming' && j; })).assignment.worker; await end(procs[v2], 'SIGKILL');
  const cut = await over(b); expect('failed, one attempt', cut.state === 'failed' && cut.error === 'interrupted_after_output' && cut.attempts === 1, `${cut.state}, ${cut.error}, ${cut.attempts} attempt`);
  const last = await over(await send(prompts[0].prompt, 32)); expect('the next request is served by who is left', last.state === 'done' && last.assignment.worker !== v2, `${last.state} by ${last.assignment.worker}`);
  const stored = ['', '-wal'].map(x => { try { return fs.readFileSync(path.join(dir, 'fleet.sqlite' + x)).toString('latin1'); } catch { return ''; } }).join('');
  expect('no prompt is in the store', !stored.includes('lighthouse') && !stored.includes(long.slice(20, 60)), 'searched for two of them');
} finally { await stopAll(); }
const left = children.filter(c => c.exitCode === null && c.signalCode === null).length; expect('no process is left', left === 0, String(left));
const ok = results.every(r => r.ok); console.log(ok ? '\nEverything happened as expected.' : '\nSOMETHING WAS DIFFERENT.');
if (process.argv.includes('--save')) fs.writeFileSync(path.join(root, 'research/results/fleet-real-check.json'), JSON.stringify({kind: 'real model, real worker processes, one laptop', what: 'A check that it works, not a measurement of speed', at: new Date().toISOString(), model: path.basename(model), slots: SLOTS, ok, results}, null, 1) + '\n');
process.exit(ok ? 0 : 1);
