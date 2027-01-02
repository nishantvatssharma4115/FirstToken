// The whole thing: launcher, coordinator and workers as separate processes, used through the public API like any client would.
// Numbers in the names are the scenarios of SESSION_02_DECISIONS.md. Times are short, so a lease ends after 1.5 s instead of 6.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync, readdirSync, readFileSync, rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {fileURLToPath} from 'node:url';
import {createLauncher} from '../fleet/launcher.mjs';
import {DEMOS, runDemo} from '../fleet/demos.mjs';
import {startFakeLlama} from '../testing/fake-llama.mjs';
import {alive, notedProcesses} from '../testing/processes.mjs';
const require = createRequire(import.meta.url);
const {createGateway} = require('../gateway.js'), {createCoordinator} = require('../fleet/coordinator.js'), {createAgent} = require('../fleet/agent.js');

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const times = {heartbeatMs: 150, suspectMs: 500, selfStopMs: 1100, leaseMs: 1500, startMs: 800, marginMs: 300, requestMs: 400, pauseMs: 1000, pingMs: 150};
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(what, ask, ms = 15000) {
  for (const end = performance.now() + ms; performance.now() < end;) { const v = await Promise.resolve().then(ask).catch(() => null); if (v) return v; await wait(25); }
  assert.fail('waited too long for: ' + what);
}
const api = (base, method, p, body, headers = {}) => fetch(base + p, {method, headers: {...(body ? {'content-type': 'application/json'} : {}), ...headers}, body: body && JSON.stringify(body), signal: AbortSignal.timeout(5000)})
  .then(async r => ({status: r.status, headers: r.headers, body: r.headers.get('content-type')?.includes('json') ? await r.json() : await r.text()}));
const final = j => ['done', 'failed', 'cancelled'].includes(j?.state);
function client(l) {
  const ask = (...a) => api(l.url, ...a);
  return {ask, job: async id => (await ask('GET', '/v1/jobs/' + id)).body, fleet: async () => (await ask('GET', '/v1/fleet')).body,
    post: async (body, headers) => { const r = await ask('POST', '/v1/jobs', body, headers); assert.equal(r.status, 202, JSON.stringify(r.body)); return r.body.id; },
    end: id => until(id + ' to end', async () => { const j = (await ask('GET', '/v1/jobs/' + id)).body; return final(j) && j; }, 20000),
    ready: n => until(n + ' ready workers', async () => (await ask('GET', '/v1/fleet')).body.workers.filter(w => w.state === 'ready').length >= n)};
}
const quiet = {port: 0, fleetPort: 0, quiet: true, log() {}, times};
async function system(options, use) {
  const l = createLauncher({...quiet, ...options});
  try { await l.start(); await use(l, client(l)); } finally { await l.stop(); }
  assert.equal(l.alive, 0, 'every process has ended');
}
const temp = () => mkdtempSync(path.join(tmpdir(), 'firsttoken-system-'));

test('17, 19, 20: the coordinator is killed with work running, waiting and private; a repeated key finds the same job', {timeout: 60000}, () =>
  system({workers: 2, speeds: [0.5, 0.5]}, async (l, c) => {
    await c.ready(2);
    const ids = []; for (let i = 0; i < 4; i++) ids.push(await c.post({inputTokens: 3000}, {'idempotency-key': 'size-' + i}));
    const body = {prompt: 'MARKER-private-text '.repeat(50)}, secret = await c.post(body, {'idempotency-key': 'secret'});
    await until('two running', async () => (await c.fleet()).workers.filter(w => w.active).length === 2);
    await l.crashCoordinator({downMs: 200});
    assert.equal(await c.post({inputTokens: 3000}, {'idempotency-key': 'size-0'}), ids[0]);
    assert.equal(await c.post(body, {'idempotency-key': 'secret'}), secret);
    assert.equal((await c.ask('POST', '/v1/jobs', {inputTokens: 9}, {'idempotency-key': 'size-0'})).status, 409);
    const jobs = []; for (const id of ids) jobs.push(await c.end(id));
    assert.deepEqual(jobs.map(j => j.state), ['done', 'done', 'done', 'done']);
    assert.deepEqual(jobs.map(j => j.attempts).sort(), [1, 1, 2, 2]);
    const s = await c.end(secret); assert.deepEqual([s.state, s.error], ['failed', 'resubmit_required']);
    const f = await c.fleet(); assert.equal(f.epoch, 2); assert.deepEqual([f.recovery.restored, f.recovery.resubmit, f.recovery.interrupted], [4, 1, 0]);
    // The attempts of both lives, in the order in which they were written down. That the second
    // waits until the first has really ended is tested with exact moments in fleet-processes and fleet-queue.
    for (const j of jobs.filter(x => x.attempts === 2)) {
      const log = (await c.ask('GET', '/v1/fleet/history?after=0')).body.events.filter(e => e.job === j.id).map(e => e.type);
      assert.deepEqual(log.filter(t => ['assigned', 'recovered', 'done'].includes(t)), ['assigned', 'recovered', 'assigned', 'done']);
    }
  }));

