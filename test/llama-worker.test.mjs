// The llama.cpp adapter on its own, and the code that starts and stops the model server, over real loopback sockets.
// SYNTHETIC SERVER (testing/fake-llama.mjs) and small stand-in scripts: no llama-server process and no model is involved.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {startFakeLlama} from '../testing/fake-llama.mjs';
import {alive} from '../testing/processes.mjs';
const require = createRequire(import.meta.url);
const {createLlamaWorker, refusedAs} = require('../llama-worker.js');
const {startLlamaServer, findModel} = require('../runtime/llama-server.js');
const {realWorker} = require('../serve.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const neverConnects = () => Object.assign(new net.Socket(), {connecting: true});
async function until(what, ok, ms = 4000) {
  for (const end = Date.now() + ms; !await ok(); await sleep(5)) if (Date.now() > end) assert.fail('timed out waiting for ' + what);
}
async function setup(t, server = {}, options = {}) {
  const fake = await startFakeLlama({tokenMs: 1, ...server});
  t.after(() => fake.close().catch(() => {}));
  return {fake, worker: createLlamaWorker({baseUrl: fake.url, ...options})};
}
function start(worker, job = {}) {
  const chunks = [], ac = new AbortController(), seen = {usage: null, progress: []};
  const done = worker.run({id: 'job-000001', inputTokens: 5, prompt: 'hi there', ...job},
    {signal: ac.signal, text: c => chunks.push(c), usage: u => { seen.usage = u; }, progress: p => seen.progress.push(p)})
    .then(() => null, x => x).then(e => ({code: e?.code ?? 'done', retryable: e?.retryable, message: e?.message ?? '', chunks, ...seen}));
  return {done, ac, chunks};
}
const run = (worker, job) => start(worker, job).done;
const closedPort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const {port} = s.address(); s.close(() => r(port)); }); });

test('a good answer: one upstream request, progress, usage, the settings asked for', async t => {
  const {fake, worker} = await setup(t);
  const r = await run(worker, {generation: {temperature: 0.5, seed: 7, stop: ['END']}, maxTokens: 50});
  assert.equal(r.code, 'done');
  assert.equal(r.chunks.join(''), Array.from({length: 12}, (_, i) => 'word' + (i + 1)).join(' '));
  assert.equal(r.usage.finishReason, 'stop');
  assert.equal(r.usage.outputTokens, 12);
  assert.ok(r.progress.length >= 2);
  assert.equal(fake.state.bodies.length, 1);
  const b = fake.state.bodies[0];
  assert.deepEqual([b.temperature, b.seed, b.stop, b.max_tokens, b.cache_prompt], [0.5, 7, ['END'], 50, false]);
});

test('every failure has its code, says whether a retry can help, and never repeats the prompt', async t => {
  const {fake, worker} = await setup(t);
  const cases = [
    ['FAULT:http-500', 'upstream_http_500', false], ['FAULT:not-json', 'bad_upstream_json', false],
    ['FAULT:refused-midway', 'upstream_error', false], ['FAULT:cut-early', 'upstream_read_failed', true],
    ['FAULT:crash', 'upstream_read_failed', false], // text was already shown
    ['FAULT:cut', 'truncated_stream', false],
  ];
  for (const [fault, code, retryable] of cases) {
    const r = await run(worker, {prompt: 'SECRETWORD ' + fault});
    assert.deepEqual([fault, r.code, r.retryable], [fault, code, retryable]);
    assert.ok(!r.message.includes('SECRETWORD'), fault);
  }
  await until('the server to be free', () => fake.state.active === 0);
  assert.equal(refusedAs(503, '{"error":{"message":"Loading model"}}'), 'model_loading');
  assert.equal(refusedAs(503, 'not json'), 'upstream_http_503');
});

