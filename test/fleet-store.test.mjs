// fleet/store.js: what survives the coordinator, and what it refuses to do. Temporary folders, a clock that is set by hand.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
const require = createRequire(import.meta.url), {DatabaseSync} = require('node:sqlite');
const {openFleetStore} = require('../fleet/store.js'), {createIdempotency} = require('../runtime/idempotency.js');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'firsttoken-store-')); let folders = 0;
test.after(() => fs.rmSync(root, {recursive: true, force: true}));
const newFile = () => path.join(root, String(++folders), 'fleet.sqlite');
const T0 = 1_800_000_000_000, HOUR = 3_600_000;
function open(file = newFile(), {at = {t: T0}, ...options} = {}) { return Object.assign(openFleetStore(file, {clock: () => at.t, ...options}), {at}); }
// The files as a crash at this moment would leave them, in a new place. Nothing is closed and nothing is tidied up.
function crashed(store) {
  const to = newFile(); fs.mkdirSync(path.dirname(to));
  for (const end of ['', '-wal']) if (fs.existsSync(store.file + end)) fs.copyFileSync(store.file + end, to + end);
  return to;
}
const row = (n, more = {}) => ({id: 'job-' + String(n).padStart(6, '0'), n, recipe: 'generated', inputTokens: 100 * n, sizeSource: 'declared', tenant: 'default', priority: 1, weight: 1,
  deadlineMs: null, model: null, maxTokens: null, planKey: 'p' + n, temperature: null, seed: null, starts: 0, charged: 0, attempt: null, worker: null, lastError: null, outcome: null,
  firstTextMs: null, totalMs: null, outputTokens: null, ...more});
const INC = 'ab'.repeat(16);
// Starts the job's next attempt and returns the row as the queue would have it then.
function assign(s, j, worker = 'w1') {
  const next = {...j, starts: j.starts + 1, charged: j.charged + 1, attempt: null}, a = {worker, incarnation: INC, attempt: `${j.id}.${s.epoch}.${next.starts}`, why: {strategy: 'least_work', considered: 2, excluded: {busy: 1}, values: {w1: 12.5}}};
  s.assigned(next, a);
  return {...next, attempt: a.attempt, worker, a};
}
const lost = {code: 'lease_ended', lost: true, charged: true};
const requeue = (s, j, why = lost) => { const next = {...j, charged: j.charged - (why.charged ? 0 : 1), lastError: why.code}; s.requeued(next, why); return {...next, attempt: null, worker: null}; };

test('a job from acceptance to the end: every step is stored, and the epoch and the job number go on', () => {
  const s = open();
  assert.deepEqual([s.epoch, s.nextJob], [1, 1]); assert.deepEqual(s.recover(), {queued: [], ended: []});
  let j = row(1, {tenant: 'team', priority: 0, deadlineMs: 900, model: 'qwen', maxTokens: 50, temperature: .7, seed: 4}); s.accepted(j);
  assert.equal(s.job(j.id).state, 'queued');
  j = requeue(s, assign(s, j)); j = assign(s, j, 'w2');
  assert.deepEqual([s.job(j.id).state, s.job(j.id).attempts, s.job(j.id).charged, s.job(j.id).lastError], ['running', 2, 2, 'lease_ended']);
  s.outputStarted(j, j.a);
  s.at.t += 500; s.final({...j, firstTextMs: 20.5, totalMs: 480.25, outputTokens: 9}, 'done', null);
  const got = s.job(j.id);
  assert.deepEqual([got.state, got.error, got.tenant, got.model, got.temperature, got.firstTextMs, got.outputTokens, got.endedAt - got.acceptedAt], ['done', null, 'team', 'qwen', .7, 20.5, 9, 500]);
  assert.deepEqual(got.attemptLog.map(a => [a.id, a.worker, a.incarnation, a.state, a.why, a.charged]), [['job-000001.1.1', 'w1', 'abababab', 'lost', 'lease_ended', true], ['job-000001.1.2', 'w2', 'abababab', 'done', null, true]]);
  assert.deepEqual(s.history().map(h => h.type), ['coordinator_started', 'accepted', 'assigned', 'requeued', 'assigned', 'output_started', 'done']);
  assert.deepEqual(s.history(2, 1)[0].detail, {why: {strategy: 'least_work', considered: 2, excluded: {busy: 1}, values: {w1: 12.5}}});
  assert.equal(s.job('job-000009'), null);
  s.close(); s.close();
  const again = open(s.file); assert.deepEqual([again.epoch, again.nextJob, again.job(j.id).state], [2, 2, 'done']); again.close();
  assert.equal(fs.statSync(s.file).mode & 0o777, 0o600);
});

