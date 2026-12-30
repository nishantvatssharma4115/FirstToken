'use strict';
// OPT-IN bounded experiment history (Node built-ins only). Off unless a file path is given.
// Stored per run: settings, model id, seed, burst sizes (numbers) and aggregate metrics (numbers).
// NEVER stored: prompts, secrets, model output, job error text, job ids. Every record is rebuilt from a
// whitelist, both on save and on load, so a tampered file cannot smuggle text back into the API.
const fs = require('node:fs');
const {runComparison, DEFAULT_POLICIES} = require('./compare');
const {HttpError, POLICIES} = require('./queue');

const VERSION = 1, MAX_RECORDS = 50, MAX_BYTES = 256 * 1024;
const POLICY_SET = new Set(Object.keys(POLICIES));
const METRIC_SET = new Set(['firstTextMs', 'waitMs', 'totalMs']);
const ID_RE = /^[A-Za-z0-9._:\/-]{1,64}$/;
const REC_RE = /^run-\d{6}$/;

const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const int = (v, lo, hi) => (Number.isInteger(v) && v >= lo && v <= hi ? v : null);

// Whitelist rebuild. Returns null when the record is not acceptable.
function sanitize(r) {
  if (!r || typeof r !== 'object') return null;
  const seq = int(r.seq, 1, 1e9), cap = int(r.cap, 0, 1000);
  if (seq === null || cap === null || !REC_RE.test(r.id) || r.id !== 'run-' + String(seq).padStart(6, '0')) return null;
  if (typeof r.model !== 'string' || !ID_RE.test(r.model) || !METRIC_SET.has(r.metric)) return null;
  if (!Array.isArray(r.policies) || r.policies.length < 2 || r.policies.length > POLICY_SET.size || !r.policies.every(p => POLICY_SET.has(p)) || new Set(r.policies).size !== r.policies.length) return null;
  if (!Array.isArray(r.burst) || r.burst.length < 1 || r.burst.length > 50) return null;
  const burst = r.burst.map(x => int(x, 1, 1e7));
  if (burst.includes(null)) return null;
  const seed = r.seed === null ? null : int(r.seed, 0, 2 ** 32 - 1);
  if (r.seed !== null && seed === null) return null;
  if (typeof r.savedAt !== 'string' || !/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(r.savedAt)) return null;
  const summary = {};
  for (const p of r.policies) {
    const s = r.summary && r.summary[p];
    if (!s || typeof s !== 'object') return null;
    const order = Array.isArray(s.startOrder) ? s.startOrder.slice(0, 50).map(x => (x === null ? null : int(x, 0, 1e6))) : [];
    summary[p] = {done: int(s.done, 0, 1e6), failed: int(s.failed, 0, 1e6), cancelled: int(s.cancelled, 0, 1e6),
      incomplete: int(s.incomplete, 0, 1e6), doneWithoutVisibleText: int(s.doneWithoutVisibleText, 0, 1e6),
      metFirstTokenGoal: int(s.metFirstTokenGoal, 0, 1e6), medianWaitMs: num(s.medianWaitMs), medianFirstTextMs: num(s.medianFirstTextMs),
      maxBypassed: int(s.maxBypassed, 0, 1e6), wins: int(s.wins, 0, 1e6), losses: int(s.losses, 0, 1e6), startOrder: order};
    const c = summary[p];
    if ([c.done, c.failed, c.cancelled, c.incomplete, c.doneWithoutVisibleText, c.metFirstTokenGoal, c.maxBypassed, c.wins, c.losses].includes(null)) return null;
  }
  return {id: r.id, seq, savedAt: r.savedAt, model: r.model, mock: r.mock === true, seed, burst, cap, metric: r.metric,
    policies: r.policies.slice(), summary};
}

// Build a record from a runComparison() result. Reads numbers only.
function buildRecord(result, {seq, model, savedAt}) {
  const summary = {};
  for (const p of result.policies) {
    const s = result.summary[p];
    summary[p] = {done: s.done, failed: s.failed, cancelled: s.cancelled, incomplete: s.incomplete.length,
      doneWithoutVisibleText: s.doneWithoutVisibleText, metFirstTokenGoal: s.metFirstTokenGoal, medianWaitMs: s.medianWaitMs,
      medianFirstTextMs: s.medianFirstTextMs, maxBypassed: s.maxBypassed, wins: s.wins, losses: s.losses,
      startOrder: result.jobs.map(j => j.results[p].startOrder)};
  }
  return sanitize({id: 'run-' + String(seq).padStart(6, '0'), seq, savedAt, model, mock: result.mock, seed: result.seed,
    burst: result.burst, cap: result.cap, metric: result.metric, policies: result.policies, summary});
}

