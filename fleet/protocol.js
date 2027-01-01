'use strict';
// What the coordinator and its workers say to each other: names, limits, times, and a strict check of every message
// (docs/FLEET.md sections 3, 5 and 6). Both sides use this file. Nothing here keeps state or does input or output.
const {createHash, timingSafeEqual} = require('node:crypto');
const {HttpError} = require('../runtime/errors');

const VERSION = 1;
const LIMITS = Object.freeze({bodyBytes: 256 * 1024, batchBytes: 128 * 1024, textBytes: 32 * 1024, backlogBytes: 256 * 1024, events: 64,
  places: 64, backendPlaces: 1024, models: 64, holding: 256, promptChars: 200000, startsPerJob: 20, goneWorkers: 50});
// leaseMs and the three before it: section 5. startMs: a start that nobody confirmed. marginMs: how much longer than its lease a silent
// worker may still burden its backend. pauseMs: a timer this late means that the coordinator itself was asleep.
// keepMs: how long a worker that is gone stays on display, and how long its models count as known.
const TIMES = Object.freeze({heartbeatMs: 1000, suspectMs: 2500, selfStopMs: 5000, leaseMs: 6000, startMs: 3000, marginMs: 2000,
  pauseMs: 2000, pingMs: 1000, silentMs: 2500, requestMs: 2000, stuckMs: 5000, keepMs: 600000});
// Error codes of the internal protocol with their HTTP status.
const CODES = Object.freeze({invalid_message: 400, unauthorized: 401, wrong_kind: 409, id_in_use: 409, session_ended: 410, too_large: 413,
  wrong_version: 426, store_unavailable: 503});
const refuse = (code, message) => new HttpError(CODES[code], code, message);

function checkTimes(times) {
  const out = {...TIMES}, bad = message => new HttpError(400, 'invalid_times', message);
  for (const [k, v] of Object.entries(times ?? {})) {
    if (!Object.hasOwn(TIMES, k)) throw bad(`unknown time ${k}; known are ${Object.keys(TIMES).join(', ')}`);
    if (v === undefined) continue;
    if (!Number.isInteger(v) || v < (k === 'marginMs' ? 0 : 1) || v > 3600000) throw bad(`${k} must be a whole number of milliseconds, at most one hour`);
    out[k] = v;
  }
  if (!(out.heartbeatMs * 2 < out.suspectMs && out.suspectMs < out.selfStopMs && out.selfStopMs < out.leaseMs))
    throw bad('times must satisfy heartbeatMs * 2 < suspectMs < selfStopMs < leaseMs, otherwise a worker may still run what was given to another one');
  return Object.freeze(out);
}

/* ---------- attempt ids: <jobId>.<epoch>.<n> ---------- */

// Written in exactly one way (no leading zeros), because an id is compared as text.
const ATTEMPT = /^([\w-]{1,64})\.(0|[1-9]\d{0,11})\.([1-9]\d{0,8})$/;
function parseAttempt(s) {
  const m = typeof s === 'string' ? ATTEMPT.exec(s) : null;
  return m && {job: m[1], epoch: Number(m[2]), n: Number(m[3])};
}
function attemptId(job, epoch, n) {
  const id = `${job}.${epoch}.${n}`;
  if (!parseAttempt(id)) throw new TypeError('an attempt needs a job id, an epoch and a number from 1');
  return id;
}

/* ---------- checks ---------- */

// Each check takes (value, name) and returns a clean copy or throws. Messages name the field and never repeat what was in it.
const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const bad = message => refuse('invalid_message', message);
const rule = (ok, wanted) => (v, name) => { if (!ok(v)) throw bad(`${name} must be ${wanted}`); return v; };
const whole = (lo, hi = Number.MAX_SAFE_INTEGER) => rule(v => Number.isSafeInteger(v) && v >= lo && v <= hi, hi === Number.MAX_SAFE_INTEGER ? `a whole number from ${lo}` : `a whole number ${lo}..${hi}`);
const match = (re, wanted) => rule(v => typeof v === 'string' && re.test(v), wanted);
const oneOf = list => rule(v => list.includes(v), 'one of ' + list.join(', '));
const list = (most, item) => (v, name) => {
  if (!Array.isArray(v) || v.length > most) throw bad(`${name} must be a list of at most ${most}`);
  return v.map((x, i) => item(x, `${name}[${i}]`));
};
const distinct = check => (v, name) => [...new Set(check(v, name))];
// An optional field may be missing or null, which mean the same, and is then left out of the copy.
const object = (required, optional = {}) => (v, name = 'message') => {
  if (!plain(v)) throw bad(`${name} must be an object`);
  const out = {};
  for (const k of Object.keys(v)) if (!Object.hasOwn(required, k) && !Object.hasOwn(optional, k)) throw bad(`${name} has an unknown field${/^\w{1,40}$/.test(k) ? ' ' + k : ''}`);
  for (const [k, check] of Object.entries(required)) {
    if (!Object.hasOwn(v, k)) throw bad(`${name}.${k} is missing`);
    out[k] = check(v[k], `${name}.${k}`);
  }
  for (const [k, check] of Object.entries(optional)) if (Object.hasOwn(v, k) && v[k] !== null && v[k] !== undefined) out[k] = check(v[k], `${name}.${k}`);
  return out;
};
// An object whose other fields depend on its `type`.
const byType = (types, common) => {
  const full = Object.fromEntries(Object.entries(types).map(([type, [required = {}, optional = {}, own = common]]) => [type, object({type: v => v, ...own, ...required}, optional)]));
  return (v, name = 'message') => {
    if (!plain(v)) throw bad(`${name} must be an object`);
    if (typeof v.type !== 'string' || !Object.hasOwn(full, v.type)) throw bad(`${name}.type must be one of ${Object.keys(types).join(', ')}`);
    return full[v.type](v, name);
  };
};