test('a change that does not fit the state is an error, changes nothing, and nothing goes on after it', () => {
  const cases = {
    'a second job with the same id': s => s.accepted(row(1)),
    'a job number that is already behind': s => { s.accepted(row(5)); s.accepted(row(3)); },
    'an attempt of a job nobody knows': s => assign(s, row(7)),
    'a second attempt while one is running': s => { const j = assign(s, row(1)); assign(s, {...j, attempt: null}); },
    'an attempt number used before': s => { const j = requeue(s, assign(s, row(1))); assign(s, {...j, starts: 0, charged: 0}); },
    'output of an attempt that is over': s => { const j = assign(s, row(1)); assign(s, requeue(s, j)); s.outputStarted(j, j.a); },
    'output twice': s => { const j = assign(s, row(1)); s.outputStarted(j, j.a); s.outputStarted(j, j.a); },
    'back to the queue after output': s => { const j = assign(s, row(1)); s.outputStarted(j, j.a); requeue(s, j); },
    'the end of an attempt that is over': s => { const j = assign(s, row(1)); requeue(s, j); s.final(j, 'done', null); },
    'two final states': s => { const j = assign(s, row(1)); s.final(j, 'cancelled', null); s.final(j, 'done', null); },
    'an end that does not know of the running attempt': s => { assign(s, row(1)); s.final(row(1), 'cancelled', null); },
    'a failure without a reason': s => s.final(row(1), 'failed', null),
    'a reset of a job that is over': s => { s.final(row(1), 'cancelled', null); s.reset(['job-000001']); },
    'a new attempt of a job that is over': s => { s.final(row(1), 'failed', 'too_late'); assign(s, row(1)); },
  };
  for (const [name, run] of Object.entries(cases)) {
    const s = open(); s.accepted(row(1));
    assert.throws(() => run(s), e => e.code === 'store_unavailable' && e.status === 503 && e.clean === false && ['conflict', 'constraint'].includes(e.reason), name);
    assert.throws(() => s.accepted(row(9)), {code: 'store_unavailable', clean: false}, name);
    const after = open(crashed(s)); assert.equal(after.job('job-000009'), null); after.close(); s.close();
  }
  // And what the failed call had already written in the same transaction is gone: here the job row, because its key exists.
  const s = open(), key = {hash: 'k', body: 'b'}; s.accepted(row(1), key);
  assert.throws(() => s.accepted(row(2), key), {reason: 'constraint'});
  const after = open(crashed(s)); assert.equal(after.job('job-000002'), null); assert.equal(after.nextJob, 2); after.close(); s.close();
});

test('recover(): what becomes of a job depends on output, attempts and recipe, in this order', () => {
  const s = open(); let n = 0;
  const make = (recipe, {attempts = 0, running = false, output = false} = {}) => {
    let j = row(++n, {recipe}); s.accepted(j); s.at.t += 10;
    for (let k = 1; k <= attempts; k++) { j = assign(s, j); if (output && k === attempts) s.outputStarted(j, j.a); else if (!(running && k === attempts)) j = requeue(s, j); }
    return j.id;
  };
  const want = [
    [make('generated'), null], [make('private'), 'resubmit_required'],
    [make('generated', {attempts: 1, running: true}), null], [make('generated', {attempts: 2, running: true}), null], [make('generated', {attempts: 2}), null],
    [make('generated', {attempts: 3, running: true}), 'attempts_exhausted'], [make('private', {attempts: 3, running: true}), 'attempts_exhausted'],
    [make('private', {attempts: 1, running: true}), 'resubmit_required'],
    [make('generated', {attempts: 1, output: true}), 'interrupted_after_output'], [make('generated', {attempts: 3, output: true}), 'interrupted_after_output'],
  ];
  const over = row(++n); s.accepted(over); s.final(over, 'done', null);
  s.at.t += 1000;
  const r = open(crashed(s), {at: s.at}), {queued, ended} = r.recover();
  assert.deepEqual(ended, want.filter(([, e]) => e).map(([id, error]) => ({id, error})));
  assert.deepEqual(queued.map(q => q.id), want.filter(([, e]) => !e).map(([id]) => id));
  for (const [id, e] of want) assert.deepEqual([r.job(id).state, r.job(id).error], [e ? 'failed' : 'queued', e], id);
  assert.deepEqual(queued.map(q => [q.starts, q.charged, q.lastError, q.previous?.attempt ?? null]), [[0, 0, null, null], [1, 1, 'coordinator_restarted', 'job-000003.1.1'],
    [2, 2, 'coordinator_restarted', 'job-000004.1.2'], [2, 2, 'lease_ended', null]]);
  assert.deepEqual(queued[1].previous, {attempt: 'job-000003.1.1', worker: 'w1', incarnation: INC});
  assert.equal(queued[0].ageMs, 1100);
  assert.equal(r.job('job-000003').attemptLog[0].why, 'coordinator_restarted');
  assert.deepEqual(r.dead().map(d => d.id).sort(), ['job-000006', 'job-000007']); assert.equal(r.dead(1).length, 1);
  assert.throws(() => r.recover(), /only once/);

  // A second crash right after: the same answer, and it still knows which attempts may be running somewhere.
  const r2 = open(crashed(r), {at: s.at}), second = r2.recover();
  assert.equal(r2.epoch, 3); assert.deepEqual(second.ended, []); assert.deepEqual(second.queued, queued);
  const j = assign(r2, {...row(3), starts: 1, charged: 1}); assert.equal(j.attempt, 'job-000003.3.2');
  requeue(r2, j); // lost in another way: nobody need wait for the old process any more
  const r3 = open(crashed(r2), {at: s.at}); assert.equal(r3.recover().queued.find(q => q.id === j.id).previous, null);
  for (const x of [s, r, r2, r3]) x.close();
});