test('18: killed after text was shown: the job fails with its reason, and its stream ends at once for whoever asks later', {timeout: 40000}, () =>
  system({workers: 1, speeds: [0.1]}, async (l, c) => {
    await c.ready(1);
    const id = await c.post({inputTokens: 50});
    await until('text', async () => (await c.job(id)).state === 'streaming');
    await l.crashCoordinator({downMs: 100});
    const j = await c.end(id); assert.deepEqual([j.state, j.error, j.attempts], ['failed', 'interrupted_after_output', 1]);
    const text = (await c.ask('GET', `/v1/jobs/${id}/stream`)).body; assert.match(text, /event: end\ndata: .*interrupted_after_output/);
    assert.equal((await c.ask('DELETE', '/v1/jobs/' + id)).status, 409);
  }));

test('22: a second coordinator on the same file refuses to start, the first does not notice', {timeout: 40000}, async () => {
  const dir = temp();
  try {
    await system({workers: 1, db: path.join(dir, 'a.sqlite')}, async (l, c) => {
      await c.ready(1);
      const p = spawn(process.execPath, ['serve.js', '--fleet'], {cwd: root, env: {...process.env, FIRSTTOKEN_PORT: '0', FIRSTTOKEN_FLEET_PORT: '0', FIRSTTOKEN_FLEET_DB: path.join(dir, 'a.sqlite'), FIRSTTOKEN_FLEET_TOKEN: 'x'.repeat(64), FIRSTTOKEN_DB: 'off'}});
      let said = ''; p.stderr.on('data', d => { said += d; });
      assert.equal(await new Promise(r => p.on('exit', r)), 1); assert.match(said, /in_use_by_another_coordinator/);
      assert.equal((await c.end(await c.post({inputTokens: 10}))).state, 'done');
    });
  } finally { rmSync(dir, {recursive: true}); }
});

test('23: requests for a model without a free worker wait in the order of the rule, and the queue limit holds', {timeout: 40000}, () =>
  system({workers: 2, models: ['a', 'b'], speeds: [1, 0.2], env: {FIRSTTOKEN_MAX_QUEUE: '3', FIRSTTOKEN_POLICY: 'short'}}, async (l, c) => {
    await c.ready(2);
    const first = await c.post({inputTokens: 400, model: 'b'});
    await until('b busy', async () => (await c.job(first)).state !== 'queued');
    const long = await c.post({inputTokens: 900, model: 'b'}), short = await c.post({inputTokens: 100, model: 'b'}), mid = await c.post({inputTokens: 500, model: 'b'});
    assert.equal((await c.job(long)).waitingFor, 'workers_for_model_busy');
    const no = await c.ask('POST', '/v1/jobs', {inputTokens: 10, model: 'b'}); assert.equal(no.status, 429); assert.ok(Number(no.headers.get('retry-after')) >= 1);
    assert.equal((await c.end(await c.post({inputTokens: 10, model: 'a'}))).state, 'done', 'the free worker still takes what it can do');
    assert.equal((await c.ask('POST', '/v1/jobs', {inputTokens: 10, model: 'c'})).body.error, 'unknown_model');
    const jobs = []; for (const id of [short, mid, long]) jobs.push(await c.end(id));
    assert.deepEqual(jobs.map(j => j.startOrder).slice().sort((x, y) => x - y), jobs.map(j => j.startOrder));
  }));