function modelIdOf(worker) {
  const m = worker && (worker.modelId || worker.model);
  if (typeof m === 'string' && ID_RE.test(m)) return m;
  return worker && worker.mock ? 'mock-worker' : 'unknown';
}

function createHistory({file = null, maxRecords = MAX_RECORDS, maxBytes = MAX_BYTES, clock = () => new Date()} = {}) {
  if (!Number.isInteger(maxRecords) || maxRecords < 1 || maxRecords > 500) throw new Error('maxRecords must be 1..500');
  if (!Number.isInteger(maxBytes) || maxBytes < 1024) throw new Error('maxBytes must be >= 1024');
  let records = [], nextSeq = 1;
  const status = {enabled: !!file, loaded: 0, dropped: 0, corrupt: false, writeError: false};

  const persist = () => {
    if (!file) return;
    try {
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({kind: 'firstoken-history', version: VERSION, records}), {mode: 0o600});
      fs.renameSync(tmp, file);
      status.writeError = false;
    } catch { status.writeError = true; } // history is best effort; never break the queue
  };
  const quarantine = () => {
    status.corrupt = true;
    try { fs.renameSync(file, file + '.corrupt'); } catch { /* leave it */ }
  };

  if (file) {
    let raw = null;
    try { raw = fs.statSync(file).size > maxBytes * 2 ? 'TOO_BIG' : fs.readFileSync(file, 'utf8'); } catch { /* absent: fresh start */ }
    if (raw !== null) {
      try {
        if (raw === 'TOO_BIG') throw 0;
        const d = JSON.parse(raw);
        if (!d || d.kind !== 'firstoken-history' || d.version !== VERSION || !Array.isArray(d.records)) throw 0;
        const seen = new Set();
        for (const r of d.records) {
          const c = sanitize(r);
          if (c && !seen.has(c.id)) { seen.add(c.id); records.push(c); } else status.dropped++;
        }
        records.sort((a, b) => a.seq - b.seq);
        if (records.length > maxRecords) { status.dropped += records.length - maxRecords; records = records.slice(-maxRecords); }
        status.loaded = records.length;
        nextSeq = records.reduce((m, r) => Math.max(m, r.seq), 0) + 1;
      } catch { records = []; nextSeq = 1; quarantine(); }
    }
  }

  const trim = () => {
    while (records.length > maxRecords) records.shift();
    while (records.length > 1 && Buffer.byteLength(JSON.stringify(records)) > maxBytes) records.shift();
  };

  return {
    get enabled() { return !!file; },
    status: () => ({...status, count: records.length, maxRecords}),
    list: () => records.map(r => structuredClone(r)),
    get: id => { const r = records.find(x => x.id === id); return r ? structuredClone(r) : null; },
    // Save one comparison. Returns the stored record, or null when disabled / unacceptable.
    record(result, worker) {
      if (!file) return null;
      const rec = buildRecord(result, {seq: nextSeq, model: modelIdOf(worker), savedAt: clock().toISOString()});
      if (!rec) return null;
      nextSeq++; records.push(rec); trim(); persist();
      return structuredClone(rec);
    },
    clear() { records = []; persist(); },
  };
}

// Re-run a stored experiment with its seed and settings on a fresh queue (not saved again).
// Timings differ between runs; the deterministic parts (burst and start order) are compared.
async function replay(rec, {worker, now, runTimeoutMs, timeoutMs, slots, signal, estimator} = {}) {
  if (!rec) throw new HttpError(404, 'not_found', 'unknown history record');
  const result = await runComparison({worker, now, seed: rec.seed === null ? undefined : rec.seed,
    count: rec.seed === null ? undefined : rec.burst.length, cap: rec.cap, metric: rec.metric, policies: rec.policies, runTimeoutMs, timeoutMs, slots, signal, estimator});
  const sameBurst = JSON.stringify(result.burst) === JSON.stringify(rec.burst);
  const orderMatches = {};
  for (const p of rec.policies) orderMatches[p] = JSON.stringify(result.jobs.map(j => j.results[p].startOrder)) === JSON.stringify(rec.summary[p].startOrder);
  return {id: rec.id, sameBurst, orderMatches, deterministicMatch: sameBurst && Object.values(orderMatches).every(Boolean),
    original: rec, replay: result};
}

module.exports = {createHistory, replay, sanitize, buildRecord, modelIdOf, MAX_RECORDS, MAX_BYTES, DEFAULT_POLICIES};