test('empty, blank, split emoji, cut at maxTokens, too long for the context', async t => {
  const {worker} = await setup(t, {context: 200});
  const empty = await run(worker, {prompt: 'FAULT:empty'});
  assert.deepEqual([empty.code, empty.chunks.length, empty.usage.outputTokens, empty.usage.finishReason], ['done', 0, 0, 'stop']);
  const blank = await run(worker, {prompt: 'FAULT:blank'});
  assert.deepEqual([blank.code, blank.chunks.join('').trim(), blank.chunks.length], ['done', '', 12]);
  const emoji = await run(worker, {prompt: 'FAULT:split-utf8'});
  assert.equal(emoji.code, 'done');
  assert.ok(emoji.chunks.includes('🌍 '));
  assert.ok(!emoji.chunks.join('').includes('�'));
  const cut = await run(worker, {prompt: 'ANSWER:30', maxTokens: 4});
  assert.deepEqual([cut.code, cut.usage.finishReason, cut.usage.outputTokens], ['done', 'length', 4]);
  const long = await run(worker, {prompt: 'w '.repeat(300)});
  assert.deepEqual([long.code, long.retryable], ['context_exceeded', false]);
});

test('connect, first packet, stall and deadline limits each close the connection', async t => {
  const stuck = await setup(t, {}, {connect: neverConnects, connectTimeoutMs: 40});
  let r = await run(stuck.worker);
  assert.deepEqual([r.code, r.retryable], ['connect_timeout', true]);
  const {fake, worker} = await setup(t, {}, {firstTokenTimeoutMs: 60, stallTimeoutMs: 60});
  r = await run(worker, {prompt: 'FAULT:silent'});
  assert.deepEqual([r.code, r.retryable], ['first_token_timeout', true]);
  r = await run(worker, {prompt: 'FAULT:stall'});
  assert.deepEqual([r.code, r.retryable, r.progress.length], ['stall_timeout', true, 1]);
  r = await run(createLlamaWorker({baseUrl: fake.url, deadlineMs: 60}), {prompt: 'FAULT:stall'});
  assert.deepEqual([r.code, r.retryable], ['deadline', false]);
  await until('the server to see every connection close', () => fake.state.active === 0 && fake.state.closedEarly === 3);
});

test('abort while reading and while writing closes the upstream connection', async t => {
  const {fake, worker} = await setup(t, {tokenMs: 5});
  for (const [prompt, ready] of [['FAULT:stall', () => fake.state.active === 1], ['ANSWER:500', j => j.chunks.length > 1]]) {
    const before = fake.state.closedEarly, j = start(worker, {prompt});
    await until('the request to be under way', () => ready(j));
    j.ac.abort();
    assert.equal((await j.done).code, 'aborted');
    await until('the server to see it', () => fake.state.closedEarly === before + 1 && fake.state.active === 0);
  }
});

test('a stopped run ends only when the server has let go of it, and other answers do not delay that', async t => {
  const {fake, worker} = await setup(t, {slots: 2, readMsPerToken: 2, tokenMs: 5}), long = 'word '.repeat(170); // about 400 ms of reading
  const other = start(worker, {prompt: 'ANSWER:200 go on'}); await until('the other answer', () => other.chunks.length > 0);
  const a = start(worker, {prompt: long}); await until('both at work', () => fake.state.active === 2);
  await sleep(50); const t0 = performance.now(); a.ac.abort(); await until('the closed connection', () => fake.state.closedEarly === 1);
  assert.equal(fake.state.active, 2, 'the server still reads'); assert.equal((await a.done).code, 'aborted');
  assert.equal(fake.state.active, 1); assert(performance.now() - t0 > 200, 'it waited'); assert.equal(other.ac.signal.aborted, false);
  other.ac.abort(); await other.done;
});

test('a server that does not say how busy it is cannot be waited for, and a waiting run has a limit', async t => {
  const {fake, worker} = await setup(t, {readMsPerToken: 5}); fake.state.noMetrics = true;
  const a = start(worker, {prompt: 'word '.repeat(100)}); await until('reading', () => fake.state.active === 1); a.ac.abort(); await a.done; assert.equal(fake.state.active, 1);
  const two = await setup(t, {readMsPerToken: 5}, {releaseTimeoutMs: 60}), b = start(two.worker, {prompt: 'word '.repeat(100)});
  await until('reading', () => two.fake.state.active === 1); b.ac.abort(); await b.done; assert.equal(two.fake.state.active, 1);
});