test('25: a clean stop keeps waiting jobs, and the next start finishes them', {timeout: 40000}, async () => {
  const dir = temp(), db = path.join(dir, 'b.sqlite');
  try {
    let ids = [];
    await system({workers: 0, db}, async (l, c) => { for (let i = 0; i < 3; i++) ids.push(await c.post({inputTokens: 20 + i})); assert.equal((await c.job(ids[0])).waitingFor, 'no_worker'); assert.equal((await c.ask('GET', '/v1/ready')).status, 503); });
    await system({workers: 1, db}, async (l, c) => { for (const id of ids) assert.equal((await c.end(id)).state, 'done'); });
  } finally { rmSync(dir, {recursive: true}); }
});

test('21: the disk fails at the final write: nothing is announced, the coordinator gives up, and the store decides after the restart', {timeout: 30000}, async () => {
  const dir = temp(), file = path.join(dir, 'c.sqlite'), token = 'f'.repeat(64), {DatabaseSync} = require('node:sqlite');
  let fail = false, fatal = null, gw, agent;
  const open = f => { const db = new DatabaseSync(f), prepare = db.prepare.bind(db);
    db.prepare = sql => { const s = prepare(sql); if (!/SET state = \?, attempt = NULL, starts/.test(sql)) return s;
      return {run: (...a) => { if (fail) throw Object.assign(new Error('database or disk is full'), {code: 'ERR_SQLITE_ERROR', errcode: 13}); return s.run(...a); }}; };
    return db; };
  const make = () => createGateway({port: 0, fleet: createCoordinator({file, port: 0, token, times, open}), onFatal: e => { fatal = e; }});
  const startAgent = g => createAgent({url: 'http://127.0.0.1:' + g.fleetPort, token, workerId: 'w1', incarnation: '1'.repeat(32), places: 1, models: ['m'], backend: {id: 's', places: 1}, kind: 'synthetic',
    adapter: {run: async (job, ctx) => { ctx.text('only once '); await wait(50); ctx.usage({outputTokens: 2}); }}, times, log() {}, onFatal() {}});
  try {
    gw = make(); let base = 'http://127.0.0.1:' + await gw.listen(); agent = startAgent(gw); await agent.start();
    await until('ready', async () => (await api(base, 'GET', '/v1/fleet')).body.workers[0]?.state === 'ready');
    const events = []; gw.queue.subscribe(e => events.push(e.type));
    fail = true;
    const id = (await api(base, 'POST', '/v1/jobs', {inputTokens: 5})).body.id, stream = api(base, 'GET', `/v1/jobs/${id}/stream`);
    await until('the fatal stop', () => fatal);
    assert.match((await stream).body, /event: end\ndata: .*"state":"open".*store_unavailable/);
    assert.ok(!events.includes('completion') && !events.includes('job_error'), events.join());
    assert.equal((await api(base, 'POST', '/v1/jobs', {inputTokens: 5})).status, 503);
    await agent.stop({graceMs: 0}); await gw.close(); fail = false;
    gw = make(); base = 'http://127.0.0.1:' + await gw.listen();
    const j = (await api(base, 'GET', '/v1/jobs/' + id)).body; assert.deepEqual([j.state, j.error], ['failed', 'interrupted_after_output']);
  } finally { await agent?.stop({graceMs: 0}); await gw?.close(); rmSync(dir, {recursive: true}); }
});