test('recover() follows the limits it is given, and an age is never negative', () => {
  const s = open(); let j = row(1); s.accepted(j); j = assign(s, j);
  const one = open(crashed(s), {maxAttempts: 1}); assert.deepEqual(one.recover().ended, [{id: j.id, error: 'attempts_exhausted'}]); one.close();
  const few = open(crashed(s), {maxStarts: 1}); assert.equal(few.recover().ended.length, 1); few.close();
  const early = open(crashed(s), {at: {t: T0 - HOUR}}); assert.equal(early.recover().queued[0].ageMs, 0); early.close(); // somebody set the clock back
  s.close();
});

test('every moment of a life can be the last: a crash after any step leaves a state that can be recovered', () => {
  const s = open(), images = [], step = (name, run) => { const out = run(); images.push([name, crashed(s)]); return out; };
  let j = row(1); step('accepted', () => s.accepted(j)); j = step('assigned', () => assign(s, j)); j = step('requeued', () => requeue(s, j)); j = step('assigned again', () => assign(s, j));
  step('output', () => s.outputStarted(j, j.a)); step('done', () => s.final(j, 'done', null));
  const found = images.map(([name, file]) => { const r = open(file), {queued, ended} = r.recover(), is = r.job(j.id); r.close(); return [name, is.state, is.error, queued.length, ended.length]; });
  assert.deepEqual(found, [['accepted', 'queued', null, 1, 0], ['assigned', 'queued', null, 1, 0], ['requeued', 'queued', null, 1, 0], ['assigned again', 'queued', null, 1, 0],
    ['output', 'failed', 'interrupted_after_output', 0, 1], ['done', 'done', null, 0, 0]]);
  s.close();
});

test('a coordinator that is killed without a warning loses nothing that it had stored', () => {
  const file = newFile(), code = `
    const {openFleetStore} = require(${JSON.stringify(fileURLToPath(new URL('../fleet/store.js', import.meta.url)))});
    const s = openFleetStore(process.argv[1], {clock: () => ${T0}}), row = ${JSON.stringify(row(1))};
    s.accepted(row, {hash: 'the-key', body: 'the-body'});
    s.assigned({...row, starts: 1, charged: 1}, {worker: 'w1', incarnation: null, attempt: 'job-000001.1.1', why: null});
    process.kill(process.pid, 'SIGKILL');`;
  const r = spawnSync(process.execPath, ['-e', code, file], {encoding: 'utf8'});
  assert.equal(r.signal, 'SIGKILL', r.stderr);
  const s = open(file); assert.equal(s.key('the-key').job, 'job-000001');
  assert.deepEqual([s.epoch, s.recover().queued[0].previous.attempt], [2, 'job-000001.1.1']); s.close();
});

test('a second coordinator on the same file is refused, and the first one does not notice', () => {
  const s = open(); s.accepted(row(1));
  assert.throws(() => openFleetStore(s.file), {code: 'store_unavailable', reason: 'in_use_by_another_coordinator'});
  const code = `try { require(${JSON.stringify(fileURLToPath(new URL('../fleet/store.js', import.meta.url)))}).openFleetStore(process.argv[1]); console.log('opened'); } catch (e) { console.log(e.reason); }`;
  assert.equal(spawnSync(process.execPath, ['-e', code, s.file], {encoding: 'utf8'}).stdout.trim(), 'in_use_by_another_coordinator');
  s.accepted(row(2)); assert.equal(s.job('job-000002').state, 'queued'); assert.equal(s.epoch, 1); s.close();
  const next = open(s.file); assert.equal(next.epoch, 2); next.close();
});

