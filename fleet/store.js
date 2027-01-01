'use strict';
// What the coordinator must still know after it has died: docs/FLEET.md section 8. SQLite, one file, one owner.
// Nothing a person wrote and nothing a model wrote is ever passed to this file: sizes, names, codes, hashes and times only.
// Every method is one transaction. A change of a job names the state and the attempt it expects. If no row matches, somebody acted on
// an old view of the job, and that is an error, never a silent no.
const fs = require('node:fs');
const path = require('node:path');
const {HttpError} = require('../runtime/errors');

const DAY = 24 * 3600 * 1000, KEY_MS = DAY, KEEP_MS = DAY, MAX_JOBS = 20000, MAX_HISTORY = 5000, SWEEP_EVERY = 256;
const RESTARTED = 'coordinator_restarted';
const SCHEMA = [`
CREATE TABLE meta (one INTEGER PRIMARY KEY CHECK (one = 1), epoch INTEGER NOT NULL CHECK (epoch >= 0), next_job INTEGER NOT NULL CHECK (next_job >= 1)) STRICT;
INSERT INTO meta VALUES (1, 0, 1);
CREATE TABLE jobs (
  id TEXT PRIMARY KEY CHECK (length(id) <= 40), n INTEGER NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('queued', 'assigned', 'done', 'failed', 'cancelled')),
  attempt TEXT, starts INTEGER NOT NULL DEFAULT 0, charged INTEGER NOT NULL DEFAULT 0 CHECK (charged >= 0 AND charged <= starts),
  output_started INTEGER NOT NULL DEFAULT 0 CHECK (output_started IN (0, 1)),
  recipe TEXT NOT NULL CHECK (recipe IN ('generated', 'private')),
  input_tokens INTEGER NOT NULL CHECK (input_tokens >= 1), size_source TEXT NOT NULL CHECK (length(size_source) <= 40),
  tenant TEXT NOT NULL CHECK (length(tenant) <= 40), priority INTEGER NOT NULL, weight REAL NOT NULL CHECK (weight > 0), deadline_ms INTEGER,
  model TEXT CHECK (length(model) <= 100), max_tokens INTEGER, plan_key TEXT NOT NULL CHECK (length(plan_key) <= 40), temperature REAL, seed INTEGER,
  accepted_at INTEGER NOT NULL, ended_at INTEGER, error TEXT CHECK (length(error) <= 40), last_error TEXT CHECK (length(last_error) <= 40),
  first_text_ms REAL, total_ms REAL, output_tokens INTEGER,
  CHECK ((state = 'assigned') = (attempt IS NOT NULL)),
  CHECK ((state IN ('done', 'failed', 'cancelled')) = (ended_at IS NOT NULL)),
  CHECK ((state = 'failed') = (error IS NOT NULL)),
  CHECK (state <> 'queued' OR output_started = 0)) STRICT;
CREATE INDEX jobs_ended ON jobs (ended_at);
CREATE INDEX jobs_open ON jobs (accepted_at) WHERE ended_at IS NULL;
CREATE TABLE attempts (
  id TEXT PRIMARY KEY CHECK (length(id) <= 80), job TEXT NOT NULL REFERENCES jobs (id) ON DELETE CASCADE, epoch INTEGER NOT NULL, n INTEGER NOT NULL CHECK (n >= 1),
  worker TEXT NOT NULL CHECK (length(worker) <= 40), incarnation TEXT CHECK (length(incarnation) <= 64),
  state TEXT NOT NULL CHECK (state IN ('running', 'done', 'failed', 'cancelled', 'lost')), charged INTEGER NOT NULL DEFAULT 1 CHECK (charged IN (0, 1)),
  why TEXT CHECK (length(why) <= 40), assigned_at INTEGER NOT NULL, ended_at INTEGER,
  UNIQUE (job, n), CHECK ((state = 'running') = (ended_at IS NULL))) STRICT;
CREATE TABLE keys (hash TEXT PRIMARY KEY CHECK (length(hash) <= 64), body TEXT NOT NULL CHECK (length(body) <= 64), job TEXT NOT NULL REFERENCES jobs (id),
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL) STRICT;
CREATE INDEX keys_job ON keys (job);
CREATE INDEX keys_expiry ON keys (expires_at);
CREATE TABLE history (seq INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER NOT NULL, type TEXT NOT NULL CHECK (length(type) <= 40), job TEXT, attempt TEXT, worker TEXT,
  detail TEXT CHECK (length(detail) <= 2000)) STRICT;
`];