test('a real fleet: two llama workers on one model server share its places, prompts arrive, synthetic workers are refused', {timeout: 60000}, async () => {
  const llama = await startFakeLlama({slots: 2, answer: 30, tokenMs: 15}), dir = temp(), token = 'e'.repeat(64), children = [];
  const start = (args, env) => { const p = spawn(process.execPath, args, {cwd: root, env: {...process.env, FIRSTTOKEN_FLEET_TOKEN: token, ...env}}); p.said = ''; for (const o of [p.stdout, p.stderr]) o.on('data', d => { p.said += d; }); p.ended = new Promise(r => p.on('exit', r)); children.push(p); return p; };
  try {
    const s = start(['serve.js', '--fleet', '--real'], {FIRSTTOKEN_PORT: '0', FIRSTTOKEN_FLEET_PORT: '0', FIRSTTOKEN_FLEET_DB: path.join(dir, 'r.sqlite'), FIRSTTOKEN_DB: 'off', FIRSTTOKEN_FLEET_TIMES: JSON.stringify(times)});
    const [, fleetPort, base] = await until('the addresses', () => /connect to 127\.0\.0\.1:(\d+)[\s\S]*?(http:\/\/127\.0\.0\.1:\d+)/.exec(s.said)), env = {FIRSTTOKEN_FLEET_URL: 'http://127.0.0.1:' + fleetPort};
    for (const id of ['l1', 'l2']) start(['fleet/worker.mjs', '--kind', 'llama', '--id', id, '--places', '2', '--url', llama.url], env);
    const c = client({url: base}); await c.ready(2);
    assert.equal(await start(['fleet/worker.mjs', '--kind', 'synthetic', '--id', 'x'], env).ended, 1);
    const ids = []; for (let i = 0; i < 6; i++) ids.push(await c.post({prompt: `MARKER-private question number ${i}`, maxTokens: 40}));
    let most = 0; const done = Promise.all(ids.map(c.end)); let over = false; done.finally(() => { over = true; });
    while (!over) { const b = (await c.fleet()).backends; assert.equal(b.length, 1); most = Math.max(most, b[0].active + b[0].held); await wait(20); }
    for (const j of await done) assert.deepEqual([j.state, j.attempts], ['done', 1]);
    assert.equal(most, 2, 'four places in two processes, but the model server has two');
    for (const f of readdirSync(dir)) assert.ok(!readFileSync(path.join(dir, f)).includes('MARKER'), 'no prompt in ' + f);
    assert.ok(children.every(p => !p.said.includes('MARKER')), 'no prompt in any log');
  } finally { for (const p of children) p.kill('SIGTERM'); await Promise.all(children.map(p => p.ended)); await llama.close(); rmSync(dir, {recursive: true}); }
});

test('the API of the fleet: lab, routing, metrics without names, comparisons refused', {timeout: 40000}, () =>
  system({workers: 1, places: 2}, async (l, c) => {
    await c.ready(1);
    for (const [body, status, code] of [[{action: 'kill', workerId: 'w9'}, 404, 'unknown_worker'], [{action: 'explode'}, 400, 'invalid_request'], [{action: 'kill'}, 400, 'invalid_request'],
      [{action: 'kill', workerId: 'w1', pid: 1}, 400, 'unknown_field'], [{action: 'freeze', workerId: 'w1', ms: 1e9}, 400, 'invalid_request'], [{action: 'drain', workerId: 'w9'}, 404, 'unknown_worker']]) {
      const r = await c.ask('POST', '/v1/fleet/lab', body); assert.deepEqual([r.status, r.body.error], [status, code], JSON.stringify(body));
    }
    const added = (await c.ask('POST', '/v1/fleet/lab', {action: 'add', speed: 2})).body.workerId; await c.ready(2);
    await c.ask('POST', '/v1/fleet/lab', {action: 'drain', workerId: added});
    await until('draining', async () => (await c.fleet()).workers.find(w => w.workerId === added).state === 'draining');
    await c.ask('POST', '/v1/fleet/lab', {action: 'resume', workerId: added}); await c.ready(2);
    assert.equal((await c.ask('POST', '/v1/fleet/routing', {strategy: 'round_robin'})).body.routing, 'round_robin');
    assert.equal((await c.ask('POST', '/v1/fleet/routing', {strategy: 'best'})).status, 400);
    for (const [m, p, b] of [['POST', '/v1/experiments', {policies: ['fifo', 'short']}], ['POST', '/compare', {}], ['POST', '/v1/config', {workers: 3}]]) assert.equal((await c.ask(m, p, b)).body.error, 'not_in_fleet_mode', p);
    const id = await c.post({inputTokens: 30}); await c.end(id);
    const m = (await c.ask('GET', '/metrics')).body; assert.match(m, /firsttoken_fleet_processes\{state="ready"\} 2/); assert.match(m, /firsttoken_fleet_attempts_total\{outcome="done"\} 1/); assert.ok(!m.includes(id) && !/w1|w2/.test(m));
    const two = await Promise.all([l.crashCoordinator({downMs: 50}), l.crashCoordinator({downMs: 50})]); assert.equal(two.length, 2); assert.equal((await c.fleet()).epoch, 2, 'two requests at once are one crash');
  }));

