'use strict';
// Live view tests. No real browser: web/live.js runs in a vm against a tiny fake DOM and talks to a
// real in-process gateway over 127.0.0.1 (fetch + an SSE shim with reconnect). Mock worker only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {createGateway} = require('../gateway');
const {createMockWorker} = require('../mock-worker');
const helpers = require('../web/live.js');

const WEB = path.join(__dirname, '..', 'web');
const html = fs.readFileSync(path.join(WEB, 'live.html'), 'utf8');
const src = fs.readFileSync(path.join(WEB, 'live.js'), 'utf8');
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) { try { const v = fn(); if (v) return v; } catch { /* retry */ } if (Date.now() > end) throw new Error('waitFor timed out: ' + fn); await sleep(15); }
}

class El {
  constructor(tag) { this.tag = tag; this.children = []; this._text = ''; this.attrs = {}; this.dataset = {}; this.listeners = {};
    this.className = ''; this.disabled = false; this.hidden = false; this.value = ''; this.cls = new Set(); }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
  set textContent(v) { this._text = String(v); this.children = []; }
  append(...n) { for (const c of n) this.children.push(c); }
  replaceChildren(...n) { this._text = ''; this.children = n; }
  insertBefore(n, ref) { this.children = this.children.filter(c => c !== n); const i = ref ? this.children.indexOf(ref) : -1; if (i < 0) this.children.push(n); else this.children.splice(i, 0, n); this.inserts = (this.inserts || 0) + 1; return n; }
  removeChild(n) { this.children = this.children.filter(c => c !== n); return n; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  addEventListener(t, f) { (this.listeners[t] ||= []).push(f); }
  click() { if (!this.disabled) for (const f of this.listeners.click || []) f({}); }
  get classList() { return {toggle: (c, on) => (on ? this.cls.add(c) : this.cls.delete(c)), contains: c => this.cls.has(c)}; }
  all(tag) { return this.children.flatMap(c => [...(c.tag === tag ? [c] : []), ...c.all(tag)]); }
}

function makeBrowser(base) {
  const byId = {};
  for (const m of html.matchAll(/id="([^"]+)"/g)) byId[m[1]] = new El('x');
  byId.cap.value = '3';
  const modes = [...html.matchAll(/data-policy="(\w+)"/g)].map(m => { const b = new El('button'); b.dataset.policy = m[1]; return b; });
  const body = new El('body');
  const doc = {body, getElementById: id => byId[id], createElement: t => new El(t),
    querySelectorAll: s => (s === '.mode' ? modes : [])};
  const sources = [], intervals = new Set();
  let hold = false;
  class ES {
    constructor(url) { this.url = url; this.h = {}; this.closed = false; this.ac = null; sources.push(this); this.run(); }
    addEventListener(t, f) { (this.h[t] ||= []).push(f); }
    async run() {
      while (!this.closed) {
        while (hold && !this.closed) await sleep(10);
        if (this.closed) return;
        this.ac = new AbortController();
        try {
          const r = await fetch(base + this.url, {signal: this.ac.signal});
          if (this.onopen) this.onopen();
          let buf = '';
          const dec = new TextDecoder();
          for await (const chunk of r.body) {
            buf += dec.decode(chunk, {stream: true});
            let i;
            while ((i = buf.indexOf('\n\n')) >= 0) {
              const block = buf.slice(0, i); buf = buf.slice(i + 2);
              const type = /^event: (.+)$/m.exec(block), data = /^data: (.*)$/m.exec(block);
              if (type && data) for (const f of this.h[type[1]] || []) f({data: data[1]});
            }
          }
        } catch { /* dropped */ }
        if (this.closed) return;
        if (this.onerror) this.onerror();
        await sleep(30);
      }
    }
    drop() { this.ac?.abort(); }
    close() { this.closed = true; this.ac?.abort(); }
  }
  const sandbox = {document: doc, EventSource: ES, performance, console, TextDecoder,
    fetch: (p, o) => fetch(base + p, o), setTimeout, clearTimeout,
    setInterval: (f, ms) => { const t = setInterval(f, ms); intervals.add(t); return t; },
    clearInterval: t => { intervals.delete(t); clearInterval(t); }};
  vm.runInNewContext(src, sandbox, {filename: 'live.js'});
  const text = id => byId[id].textContent;
  const rows = () => byId.rows.children.map(tr => ({tr, cells: tr.children.map(c => c.textContent)}));
  return {byId, modes, rows, text, sources, hold: v => { hold = v; },
    stop() { for (const s of sources) s.close(); for (const t of intervals) clearInterval(t); intervals.clear(); }};
}

async function withApp(opts, fn) {
  const gw = createGateway({port: 0, worker: createMockWorker({msPerInputToken: 0.02, chunkMs: 40}), ...opts});
  const port = await gw.listen();
  const base = `http://127.0.0.1:${port}`;
  const ui = makeBrowser(base);
  try { await fn({ui, base, gw}); } finally { ui.stop(); await gw.close(); }
}

test('helpers: formatting, goal label and ordering', () => {
  assert.equal(helpers.fmtMs(null), '–');
  assert.equal(helpers.fmtMs(12.4), '12 ms');
  assert.equal(helpers.fmtMs(1500), '1.50 s');
  assert.equal(helpers.goalOf({state: 'done', firstTextMs: null, metFirstTokenGoal: false}), 'notext');
  assert.equal(helpers.goalOf({state: 'done', firstTextMs: 10, metFirstTokenGoal: true}), 'met');
  assert.equal(helpers.goalOf({state: 'done', firstTextMs: 10, metFirstTokenGoal: false}), 'missed');
  assert.equal(helpers.goalOf({state: 'failed'}), 'failed');
  assert.equal(helpers.goalOf({state: 'cancelled'}), 'cancelled');
  const o = helpers.orderJobs([{id: 'b', startOrder: null, arrivedAt: 2}, {id: 'a', startOrder: null, arrivedAt: 1}, {id: 'c', startOrder: 2}, {id: 'd', startOrder: 1}]);
  assert.deepEqual(o.map(j => j.id), ['d', 'c', 'a', 'b']);
  assert.deepEqual(helpers.elapsedFor({state: 'queued', arrivedAt: 100}, 350), {waited: 250, total: 250});
  assert.deepEqual(helpers.elapsedFor({state: 'running', arrivedAt: 100, waitMs: 40}, 350), {waited: 40, total: 250});
});

test('gateway serves the live page, assets and the unchanged offline page at /', async () => {
  await withApp({}, async ({base}) => {
    const live = await fetch(base + '/live');
    assert.equal(live.status, 200);
    assert.match(live.headers.get('content-type'), /text\/html/);
    assert.match(live.headers.get('content-security-policy'), /script-src 'self'/);
    assert.match(await live.text(), /MOCK WORKER/);
    assert.equal((await fetch(base + '/live.js')).status, 200);
    assert.match((await fetch(base + '/live.css')).headers.get('content-type'), /text\/css/);
    const root = await fetch(base + '/');
    if (fs.existsSync(path.join(__dirname, '..', 'FirstToken.html'))) {
      assert.equal(root.status, 200);
      assert.equal(Buffer.from(await root.arrayBuffer()).compare(fs.readFileSync(path.join(__dirname, '..', 'FirstToken.html'))), 0);
    }
    assert.equal((await fetch(base + '/live', {method: 'POST', body: '{}'})).status, 404);
    // wrong Host header is still refused for static pages
    const bad = await new Promise(res => require('node:http').get({host: '127.0.0.1', port: new URL(base).port, path: '/live', headers: {host: 'evil.example'}}, r => { r.resume(); res(r.statusCode); }));
    assert.equal(bad, 403);
  });
});

test('live.html has no inline script and no external references', () => {
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/);
  assert.doesNotMatch(html, /https?:\/\//);
  assert.doesNotMatch(src, /innerHTML|insertAdjacentHTML|document\.write|eval\(/);
});

test('snapshot exposes nextId and startOrder without touching scheduling', async () => {
  await withApp({policy: 'short', workers: 1}, async ({gw}) => {
    gw.queue.submit({inputTokens: 5000, sizeSource: 'declared'});
    const a = gw.queue.submit({inputTokens: 900, sizeSource: 'declared'});
    const b = gw.queue.submit({inputTokens: 100, sizeSource: 'declared'});
    const s = gw.queue.snapshot();
    assert.equal(s.nextId, b.id);
    assert.equal(gw.queue.snapshot().nextId, b.id, 'dry run is repeatable');
    assert.deepEqual(s.queued.map(j => j.id), [a.id, b.id], 'queue list stays in arrival order');
    assert.equal(s.running[0].startOrder, 1);
    assert.equal(s.queued[0].startOrder, null);
    gw.queue.reset();
    assert.equal(gw.queue.snapshot().nextId, null);
  });
});

test('browser flow: run burst, see rows, cancel queued and running, summary counts them separately', async () => {
  await withApp({}, async ({ui}) => {
    await waitFor(() => ui.text('conn') === 'connected');
    assert.equal(ui.byId.run.disabled, false);
    ui.modes.find(m => m.dataset.policy === 'short').click();
    assert.equal(ui.modes.find(m => m.dataset.policy === 'short').attrs['aria-pressed'], 'true');
    ui.byId.run.click();
    await waitFor(() => ui.rows().length === 10);
    assert.match(ui.text('modeLabel'), /Shortest prompt/);
    assert.match(ui.text('runLabel'), /MOCK/);
    assert.equal(ui.byId.run.disabled, true, 'cannot start a second run while one is active');
    const first = ui.rows()[0];
    assert.equal(first.cells[1], 'job-000001');
    assert.equal(first.cells[0], '1');
    assert.match(first.cells[3], /running/);
    assert.equal(ui.text('nBusy'), '1 / 1');
    // wait order: the smallest waiting prompt (60 tokens, job-000006) is marked next
    await waitFor(() => /job-000006/.test(ui.text('nextUp')));
    const queuedRow = ui.rows().find(r => r.cells[1] === 'job-000004');
    assert.ok(queuedRow, 'row for a waiting job');
    const cancelQueued = queuedRow.tr.children.at(-1).children[0];
    assert.equal(cancelQueued.textContent, 'Cancel');
    cancelQueued.click();
    await waitFor(() => /cancelled/.test(ui.rows().find(r => r.cells[1] === 'job-000004').cells[3]));
    assert.equal(ui.rows().find(r => r.cells[1] === 'job-000004').tr.children.at(-1).children.length, 0, 'no cancel on finished rows');
    // cancel the running job
    const runningRow = ui.rows().find(r => /running/.test(r.cells[3]));
    runningRow.tr.children.at(-1).children[0].click();
    await waitFor(() => /cancelled/.test(ui.rows().find(r => r.cells[1] === runningRow.cells[1]).cells[3]));
    await waitFor(() => ui.byId.run.disabled === false, 15000);
    const sum = ui.text('sumBody');
    assert.match(sum, /Cancelled2/);
    assert.match(sum, /Failed0/);
    assert.match(sum, /Done8/);
    assert.match(sum, /Median first text/);
    assert.match(ui.text('summary') + ui.byId.summary.hidden, /false|Summary/);
    // per-job overtakes show up for jobs that were passed
    assert.ok(ui.rows().some(r => Number(r.cells[4]) > 0));
    // reset empties the view
    ui.byId.reset.click();
    await waitFor(() => ui.rows().length === 0);
    assert.equal(ui.byId.empty.hidden, false);
  });
});

test('overtakes are shown: shortest-first passes the long job', async () => {
  await withApp({}, async ({ui}) => {
    await waitFor(() => ui.text('conn') === 'connected');
    ui.modes.find(m => m.dataset.policy === 'short').click();
    ui.byId.run.click();
    await waitFor(() => ui.byId.run.disabled === false && ui.rows().length === 10 && ui.rows().every(r => /done/.test(r.cells[3])), 20000);
    const long = ui.rows().find(r => r.cells[1] === 'job-000002'); // 9000-token job, waits behind all small ones
    assert.ok(Number(long.cells[4]) >= 8, 'long job passed many times: ' + long.cells[4]);
    assert.equal(long.cells[0], '10');
    assert.match(ui.text('sumBody'), /Done10/);
  });
});

test('capped mode: the long job is passed at most cap times', async () => {
  await withApp({}, async ({ui}) => {
    await waitFor(() => ui.text('conn') === 'connected');
    ui.modes.find(m => m.dataset.policy === 'simple').click();
    ui.byId.cap.value = '2';
    ui.byId.run.click();
    await waitFor(() => ui.rows().length === 10 && ui.rows().every(r => /done/.test(r.cells[3])), 20000);
    assert.match(ui.text('modeLabel'), /cap 2/);
    assert.equal(ui.rows().find(r => r.cells[1] === 'job-000002').cells[4], '2');
  });
});

test('invalid cap is rejected in the page, not sent', async () => {
  await withApp({}, async ({ui, gw}) => {
    await waitFor(() => ui.text('conn') === 'connected');
    ui.byId.cap.value = '-4';
    ui.byId.run.click();
    await waitFor(() => /whole number/.test(ui.text('msg')));
    assert.equal(gw.queue.snapshot().jobs.length, 0);
  });
});

test('server rejection (queue too small) is shown as a message', async () => {
  await withApp({maxQueue: 2}, async ({ui}) => {
    await waitFor(() => ui.text('conn') === 'connected');
    ui.byId.run.click();
    await waitFor(() => /maxQueue|too small/.test(ui.text('msg')));
    assert.equal(ui.rows().length, 0);
  });
});

test('reconnect: stream drop shows a banner, then a fresh snapshot catches the view up', async () => {
  await withApp({}, async ({ui, gw, base}) => {
    await waitFor(() => ui.text('conn') === 'connected');
    ui.byId.run.click();
    await waitFor(() => ui.rows().length === 10);
    ui.hold(true); // keep the stream down while the server moves on
    ui.sources[0].drop();
    await waitFor(() => /disconnected/.test(ui.text('conn')));
    assert.equal(ui.byId.run.disabled, true, 'actions are off while disconnected');
    assert.ok(ui.byId.rows.children.length === 10, 'last known state stays visible');
    assert.equal(ui.byId.reset.disabled, true);
    // server state changes while the page is offline
    await fetch(base + '/reset', {method: 'POST', body: '{}'});
    await fetch(base + '/jobs', {method: 'POST', body: JSON.stringify({inputTokens: 77})});
    await sleep(60);
    assert.equal(ui.rows().length, 10, 'view is stale while offline');
    ui.hold(false);
    await waitFor(() => ui.text('conn') === 'connected');
    await waitFor(() => ui.rows().length === 1 && ui.rows()[0].cells[2] === '77 tok');
    assert.equal(gw.queue.counts.listeners, 1, 'old subscriber released, one live listener');
  });
});

test('page unload releases the server listener', async () => {
  await withApp({}, async ({ui, gw}) => {
    await waitFor(() => ui.text('conn') === 'connected');
    assert.equal(gw.queue.counts.listeners, 1);
    ui.sources[0].close();
    await waitFor(() => gw.queue.counts.listeners === 0);
  });
});

test('regression: rows and Cancel buttons are kept across updates, never rebuilt', async () => {
  await withApp({}, async ({ui, gw}) => {
    await waitFor(() => ui.byId.conn.textContent === 'connected');
    gw.queue.submit({inputTokens: 9000, sizeSource: 'declared'}); // keeps the worker busy
    const waitingId = gw.queue.submit({inputTokens: 50, sizeSource: 'declared'}).id;
    const find = () => ui.rows().find(r => r.cells[1] === waitingId);
    const first = await waitFor(find), button = first.tr.all('button')[0];
    assert.ok(button, 'a waiting job can be cancelled');
    const inserts = ui.byId.rows.inserts;
    for (let i = 0; i < 3; i++) gw.queue.submit({inputTokens: 100 + i, sizeSource: 'declared'}); // three more events
    await waitFor(() => ui.rows().length === 5);
    assert.equal(find().tr, first.tr, 'the same row element is still on the page');
    assert.equal(find().tr.all('button')[0], button, 'the same button element is still on the page');
    assert.equal(ui.byId.rows.inserts - inserts, 3, 'only the three new rows were inserted');
    button.click(); // a press that started before those events still works
    await waitFor(() => find().cells[3] === 'cancelled');
    assert.equal(find().tr.all('button').length, 0);
  });
});

test('regression: the page describes the inference mode that is really running', async () => {
  const real = {mock: false, modelId: 'test-model', async run(job, ctx) { ctx.text('hello'); }};
  for (const [opts, eyebrow, note] of [[{}, /SIMULATED OUTPUT/, /no model is running/], [{worker: real}, /REAL MODEL OUTPUT/, /language model running on this computer/]])
    await withApp(opts, async ({ui}) => {
      await waitFor(() => ui.byId.conn.textContent === 'connected');
      assert.match(ui.text('modeEyebrow'), eyebrow);
      assert.match(ui.text('modeNote'), note);
    });
});