const JOB = `id, n, state, attempt, starts, charged, output_started AS outputStarted, recipe, input_tokens AS inputTokens, size_source AS sizeSource, tenant, priority, weight,
  deadline_ms AS deadlineMs, model, max_tokens AS maxTokens, plan_key AS planKey, temperature, seed, accepted_at AS acceptedAt, ended_at AS endedAt, error,
  last_error AS lastError, first_text_ms AS firstTextMs, total_ms AS totalMs, output_tokens AS outputTokens`;
const SQL = {
  insert: `INSERT INTO jobs (id, n, state, recipe, input_tokens, size_source, tenant, priority, weight, deadline_ms, model, max_tokens, plan_key, temperature, seed, accepted_at)
    VALUES (?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  next: 'UPDATE meta SET next_job = ? WHERE next_job <= ?',
  oldKey: 'DELETE FROM keys WHERE hash = ? AND expires_at <= ?',
  newKey: 'INSERT INTO keys VALUES (?, ?, ?, ?, ?)',
  assign: "UPDATE jobs SET state = 'assigned', attempt = ?, starts = ?, charged = ? WHERE id = ? AND state = 'queued' AND attempt IS NULL AND starts < ?",
  attempt: "INSERT INTO attempts (id, job, epoch, n, worker, incarnation, state, assigned_at) VALUES (?, ?, ?, ?, ?, ?, 'running', ?)",
  output: "UPDATE jobs SET output_started = 1 WHERE id = ? AND state = 'assigned' AND attempt = ? AND output_started = 0",
  requeue: `UPDATE jobs SET state = 'queued', attempt = NULL, starts = ?, charged = ?, last_error = ?
    WHERE id = ? AND state IN ('queued', 'assigned') AND attempt IS ? AND output_started = 0`,
  endAttempt: "UPDATE attempts SET state = ?, charged = ?, why = ?, ended_at = ? WHERE id = ? AND state = 'running'",
  final: `UPDATE jobs SET state = ?, attempt = NULL, starts = ?, charged = ?, error = ?, last_error = ?, ended_at = ?, first_text_ms = ?, total_ms = ?, output_tokens = ?
    WHERE id = ? AND state IN ('queued', 'assigned') AND attempt IS ?`,
  cancel: "UPDATE jobs SET state = 'cancelled', attempt = NULL, ended_at = ? WHERE id = ? AND state IN ('queued', 'assigned')",
  cancelAttempt: "UPDATE attempts SET state = 'cancelled', why = 'reset', ended_at = ? WHERE job = ? AND state = 'running'",
  recovered: `UPDATE jobs SET state = ?, attempt = NULL, error = ?, last_error = ?, ended_at = ? WHERE id = ? AND state = ? AND attempt IS ?`,
  open: `SELECT ${JOB} FROM jobs WHERE ended_at IS NULL ORDER BY accepted_at, n`,
  last: 'SELECT id AS attempt, worker, incarnation, state, why FROM attempts WHERE job = ? ORDER BY n DESC LIMIT 1',
  job: `SELECT ${JOB} FROM jobs WHERE id = ?`,
  dead: `SELECT ${JOB} FROM jobs WHERE error = 'attempts_exhausted' ORDER BY ended_at DESC, n DESC LIMIT ?`,
  attempts: 'SELECT id, epoch, n, worker, substr(incarnation, 1, 8) AS incarnation, state, charged, why, assigned_at AS assignedAt, ended_at AS endedAt FROM attempts WHERE job = ? ORDER BY n',
  key: 'SELECT body, job, created_at AS createdAt FROM keys WHERE hash = ? AND expires_at > ?',
  sweepKeys: 'DELETE FROM keys WHERE expires_at <= ?',
  sweepJobs: `DELETE FROM jobs WHERE id IN (SELECT id FROM jobs WHERE ended_at IS NOT NULL AND (ended_at < ? OR n < (SELECT next_job FROM meta) - ${MAX_JOBS})
    AND NOT EXISTS (SELECT 1 FROM keys WHERE keys.job = jobs.id) ORDER BY ended_at LIMIT 1000)`,
  event: 'INSERT INTO history (t, type, job, attempt, worker, detail) VALUES (?, ?, ?, ?, ?, ?)',
  trim: 'DELETE FROM history WHERE seq <= ?',
  history: 'SELECT seq, t, type, job, attempt, worker, detail FROM history WHERE seq > ? ORDER BY seq LIMIT ?',
};

// SQLite's primary result codes, and whether the file is certainly unchanged after one of them while the changes were being made.
const NAMES = {5: 'busy', 6: 'busy', 8: 'read_only', 10: 'io', 11: 'corrupt', 13: 'full', 14: 'cannot_open', 19: 'constraint', 26: 'not_a_database'};
const HARMLESS = new Set(['busy', 'read_only', 'io', 'full', 'cannot_open']);
const unavailable = (reason, clean, cause) => Object.assign(new HttpError(503, 'store_unavailable', `the job store cannot be used (${reason})`), {reason, clean, cause});
const nameOf = e => e?.stale ? 'conflict' : NAMES[(e?.errcode ?? 0) & 255] ?? 'bug';

// Only short words, numbers and yes or no get into the history. A sentence has spaces and is dropped, whatever field it came in.
const WORD = /^[\w.:\/-]{1,100}$/;
function plainValues(v, depth = 0) {
  if (v === null || typeof v === 'boolean' || Number.isFinite(v)) return v;
  if (typeof v === 'string') return WORD.test(v) ? v : undefined;
  if (typeof v !== 'object' || depth > 2) return undefined;
  return Object.fromEntries(Object.entries(v).slice(0, 20).filter(([k]) => WORD.test(k)).map(([k, x]) => [k, plainValues(x, depth + 1)]).filter(([, x]) => x !== undefined));
}
const word = v => typeof v === 'string' && WORD.test(v) ? v : null;

// clock: wall-clock milliseconds. maxAttempts, maxStarts: the limits recover() goes by; use the same as the queue.
// open(file) -> DatabaseSync, replaced in tests to make statements fail.
function openFleetStore(file, {clock = Date.now, maxAttempts = 3, maxStarts = 20, maxHistory = MAX_HISTORY, open = f => new (require('node:sqlite').DatabaseSync)(f)} = {}) {
  const memory = file === ':memory:', wall = () => Math.floor(clock());
  let db, q, broken = null, epoch, nextJob, accepts = 0, fresh = true;
  try {
    if (!memory) fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
    db = open(file);
    // Before any other look at the file, so that the WAL index needs no shared memory and the lock is kept until close().
    db.exec('PRAGMA locking_mode = EXCLUSIVE');
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (version > SCHEMA.length) throw unavailable('newer_schema', true);
    if (version === 0 && db.prepare('SELECT count(*) AS n FROM sqlite_schema').get().n) throw unavailable('not_a_fleet_store', true);
    // Not with fs.open: closing any other handle on the file would drop this process's lock on it.
    if (!memory) try { fs.chmodSync(file, 0o600); } catch { /* not ours to change */ }
    const mode = db.prepare('PRAGMA journal_mode = WAL').get().journal_mode;
    if (mode !== 'wal' && !memory) throw unavailable('no_wal', true);
    db.exec('PRAGMA synchronous = FULL; PRAGMA secure_delete = ON; PRAGMA foreign_keys = ON');
    for (let v = version; v < SCHEMA.length; v++) tx(() => { db.exec(SCHEMA[v]); db.exec(`PRAGMA user_version = ${v + 1}`); });
    q = Object.fromEntries(Object.entries(SQL).map(([k, s]) => [k, db.prepare(s)]));
    tx(() => {
      db.exec('UPDATE meta SET epoch = epoch + 1'); // this also takes the write lock for good
      ({epoch, next_job: nextJob} = db.prepare('SELECT epoch, next_job FROM meta').get());
      log('coordinator_started', {detail: {epoch}});
      sweep(wall());
    });
  } catch (e) {
    try { db?.close(); } catch { /* the first error is the one to report */ }
    const reason = e.reason ?? (e.code === 'ERR_UNKNOWN_BUILTIN_MODULE' ? 'sqlite_missing' : nameOf(e));
    throw unavailable(reason === 'busy' ? 'in_use_by_another_coordinator' : reason, true, e);
  }

  /* ---------- transactions ---------- */

  // `clean` says that the file holds what it held before. A failure while writing is undone. A failed COMMIT is not so simple: after an
  // input/output error nobody knows what reached the disk. A full disk or a lock is refused before the commit mark is complete.
  function failed(e, stage) {
    const reason = nameOf(e);
    let undone = true;
    if (stage !== 'read') try { db.exec('ROLLBACK'); } catch (r) { undone = /no transaction is active/.test(r.message); } // SQLite may have rolled back by itself
    const clean = undone && HARMLESS.has(reason) && !(stage === 'commit' && reason !== 'full' && reason !== 'busy');
    if (!clean) broken = reason; // whoever goes on after this would build on something unknown
    return unavailable(reason, clean, e);
  }
  function tx(change) {
    if (broken) throw unavailable(broken, false);
    let stage = 'begin';
    try {
      db.exec('BEGIN IMMEDIATE'); stage = 'change';
      const out = change(); stage = 'commit';
      db.exec('COMMIT');
      return out;
    } catch (e) { throw failed(e, stage); }
  }
  function read(look) {
    if (broken) throw unavailable(broken, false);
    try { return look(); } catch (e) { throw failed(e, 'read'); }
  }
  const one = r => { if (Number(r.changes) !== 1) throw Object.assign(new Error('the job is not in the expected state'), {stale: true}); };

  /* ---------- helpers, always called inside a transaction ---------- */

  function log(type, {job = null, attempt = null, worker = null, detail = null} = {}) {
    const text = detail && JSON.stringify(plainValues(detail));
    const {lastInsertRowid} = q.event.run(wall(), type, job, attempt, worker, text && text !== '{}' && text.length <= 2000 ? text : null);
    q.trim.run(Number(lastInsertRowid) - maxHistory);
  }
  // A final job is kept for a day, and longer while a key still points to it.
  function sweep(at) { q.sweepKeys.run(at); q.sweepJobs.run(at - KEEP_MS); }
  const withAttempts = r => {
    const {outputStarted, attempt, weight, n, starts, planKey, ...rest} = r;
    return {...rest, state: r.state === 'assigned' ? 'running' : r.state, stored: true, attempts: starts, startedOutput: outputStarted === 1,
      attemptLog: q.attempts.all(r.id).map(a => ({...a, charged: a.charged === 1})),
      // What only the memory of the coordinator knew. The names are there so that a page can show both kinds of answer.
      mock: null, waitMs: null, arrivedAt: null, dispatchedAt: null, worker: null, phase: null, progress: null, engine: null, timing: {}, lifecycle: []};
  };

  return {
    get epoch() { return epoch; },
    get nextJob() { return nextJob; }, // number of the first job of this coordinator's life
    file,

    // j: what queue.js calls a row. key: {hash, body} from runtime/idempotency.js, or null.
    accepted(j, key = null) {
      fresh = false;
      tx(() => {
        const at = wall();
        if (++accepts % SWEEP_EVERY === 0) sweep(at);
        q.insert.run(j.id, j.n, j.recipe, j.inputTokens, j.sizeSource, j.tenant, j.priority, j.weight, j.deadlineMs, j.model, j.maxTokens, j.planKey, j.temperature, j.seed, at);
        one(q.next.run(j.n + 1, j.n));
        if (key) { q.oldKey.run(key.hash, at); q.newKey.run(key.hash, key.body, j.id, at, at + KEY_MS); }
        log('accepted', {job: j.id});
      });
    },
    // a: {worker, incarnation, attempt, why}
    assigned(j, a) {
      tx(() => {
        one(q.assign.run(a.attempt, j.starts, j.charged, j.id, j.starts));
        q.attempt.run(a.attempt, j.id, epoch, j.starts, a.worker, a.incarnation ?? null, wall());
        log('assigned', {job: j.id, attempt: a.attempt, worker: a.worker, detail: {why: a.why}});
      });
    },
    outputStarted(j, a) {
      tx(() => { one(q.output.run(j.id, a.attempt)); log('output_started', {job: j.id, attempt: a.attempt, worker: a.worker}); });
    },
    // why: {code, lost, charged}, or only the code. j.attempt is the attempt that is over, null if none had been assigned.
    requeued(j, why) {
      const {code, lost = true, charged = true} = typeof why === 'string' ? {code: why} : why;
      tx(() => {
        one(q.requeue.run(j.starts, j.charged, code, j.id, j.attempt));
        if (j.attempt) one(q.endAttempt.run(lost ? 'lost' : 'failed', charged ? 1 : 0, code, wall(), j.attempt));
        log('requeued', {job: j.id, attempt: j.attempt, worker: j.worker, detail: {code, charged}});
      });
    },
    final(j, state, code = null) {
      const {lost = false, charged = true, code: cause = code} = j.outcome ?? {};
      tx(() => {
        const at = wall();
        one(q.final.run(state, j.starts, j.charged, code, j.lastError, at, j.firstTextMs, j.totalMs, j.outputTokens, j.id, j.attempt));
        if (j.attempt) one(q.endAttempt.run(state === 'failed' && lost ? 'lost' : state, charged ? 1 : 0, cause, at, j.attempt));
        log(state, {job: j.id, attempt: j.attempt, worker: j.worker, detail: {code}});
      });
    },
    reset(ids) {
      tx(() => {
        const at = wall();
        for (const id of ids) { one(q.cancel.run(at, id)); q.cancelAttempt.run(at, id); }
        log('reset', {detail: {cancelled: ids.length}});
      });
    },

    // Once, before the first job of this life: decides what becomes of every job that was open when the last coordinator ended.
    // -> {queued: records for queue.restore(), oldest first; ended: [{id, error}]}
    recover() {
      if (!fresh) throw new Error('recover() must come before everything else, and only once');
      fresh = false;
      return tx(() => {
        const at = wall(), queued = [], ended = [];
        for (const r of q.open.all()) {
          const assigned = r.state === 'assigned', lastError = assigned ? RESTARTED : r.lastError;
          if (assigned) one(q.endAttempt.run('lost', 1, RESTARTED, at, r.attempt));
          const error = r.outputStarted ? 'interrupted_after_output' : r.charged >= maxAttempts || r.starts >= maxStarts ? 'attempts_exhausted'
            : r.recipe === 'private' ? 'resubmit_required' : null;
          one(q.recovered.run(error ? 'failed' : 'queued', error, lastError, error ? at : null, r.id, r.state, r.attempt));
          log('recovered', {job: r.id, attempt: r.attempt, detail: {as: error ?? 'queued'}});
          if (error) { ended.push({id: r.id, error}); continue; }
          // Also when this is the second restart in a row: the process that held the attempt may not have noticed the first one yet.
          const last = q.last.get(r.id), held = last?.state === 'lost' && last.why === RESTARTED;
          const {state, attempt, outputStarted, acceptedAt, endedAt, error: none, firstTextMs, totalMs, outputTokens, ...record} = r;
          queued.push({...record, lastError, ageMs: Math.max(0, at - acceptedAt),
            previous: held ? {attempt: last.attempt, worker: last.worker, incarnation: last.incarnation} : null});
        }
        return {queued, ended};
      });
    },

    job: id => read(() => { const r = q.job.get(id); return r ? withAttempts(r) : null; }),
    dead: (limit = 50) => read(() => q.dead.all(limit).map(withAttempts)),
    key: hash => read(() => { const r = q.key.get(hash, wall()); return r ? {...r} : null; }), // {body, job: id, createdAt}
    history: (after = 0, limit = 200) => read(() => q.history.all(after, limit).map(r => ({...r, detail: r.detail && JSON.parse(r.detail)}))),
    // Anything else worth keeping, such as a worker that was lost. Fields that are not listed here are dropped.
    note({type, id, attempt, worker, why, reason, from, to, next, because, as, message, ms, incarnation}) {
      if (!word(type) || type.length > 40) throw new TypeError('an event needs a short type');
      tx(() => log(type, {job: word(id), attempt: word(attempt), worker: word(worker), detail: {why, reason, from, to, next, because, as, message, ms, incarnation}}));
    },
    close() { if (broken === 'closed') return; broken = 'closed'; db.close(); },
  };
}
module.exports = {openFleetStore, KEY_MS, KEEP_MS, MAX_HISTORY};