const flag = rule(v => typeof v === 'boolean', 'true or false');
const amount = rule(v => Number.isFinite(v) && v >= 0, 'a number from 0');
const speed = rule(v => Number.isFinite(v) && v > 0, 'a number above 0');
const hex = match(/^[0-9a-f]{32}$/, '32 hexadecimal digits');
const label = match(/^[^\x00-\x1f\x7f]{1,200}$/, '1 to 200 printable characters'); // names of models and backends; a model file may have any name
const code = match(/^[\w.-]{1,40}$/, 'a short code');
const attempt = rule(v => parseAttempt(v) !== null, 'an attempt id');
const text = most => rule(v => typeof v === 'string' && Buffer.byteLength(v) <= most, `text of at most ${most} bytes`);
const workerId = match(/^[a-z0-9-]{1,32}$/, '1 to 32 small letters, digits or dashes');
const holding = distinct(list(LIMITS.holding, attempt));
const KINDS = Object.freeze(['synthetic', 'llama', 'ollama']);
const REJECTIONS = Object.freeze(['full', 'draining', 'not_ready', 'model']);

const registration = object({workerId, incarnation: hex, places: whole(0, LIMITS.places), models: distinct(list(LIMITS.models, label)), kind: oneOf(KINDS),
  backend: object({id: label, places: whole(1, LIMITS.backendPlaces)}), ready: flag, holding},
{replaces: hex, stopped: holding, rates: object({}, {inputRate: speed, outputRate: speed})});
function register(v) {
  const m = registration(v);
  if (m.replaces === m.incarnation) throw bad('message.replaces must name another process');
  return m;
}
const heartbeat = object({session: hex, n: whole(1), ready: flag, places: whole(0, LIMITS.places), holding, draining: flag, seen: whole(0),
  stats: object({active: whole(0), done: whole(0), failed: whole(0)}, {inputRate: amount, outputRate: amount, rssMB: amount})}); // no speed before something was measured
const EVENTS = {
  accepted: [], rejected: [{reason: oneOf(REJECTIONS)}], headers: [], progress: [{processed: amount, total: amount}],
  text: [{text: text(LIMITS.textBytes)}, {tokens: whole(0)}],
  usage: [{}, {promptTokens: amount, cachedTokens: amount, outputTokens: amount, loadMs: amount, promptEvalMs: amount, evalMs: amount, finishReason: code}],
  done: [], failed: [{code, retryable: flag}], cancelled: []};
const FINAL = Object.freeze(['rejected', 'done', 'failed', 'cancelled']); // after one of these an attempt has nothing more to say
const events = object({session: hex, events: list(LIMITS.events, byType(EVENTS, {attempt, seq: whole(1)}))});
const leave = object({session: hex});

const job = object({id: match(/^[\w-]{1,64}$/, 'a job id'), inputTokens: whole(0)}, {prompt: rule(v => typeof v === 'string' && v.length <= LIMITS.promptChars, 'text'),
  model: label, maxTokens: whole(1), planKey: match(/^[\w.:-]{1,100}$/, 'a short key'), predictedOutput: amount, timeoutMs: speed,
  generation: object({}, {temperature: amount, seed: whole(0), stop: list(4, text(1024)), ignoreEos: flag})});
const c = whole(1);
const commandShape = byType({start: [{attempt, job}], cancel: [{attempt}], drain: [], resume: [], ping: [{}, {}, {}]}, {c});
function command(v) {
  const m = commandShape(v);
  if (m.type === 'start' && parseAttempt(m.attempt).job !== m.job.id) throw bad('message.attempt belongs to another job');
  return m;
}
const check = Object.freeze({register, heartbeat, events, leave, command});

// Is this the header `authorization: Bearer <token>`? Takes the same time whatever is wrong: hashes have one length and are compared whole.
function authorized(header, token) {
  const sha = s => createHash('sha256').update(s).digest();
  const given = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : '';
  const same = timingSafeEqual(sha(given), sha(String(token ?? '')));
  return same && given !== '';
}

module.exports = {VERSION, LIMITS, TIMES, CODES, KINDS, REJECTIONS, FINAL, checkTimes, attemptId, parseAttempt, check, refuse, authorized};