test('files that are not ours are refused and left as they are', () => {
  const junk = newFile(), other = newFile(), newer = newFile();
  for (const f of [junk, other, newer]) fs.mkdirSync(path.dirname(f));
  fs.writeFileSync(junk, 'not a database, but long enough to be read as one'.repeat(40));
  let db = new DatabaseSync(other); db.exec('CREATE TABLE theirs (x)'); db.close();
  db = new DatabaseSync(newer); db.exec('PRAGMA user_version = 99'); db.close();
  for (const [file, reason] of [[junk, 'not_a_database'], [other, 'not_a_fleet_store'], [newer, 'newer_schema']]) {
    const before = fs.readFileSync(file);
    assert.throws(() => openFleetStore(file), {code: 'store_unavailable', reason}); assert.ok(fs.readFileSync(file).equals(before), reason);
  }
});

/* ---------- failures ---------- */

// The real database, except that statements for which rule.fail returns a result code are not carried out.
const flaky = rule => file => {
  const db = new DatabaseSync(file), check = sql => { const code = rule.fail?.(sql); if (code) throw Object.assign(new Error('injected'), {code: 'ERR_SQLITE_ERROR', errcode: code}); };
  const wrap = (sql, st) => Object.fromEntries(['run', 'get', 'all'].map(k => [k, (...a) => { check(sql); return st[k](...a); }]));
  return {exec(sql) { check(sql); return db.exec(sql); }, prepare: sql => wrap(sql, db.prepare(sql)), close: () => db.close()};
};
const FULL = 13, IO = 10 | (4 << 8), BUSY = 5;

test('a failure that is surely undone is called clean, and the store goes on', () => {
  for (const [name, fail] of [['full while writing', q => /^INSERT INTO jobs/.test(q) && FULL], ['full in the middle', q => /^INSERT INTO history/.test(q) && FULL], ['full at the commit', q => q === 'COMMIT' && FULL],
    ['locked at the start', q => q === 'BEGIN IMMEDIATE' && BUSY], ['input/output error before the commit', q => /^UPDATE meta/.test(q) && IO]]) {
    const rule = {}, s = open(undefined, {open: flaky(rule)});
    rule.fail = fail; assert.throws(() => s.accepted(row(1), {hash: 'k', body: 'b'}), {code: 'store_unavailable', clean: true}, name);
    rule.fail = null; assert.equal(s.job('job-000001'), null, name); assert.equal(s.key('k'), null, name);
    s.accepted(row(1), {hash: 'k', body: 'b'}); assert.equal(s.key('k').job, 'job-000001', name); s.close();
  }
});
test('a failure that leaves a doubt is not clean, and nothing more is written', () => {
  for (const [name, fail] of [['input/output error at the commit', q => q === 'COMMIT' && IO], ['damaged file', q => /^INSERT INTO jobs/.test(q) && 11],
    ['the way back fails too', q => (/^INSERT INTO jobs/.test(q) || q === 'ROLLBACK') && FULL]]) {
    const rule = {}, s = open(undefined, {open: flaky(rule)});
    rule.fail = fail; assert.throws(() => s.accepted(row(1)), {code: 'store_unavailable', clean: false}, name);
    rule.fail = null; assert.throws(() => s.accepted(row(1)), {clean: false}, name); assert.throws(() => s.job('job-000001'), {code: 'store_unavailable'}, name); s.close();
  }
});
test('a store that cannot be opened says so and does not keep the file locked', () => {
  const rule = {fail: q => /^UPDATE meta SET epoch/.test(q) && FULL}, file = newFile();
  assert.throws(() => openFleetStore(file, {open: flaky(rule)}), {code: 'store_unavailable', reason: 'full'});
  const s = open(file); assert.equal(s.epoch, 1); s.close();
});

/* ---------- keys, cleaning, history, privacy ---------- */

