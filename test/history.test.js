'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createHistory, replay, sanitize} = require('../history');
const {runComparison} = require('../compare');
const {createMockWorker} = require('../mock-worker');
const {createGateway} = require('../gateway');

const fast = () => createMockWorker({msPerInputToken: 0.005, chunkMs: 1});
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ft-hist-'));
const cmp = (extra = {}) => runComparison({worker: fast(), seed: 7, count: 5, policies: ['fifo', 'short'], ...extra});
const call = (gw, method, url, body) => new Promise(resolve => {
  const chunks = [];
  const req = {method, url, headers: {host: '127.0.0.1:1'}, on(ev, f) { if (ev === 'data' && body) setImmediate(() => f(Buffer.from(JSON.stringify(body)))); if (ev === 'end') setImmediate(() => setImmediate(f)); return this; }};
  const res = {headersSent: false, writeHead(s) { this.status = s; this.headersSent = true; }, end(b) { resolve({status: this.status, body: b ? JSON.parse(b) : null}); }, write() {}, destroy() {}};
  gw.handler(req, res);
});

test('disabled by default: nothing recorded, nothing written', async () => {
  const h = createHistory();
  assert.equal(h.enabled, false);
  assert.equal(h.record(await cmp(), fast()), null);
  assert.deepEqual(h.list(), []);
});

test('records survive a restart and sequence continues', async () => {
  const file = path.join(tmp(), 'h.json');
  const a = createHistory({file});
  const r1 = a.record(await cmp(), fast());
  assert.equal(r1.id, 'run-000001');
  assert.equal(r1.model, 'mock-worker');
  assert.equal(r1.mock, true);
  const b = createHistory({file}); // "restart"
  assert.equal(b.list().length, 1);
  assert.deepEqual(b.get('run-000001'), r1);
  assert.equal(b.record(await cmp(), fast()).id, 'run-000002');
  assert.equal(createHistory({file}).list().length, 2);
});

test('bounded: oldest records are dropped by count and by bytes', async () => {
  const file = path.join(tmp(), 'h.json');
  const h = createHistory({file, maxRecords: 3});
  const res = await cmp();
  for (let i = 0; i < 5; i++) h.record(res, fast());
  assert.deepEqual(h.list().map(r => r.id), ['run-000003', 'run-000004', 'run-000005']);
  assert.equal(createHistory({file, maxRecords: 2}).list().length, 2);
  const bfile = path.join(tmp(), 'b.json');
  const small = createHistory({file: bfile, maxBytes: 1500});
  for (let i = 0; i < 6; i++) small.record(res, fast());
  assert.ok(small.list().length < 6 && small.list().length >= 1);
  assert.ok(fs.statSync(bfile).size < 3000);
  assert.throws(() => createHistory({maxRecords: 0}));
});

test('corrupt history is quarantined and the app starts empty', async () => {
  for (const junk of ['{not json', '', '[]', JSON.stringify({kind: 'firstoken-history', version: 99, records: []}), 'x'.repeat(600 * 1024)]) {
    const dir = tmp(), file = path.join(dir, 'h.json');
    fs.writeFileSync(file, junk);
    const h = createHistory({file});
    assert.deepEqual(h.list(), [], junk.slice(0, 10));
    assert.equal(h.status().corrupt, true);
    assert.ok(fs.existsSync(file + '.corrupt'));
    assert.equal(h.record(await cmp(), fast()).id, 'run-000001'); // still usable
  }
});

test('invalid records are dropped, valid ones kept; tampered text never surfaces', async () => {
  const dir = tmp(), file = path.join(dir, 'h.json');
  const good = createHistory({file}).record(await cmp(), fast());
  const evil = {...good, id: 'run-000002', seq: 2, prompt: 'SECRET-PROMPT', output: 'SECRET-OUTPUT',
    model: 'ok-model', summary: {...good.summary, fifo: {...good.summary.fifo, error: 'SECRET-ERR', done: 'SECRET-STR'}}};
  const bad = {...good, id: 'run-000003', seq: 3, model: 'has spaces and secret text'};
  fs.writeFileSync(file, JSON.stringify({kind: 'firstoken-history', version: 1, records: [good, evil, bad, null, 5]}));
  const h = createHistory({file});
  assert.equal(h.list().length, 1); // evil dropped (string where number expected becomes null? see below)
  assert.equal(h.status().dropped, 4);
  assert.ok(!JSON.stringify(h.list()).includes('SECRET'));
});

