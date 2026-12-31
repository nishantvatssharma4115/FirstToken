'use strict';
// Starts and stops the llama.cpp server that is already installed on this machine. Nothing is downloaded or installed here.
const {spawn} = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const {requestJson} = require('./upstream');

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => { const {port} = s.address(); s.close(() => resolve(port)); });
});
const fail = (code, message) => Object.assign(new Error(message), {code});

// The model file: the one named, or the only .gguf file in the folder.
function findModel(folder, file) {
  if (file) { if (!fs.existsSync(file)) throw fail('no_model', `there is no model file at ${file}`); return path.resolve(file); }
  let found = [];
  try { found = fs.readdirSync(folder).filter(f => f.endsWith('.gguf')).sort(); } catch { /* no folder yet */ }
  if (!found.length) throw fail('no_model', `no .gguf model in ${folder}. See docs/REAL_MODEL.md for the download command`);
  if (found.length > 1) throw fail('no_model', `several models in ${folder}; choose one with FIRSTTOKEN_LLAMA_MODEL`);
  return path.join(folder, found[0]);
}

// parallel: slots, each with its own `context` tokens. The options below keep the server from doing anything our own scheduler
// could not know about:
//   --no-kv-unified     one fixed share of memory per slot. With a shared pool the server may pause a request and redo it later
//   --cache-ram 0, --no-cache-prompt   no memory of earlier prompts, unless `cache` is on
//   --offline           never reach for the network
function serverArgs({model, port, parallel, context, cache}) {
  return ['--host', '127.0.0.1', '--port', String(port), '--model', model, '--alias', path.basename(model, '.gguf'), '--parallel', String(parallel),
    '--ctx-size', String(parallel * context), '--no-kv-unified', '--gpu-layers', '99', ...(cache ? [] : ['--cache-ram', '0', '--no-cache-prompt']),
    '--metrics', '--offline', '--no-ui', '--log-disable'];
}

// -> {url, pid, loadMs, args, exited: Promise, stop()}
async function startLlamaServer({model, parallel = 1, context = 4096, cache = false, bin = 'llama-server', port, readyTimeoutMs = 120000} = {}) {
  port ??= await freePort();
  const args = serverArgs({model, port, parallel, context, cache}), url = `http://127.0.0.1:${port}`, t0 = performance.now();
  const child = spawn(bin, args, {stdio: ['ignore', 'ignore', 'pipe']});
  let gone = null, tail = '';
  child.stderr.on('data', d => { tail = (tail + d).slice(-2000); });
  const exited = new Promise(resolve => { child.once('error', e => resolve(gone = {code: null, error: e.code})); child.once('exit', (code, signal) => resolve(gone ??= {code, signal})); });
  const kill = () => { if (!gone) child.kill('SIGKILL'); };
  process.once('exit', kill); // never leave a model in memory behind
  async function stop(graceMs = 5000) {
    process.off('exit', kill);
    if (gone) return gone;
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), graceMs);
    await exited; clearTimeout(timer);
    return gone;
  }
  for (const end = t0 + readyTimeoutMs; ;) {
    if (gone) { process.off('exit', kill); throw fail('server_failed', gone.error === 'ENOENT' ? `${bin} is not installed` : `the model server stopped while loading (${gone.signal ?? gone.code}): ${tail.trim().split('\n').pop()}`); }
    const r = await requestJson(url, '/health', {timeoutMs: 1000}).catch(() => null);
    if (r?.status === 200) break;
    if (performance.now() > end) { await stop(); throw fail('load_timeout', `the model did not load within ${readyTimeoutMs / 1000} s`); }
    await new Promise(r => setTimeout(r, 25));
  }
  return {url, pid: child.pid, loadMs: performance.now() - t0, args, exited, stop};
}
module.exports = {startLlamaServer, findModel, serverArgs};