test('a key finds its job for 24 hours, also after a restart, and the job lives as long as the key', () => {
  const s = open(), keys = createIdempotency({store: s}); let n = 0;
  const post = (key, body, store = s, k = keys) => k.once(key, body, stored => { const j = row(++n); store.accepted(j, stored); return {id: j.id}; });
  assert.deepEqual(post('first', {inputTokens: 5}), {job: {id: 'job-000001'}, replayed: false});
  assert.deepEqual([post('first', {inputTokens: 5}).job.id, post('first', {inputTokens: 5}).replayed], ['job-000001', true]);
  assert.throws(() => post('first', {inputTokens: 6}), {status: 409, code: 'idempotency_conflict'});
  assert.throws(() => post('bad key', {}), {status: 400});
  assert.throws(() => keys.once('refused', {}, () => { throw new Error('full'); }), /full/); assert.equal(post('refused', {}).replayed, false);
  s.final(row(1), 'done', null);

  const r = open(crashed(s), {at: s.at}), later = createIdempotency({store: r}); r.recover();
  assert.deepEqual([post('first', {inputTokens: 5}, r, later).job.state, n], ['done', 2]);
  r.at.t += 24 * HOUR - 1; assert.equal(post('first', {inputTokens: 5}, r, later).replayed, true);
  const before = open(crashed(r), {at: r.at}); assert.equal(before.job('job-000001').state, 'done'); before.close();
  r.at.t += 2; assert.equal(post('first', {inputTokens: 5}, r, later).replayed, false); // an expired key is free again
  const after = open(crashed(r), {at: r.at}); assert.equal(after.job('job-000001'), null, 'old, final, and no key points to it');
  assert.equal(after.job('job-000002').state, 'queued', 'open jobs are never cleaned away'); assert.equal(after.nextJob, 4);
  for (const x of [s, r, after]) x.close();
});

test('reset ends all jobs in one step or none', () => {
  const s = open(); for (let n = 1; n <= 3; n++) s.accepted(row(n)); assign(s, row(2));
  s.reset(['job-000001', 'job-000002', 'job-000003']);
  assert.deepEqual([1, 2, 3].map(n => s.job(row(n).id).state), ['cancelled', 'cancelled', 'cancelled']); assert.equal(s.job('job-000002').attemptLog[0].state, 'cancelled');
  s.accepted(row(4)); assert.throws(() => s.reset(['job-000004', 'job-000001']), {reason: 'conflict'});
  const r = open(crashed(s)); assert.equal(r.job('job-000004').state, 'queued'); r.close(); s.close();
});

test('the history is bounded, can be read in parts, and takes no sentences', () => {
  const s = open(undefined, {maxHistory: 10});
  for (let n = 0; n < 25; n++) s.note({type: 'attempt_lost', id: 'job-000001', attempt: 'job-000001.1.1', worker: 'w1', why: 'lease_ended', text: 'never kept', reason: 'a whole sentence that somebody wrote'});
  const all = s.history(); assert.equal(all.length, 10); assert.deepEqual(all.at(-1).detail, {why: 'lease_ended'});
  assert.deepEqual(s.history(all[7].seq).map(h => h.seq), [all[8].seq, all[9].seq]); assert.equal(s.history(0, 3).length, 3);
  assert.throws(() => s.note({type: 'not a type'}), TypeError); s.close();
});

test('no prompt, stop text, answer or key is ever in the files', async () => {
  const {createQueue} = require('../queue.js'), MARK = 'XYZZYMARK', s = open(), keys = createIdempotency({store: s}), runs = [], texts = [];
  const worker = {elastic: true, mock: false, free: () => 2 - runs.filter(r => !r.over).length, can: () => null, run: (job, ctx) => new Promise(ok => {
    runs.push({job, ctx, end() { this.over = true; ok(); return ctx.settled; }}); ctx.assigned({worker: 'w1', incarnation: INC, attempt: `${job.id}.1.${job.attempt}`, why: {strategy: 'least_work', note: MARK + ' in a sentence'}}); })};
  const q = createQueue({worker, journal: s, fatal: e => { throw e; }, output: (type, id, d) => texts.push(d?.text)});
  const body = {prompt: `${MARK} private question`, stop: [MARK + 'stop']};
  keys.once(MARK + '-key', body, key => q.submit({...body, inputTokens: 9}, {key}));
  q.submit({inputTokens: 5, stop: [MARK]}); q.submit({inputTokens: 5, prompt: MARK});
  assert.equal(runs[0].job.prompt, body.prompt, 'the worker does get it');
  runs[0].ctx.text(`${MARK} answer`); await runs[0].end();
  assert.ok(texts.includes(`${MARK} answer`));
  for (const file of fs.readdirSync(path.dirname(crashed(s)))) assert.ok(!fs.readFileSync(path.join(root, String(folders), file)).includes(MARK), file);
  const r = open(crashed(s)); assert.deepEqual(r.recover().ended.map(e => e.error), ['resubmit_required', 'resubmit_required']); r.close();
  q.close(); s.close();
  for (const file of fs.readdirSync(path.dirname(s.file))) assert.ok(!fs.readFileSync(path.join(path.dirname(s.file), file)).includes(MARK), file);
});