test('extra fields on an otherwise valid record are stripped on load', async () => {
  const dir = tmp(), file = path.join(dir, 'h.json');
  const good = createHistory({file}).record(await cmp(), fast());
  fs.writeFileSync(file, JSON.stringify({kind: 'firstoken-history', version: 1,
    records: [{...good, prompt: 'SECRET-PROMPT', text: 'SECRET-TEXT', summary: {fifo: {...good.summary.fifo, note: 'SECRET-NOTE'}, short: good.summary.short}}]}));
  const out = JSON.stringify(createHistory({file}).list());
  assert.ok(out.length > 10 && !out.includes('SECRET'));
});

test('privacy: stored file has only numbers, settings and ids', async () => {
  const dir = tmp(), file = path.join(dir, 'h.json');
  const gw = createGateway({historyFile: file, worker: fast()});
  const r = await call(gw, 'POST', '/compare', {seed: 3, count: 4, policies: ['fifo', 'short']});
  assert.equal(r.status, 200);
  await gw.close();
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(!/\[mock \d+\//.test(raw), 'no mock output text');
  assert.ok(!/job-\d{6}/.test(raw), 'no job ids');
  assert.ok(!/error|prompt|text"/i.test(raw.replace(/firstTextMs|doneWithoutVisibleText|medianFirstTextMs/g, '')), raw.slice(0, 300));
  const rec = JSON.parse(raw).records[0];
  assert.deepEqual(Object.keys(rec).sort(), ['burst', 'cap', 'id', 'metric', 'mock', 'model', 'policies', 'savedAt', 'seed', 'seq', 'summary']);
  assert.equal(fs.statSync(file).mode & 0o077, 0);
});

test('sanitize rejects unsafe model ids and bad seeds', async () => {
  const good = createHistory({file: path.join(tmp(), 'h.json')}).record(await cmp(), fast());
  assert.ok(sanitize(good));
  assert.equal(sanitize({...good, model: 'my secret key'}), null);
  assert.equal(sanitize({...good, seed: -1}), null);
  assert.equal(sanitize({...good, seed: 1.5}), null);
  assert.equal(sanitize({...good, policies: ['fifo', 'evil']}), null);
});

test('replay reproduces burst and start order from a stored record', async () => {
  const file = path.join(tmp(), 'h.json');
  const h = createHistory({file});
  const rec = h.record(await cmp({policies: ['fifo', 'short', 'simple'], cap: 2}), fast());
  const rp = await replay(createHistory({file}).get(rec.id), {worker: fast()});
  assert.equal(rp.sameBurst, true);
  assert.ok(rp.deterministicMatch, JSON.stringify(rp.orderMatches));
  assert.equal(rp.replay.cap, 2);
  assert.equal(h.list().length, 1); // replay does not write
  const bi = h.record(await runComparison({worker: fast(), policies: ['fifo', 'short']}), fast()); // built-in burst, seed null
  assert.equal(bi.seed, null);
  assert.ok((await replay(bi, {worker: fast()})).deterministicMatch);
  await assert.rejects(replay(null, {worker: fast()}), {status: 404});
});

test('gateway: opt-in endpoints, restart and replay over handlers', async () => {
  const off = createGateway({worker: fast()});
  assert.deepEqual((await call(off, 'GET', '/history')).body.records, []);
  assert.equal((await call(off, 'GET', '/history')).body.enabled, false);
  assert.equal((await call(off, 'POST', '/history/run-000001/replay', {})).status, 404);
  await off.close();

  const file = path.join(tmp(), 'h.json');
  const g1 = createGateway({historyFile: file, worker: fast()});
  await call(g1, 'POST', '/compare', {seed: 11, count: 4, policies: ['fifo', 'short']});
  await g1.close();
  const g2 = createGateway({historyFile: file, worker: fast()}); // restart
  const list = await call(g2, 'GET', '/history');
  assert.equal(list.body.enabled, true);
  assert.equal(list.body.records.length, 1);
  assert.equal((await call(g2, 'GET', '/history/run-000001')).body.seed, 11);
  assert.equal((await call(g2, 'GET', '/history/run-000099')).status, 404);
  const rp = await call(g2, 'POST', '/history/run-000001/replay', {});
  assert.equal(rp.status, 200);
  assert.ok(rp.body.deterministicMatch);
  assert.equal((await call(g2, 'DELETE', '/history')).body.count, 0);
  await g2.close();
  assert.equal(createHistory({file}).list().length, 0);
});