test('an unknown kind of worker stops the start, it never becomes the mock', () => {
  const r = spawnSync(process.execPath, ['serve.js'], {cwd: path.join(import.meta.dirname, '..'), env: {...process.env, FIRSTTOKEN_WORKER: 'lama', FIRSTTOKEN_DB: 'off', FIRSTTOKEN_PORT: '0'}, encoding: 'utf8', timeout: 10000});
  assert.equal(r.status, 1); assert.match(r.stderr, /FIRSTTOKEN_WORKER=lama is not known/);
});

test('with more calls than slots the model server queues them itself; with no more it never does', async t => {
  const {fake, worker} = await setup(t, {slots: 2, tokenMs: 2});
  await Promise.all([run(worker), run(worker)]);
  assert.equal(fake.state.waitPeak, 0);
  await Promise.all([1, 2, 3, 4, 5].map(() => run(worker)));
  assert.equal(fake.state.waitPeak, 3);
});

test('a wrong model name is refused even before anything has asked what is loaded', async t => {
  const {fake, worker} = await setup(t);
  const r = await run(worker, {model: 'some-other-model'});
  assert.deepEqual([r.code, r.retryable], ['model_not_found', false]);
  assert.equal(fake.state.bodies.length, 0);
  assert.equal((await run(worker, {model: 'fake-model'})).code, 'done');
});

test('counting tokens also learns the context size, so that too long a prompt can be refused', async t => {
  const {worker} = await setup(t, {context: 1000});
  assert.equal(await worker.countTokens('one two three'), 33);
  assert.equal(worker.roomFor(100), 892);
});

test('the slot count is still known while the model server is away', async t => {
  const {fake, worker} = await setup(t, {slots: 2});
  await worker.health();
  await fake.close();
  assert.equal((await worker.health({fresh: true})).reason, 'unreachable');
  assert.equal(worker.maxParallel, 2);
});

test('a server replaced between two health checks is described again', async t => {
  const {fake, worker} = await setup(t, {slots: 4, context: 4096});
  await worker.health();
  await fake.close();
  const next = await startFakeLlama({port: fake.port, slots: 1, context: 1024});
  t.after(() => next.close());
  await worker.health({fresh: true});
  assert.deepEqual([worker.maxParallel, worker.info.contextPerSlot], [1, 1024]);
});

test('an unusable model server is an error at start-up, never a mock worker', async () => {
  const url = 'http://127.0.0.1:' + await closedPort();
  await assert.rejects(realWorker({workers: 1, timeoutMs: 1000}, {FIRSTTOKEN_LLAMA_URL: url}), /cannot be used \(unreachable\)/);
});

/* ---------- runtime/llama-server.js, with stand-in scripts for the program ---------- */

function standIn(t, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'firsttoken-standin-'));
  const bin = path.join(dir, 'stand-in'), pidFile = bin + '.pid';
  fs.writeFileSync(bin, `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n` +
    `const port = Number(process.argv[process.argv.indexOf('--port') + 1]);\n` +
    `const serve = status => require('http').createServer((q, s) => { s.writeHead(status, {connection: 'close'}); s.end('{}'); }).listen(port, '127.0.0.1');\n${body}\n`, {mode: 0o755});
  const pid = () => { try { return Number(fs.readFileSync(pidFile, 'utf8')) || null; } catch { return null; } };
  t.after(() => { if (pid() && alive(pid())) process.kill(pid(), 'SIGKILL'); fs.rmSync(dir, {recursive: true, force: true}); });
  return {dir, bin, pid};
}
const options = bin => ({model: '/nowhere/m.gguf', bin, readyTimeoutMs: 5000});

test('a missing program, or one that cannot be run, says so', async t => {
  await assert.rejects(startLlamaServer(options('/nowhere/llama-server')), {code: 'server_failed', message: /is not installed/});
  const s = standIn(t, '');
  fs.chmodSync(s.bin, 0o644);
  await assert.rejects(startLlamaServer(options(s.bin)), {code: 'server_failed', message: /could not be started \(EACCES\)/});
});

