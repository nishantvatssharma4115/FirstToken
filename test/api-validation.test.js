'use strict';
// Input validation for the public job API (POST/GET/DELETE /jobs, /health). Real loopback sockets;
// skipped (not failed) if the sandbox forbids binding. Invalid requests must never create a job.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {createGateway, configFromEnv} = require('../gateway');
const {healthCheck} = require('../serve');

async function canListen() {
  const s = http.createServer();
  return new Promise(res => { s.once('error', () => res(false)); s.listen(0, '127.0.0.1', () => s.close(() => res(true))); });
}

function raw(port, {method = 'GET', path = '/', headers = {}, body} = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, method, path, headers}, res => {
      const parts = [];
      res.on('data', c => parts.push(c));
      res.on('end', () => {
        const text = Buffer.concat(parts).toString('utf8');
        let json; try { json = JSON.parse(text); } catch { /* not json */ }
        resolve({status: res.statusCode, text, json});
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
const postJobs = (port, body, headers) => raw(port, {method: 'POST', path: '/jobs', headers, body: typeof body === 'string' ? body : JSON.stringify(body)});

async function withGateway(t, fn) {
  if (!(await canListen())) { t.skip('sockets unavailable; HTTP validation tests skipped'); return; }
  const gw = createGateway({port: 0});
  const port = await gw.listen();
  try { await fn({gw, port}); } finally { await gw.close(); }
}

test('POST /jobs rejects bad sizes with 400 and creates no job', async t => {
  await withGateway(t, async ({gw, port}) => {
    const bad = [
      [{}, 'invalid_size'],
      [{prompt: 'hi', inputTokens: 5}, 'invalid_size'],
      [{inputTokens: 0}, 'invalid_inputTokens'],
      [{inputTokens: -3}, 'invalid_inputTokens'],
      [{inputTokens: 1.5}, 'invalid_inputTokens'],
      [{inputTokens: '5'}, 'invalid_inputTokens'],
      [{inputTokens: null}, 'invalid_inputTokens'],
      [{inputTokens: 1e6 + 1}, 'invalid_inputTokens'],
      [{prompt: ''}, 'invalid_prompt'],
      [{prompt: 42}, 'invalid_prompt'],
      [{prompt: ['a']}, 'invalid_prompt'],
      [{prompt: 'x'.repeat(200001)}, 'invalid_prompt'],
    ];
    for (const [body, code] of bad) {
      const r = await postJobs(port, body);
      assert.equal(r.status, 400, JSON.stringify(body).slice(0, 60));
      assert.equal(r.json.error, code, JSON.stringify(body).slice(0, 60));
    }
    assert.equal(gw.queue.counts.jobs, 0);
  });
});

test('POST /jobs rejects malformed bodies', async t => {
  await withGateway(t, async ({gw, port}) => {
    for (const body of ['{', 'not json', '[]', '[1]', '"str"', '42', 'null', 'true']) {
      const r = await postJobs(port, body);
      assert.equal(r.status, 400, body);
      assert.equal(r.json.error, 'bad_json', body);
    }
    const big = await postJobs(port, JSON.stringify({prompt: 'x'.repeat(300 * 1024)}));
    assert.equal(big.status, 413);
    assert.equal(big.json.error, 'too_large');
    assert.equal(gw.queue.counts.jobs, 0);
  });
});

test('valid declared and prompt jobs are accepted; error bodies never echo the prompt', async t => {
  await withGateway(t, async ({port}) => {
    const a = await postJobs(port, {inputTokens: 120});
    assert.equal(a.status, 202);
    assert.match(a.json.id, /^job-\d{6}$/);
    const b = await postJobs(port, {prompt: 'x'.repeat(200000)}); // exactly at the limit
    assert.equal(b.status, 202);
    const secret = 'SECRET-PROMPT-TEXT';
    const c = await postJobs(port, {prompt: secret, inputTokens: 3});
    assert.equal(c.status, 400);
    assert.ok(!c.text.includes(secret));
  });
});

test('GET/DELETE /jobs/:id validate the id shape and existence', async t => {
  await withGateway(t, async ({port}) => {
    for (const id of ['job-1', 'job-abc123', 'JOB-000001', '..%2f..', 'job-0000011']) {
      for (const method of ['GET', 'DELETE']) {
        const r = await raw(port, {method, path: '/jobs/' + id});
        // Malformed ids match no job route; the gateway answers 405 for unknown /jobs/* paths (404 elsewhere).
        assert.ok([404, 405].includes(r.status), method + ' ' + id + ' -> ' + r.status);
        assert.ok(r.json && r.json.error, 'structured error');
      }
    }
    const missing = await raw(port, {path: '/jobs/job-999999'});
    assert.equal(missing.status, 404); assert.equal(missing.json.error, 'not_found');
    const del = await raw(port, {method: 'DELETE', path: '/jobs/job-999999'});
    assert.equal(del.status, 404); assert.equal(del.json.error, 'not_found');
  });
});

test('wrong methods, foreign Host and cross-origin writes are refused', async t => {
  await withGateway(t, async ({gw, port}) => {
    assert.equal((await raw(port, {method: 'PUT', path: '/jobs'})).status, 405);
    assert.equal((await raw(port, {method: 'POST', path: '/health', body: '{}'})).status, 405);
    const host = await raw(port, {path: '/health', headers: {host: 'evil.example'}});
    assert.equal(host.status, 403); assert.equal(host.json.error, 'bad_host');
    const origin = await postJobs(port, {inputTokens: 5}, {origin: 'http://evil.example'});
    assert.equal(origin.status, 403); assert.equal(origin.json.error, 'bad_origin');
    assert.equal(gw.queue.counts.jobs, 0);
  });
});

test('a full queue returns 429 queue_full', async t => {
  if (!(await canListen())) return t.skip('sockets unavailable');
  const gw = createGateway({port: 0, maxQueue: 0});
  const port = await gw.listen();
  try {
    const first = await postJobs(port, {inputTokens: 5}); // takes the only worker
    assert.equal(first.status, 202);
    const second = await postJobs(port, {inputTokens: 5});
    assert.equal(second.status, 429); assert.equal(second.json.error, 'queue_full');
  } finally { await gw.close(); }
});

test('configFromEnv rejects invalid ports and keeps loopback defaults', () => {
  assert.equal(configFromEnv({}).port, 8787);
  for (const v of ['abc', '-1', '65536', '1.5']) assert.throws(() => configFromEnv({FIRSTTOKEN_PORT: v}), /FIRSTTOKEN_PORT/, v);
  assert.equal(require('../gateway').HOST, '127.0.0.1');
});

test('healthCheck reports ok against a running gateway and fails cleanly otherwise', async t => {
  if (!(await canListen())) return t.skip('sockets unavailable');
  const gw = createGateway({port: 0});
  const port = await gw.listen();
  try {
    const ok = await healthCheck(port);
    assert.equal(ok.ok, true);
  } finally { await gw.close(); }
  const down = await healthCheck(port, {timeoutMs: 500}); // closed now
  assert.equal(down.ok, false);
  assert.ok(down.reason);
  assert.equal((await healthCheck('abc')).ok, false);
});