test('the launcher is killed without warning: no process stays behind', {timeout: 40000}, async () => {
  const own = temp(), noted = notedProcesses(); // a killed launcher cannot clean up, and only its own folder may be removed here: other tests and demonstrations run at the same time
  const p = spawn(process.execPath, ['fleet/launcher.mjs', '--workers', '2', '--port', '0', '--fleet-port', '0'], {cwd: root, env: {...process.env, ...noted.env, FIRSTTOKEN_DB: 'off', TMPDIR: own}}); let said = ''; p.stdout.on('data', d => { said += d; }); p.stderr.resume();
  const ended = new Promise(r => p.on('exit', r)); let quiet = false; p.on('close', () => { quiet = true; });
  let children = [];
  try {
    const base = await until('the address', () => /(http:\/\/127\.0\.0\.1:\d+)\/app\/#\/fleet/.exec(said)?.[1]); await client({url: base}).ready(2);
    children = noted.list().filter(x => x.ppid === p.pid);
    assert.deepEqual(children.map(c => c.script).sort(), ['serve.js', 'worker.mjs', 'worker.mjs'], 'the launcher itself started these three');
    assert.ok(children.every(c => alive(c.pid)) && !quiet, 'and they are running');
  } finally { p.kill('SIGKILL'); await ended; }
  // Two kinds of evidence. The children write into the same pipe as the launcher, and the system closes it only when the last of them is gone.
  try { await until('the children to end', () => quiet && children.every(c => !alive(c.pid))); }
  finally { for (const c of children) if (alive(c.pid)) process.kill(c.pid, 'SIGKILL'); } // proven to be ours. Otherwise a failure would also hang on their pipe
  assert.equal(noted.list().length, 4, 'nobody started another process on the way');
  assert.equal(readdirSync(own).length, 1, 'its folder was made in the place that was given');
  rmSync(own, {recursive: true, force: true}); noted.remove();
});

for (const name of Object.keys(DEMOS)) test('demonstration: ' + DEMOS[name].title, {timeout: 60000}, async () => {
  const lines = []; await system({...DEMOS[name].system}, async l => { assert.ok(await runDemo(name, l, x => lines.push(x)), lines.join('\n')); });
});

test('the failure lab, which can end processes, is closed when the server can be reached from other computers', async () => {
  const {createApi} = require('../runtime/api-v1.js'), calls = [];
  const ask = async local => {
    const api = createApi({queue: {inspect() {}, state: () => ({})}, champion: {}, fleet: {lab: async b => { calls.push(b); return {ok: true}; }, store: {}}, local, root, startedAt: 0});
    const req = Object.assign(Readable.from([Buffer.from('{"action":"kill","workerId":"w1"}')]), {method: 'POST', headers: {'content-type': 'application/json'}}); let status = null;
    await api.handle(req, {setHeader() {}, writeHead(s) { status = s; }, end() {}}, '/v1/fleet/lab', new URLSearchParams()); return status;
  };
  await assert.rejects(ask(false), e => e.status === 403 && e.code === 'local_only'); assert.equal(calls.length, 0);
  assert.equal(await ask(true), 200); assert.equal(calls.length, 1);
});