test('a server that stops while loading reports its last words', async t => {
  const s = standIn(t, "process.stderr.write('first\\nout of memory\\n', () => process.exit(3));");
  await assert.rejects(startLlamaServer(options(s.bin)), {code: 'server_failed', message: /\(3\): out of memory$/});
});

test('a server that never becomes ready is stopped', async t => {
  const s = standIn(t, 'serve(503);');
  const e = await startLlamaServer({...options(s.bin), readyTimeoutMs: 400}).then(() => assert.fail('it must not count as started'), e => e);
  assert.equal(e.code, 'load_timeout');
  // The number comes from the one that started it: on a busy machine the stand-in can be stopped before it has written its own.
  assert.ok(s.pid() === null || s.pid() === e.pid, 'it is the process that was started');
  assert.ok(e.ended.signal === 'SIGTERM' || e.ended.signal === 'SIGKILL', 'its parent has seen it end'); // the system reports this only after the end
  assert.equal(alive(e.pid), false, 'no process is left');
});

test('stop() kills a server that ignores SIGTERM, and leaves no listeners behind', async t => {
  const s = standIn(t, "process.on('SIGTERM', () => {}); serve(200);");
  const count = () => ['exit', 'SIGINT', 'SIGTERM', 'SIGHUP'].map(e => process.listenerCount(e));
  const before = count(), server = await startLlamaServer(options(s.bin));
  const gone = await server.stop(100);
  assert.equal(gone.signal, 'SIGKILL');
  assert.ok(!alive(server.pid));
  assert.deepEqual(count(), before);
});

// A separate process that uses runtime/llama-server.js, so that it can be sent signals.
function host(t, s, after = '') {
  const file = path.join(s.dir, 'host.js');
  fs.writeFileSync(file, `const {startLlamaServer} = require(${JSON.stringify(require.resolve('../runtime/llama-server.js'))});
startLlamaServer(${JSON.stringify({...options(s.bin), readyTimeoutMs: 20000})}).then(server => { ${after} });`);
  const child = spawn(process.execPath, [file], {detached: true, stdio: ['ignore', 'pipe', 'inherit']});
  const out = {child, text: '', gone: false};
  child.stdout.on('data', d => { out.text += d; });
  child.on('exit', () => { out.gone = true; });
  t.after(() => { if (!out.gone) child.kill('SIGKILL'); });
  return out;
}

test('a signal that ends the gateway while the model loads takes the model server with it', async t => {
  for (const signal of ['SIGTERM', 'SIGINT']) {
    const s = standIn(t, 'serve(503);'), h = host(t, s);
    await until('the stand-in to start', () => s.pid());
    h.child.kill(signal);
    await until('the host to end', () => h.gone);
    assert.equal(h.child.signalCode, signal);
    await until('the model server to end', () => !alive(s.pid()), 1000);
  }
});

test('Ctrl-C reaches the gateway, not the model server, so that jobs already in can finish', async t => {
  const s = standIn(t, 'serve(200);');
  const h = host(t, s, "process.on('SIGINT', () => { console.log('draining'); setTimeout(() => server.stop().then(() => process.exit(0)), 300); }); console.log('ready');");
  await until('the host to be ready', () => h.text.includes('ready'));
  process.kill(-h.child.pid, 'SIGINT'); // what a terminal does: the whole process group
  await until('the gateway to hear it', () => h.text.includes('draining'));
  await sleep(100);
  assert.ok(alive(s.pid()), 'the model server is still there while the gateway drains');
  await until('the host to end', () => h.gone);
  await until('the model server to end', () => !alive(s.pid()), 1000);
});

test('the model file: the one named, or the only one in the folder', t => {
  const {dir} = standIn(t, '');
  assert.throws(() => findModel(dir), {code: 'no_model'});
  assert.throws(() => findModel(dir, path.join(dir, 'absent.gguf')), {code: 'no_model'});
  fs.writeFileSync(path.join(dir, 'a.gguf'), '');
  assert.equal(findModel(dir), path.join(dir, 'a.gguf'));
  fs.writeFileSync(path.join(dir, 'b.gguf'), '');
  assert.throws(() => findModel(dir), {code: 'no_model'});
});
