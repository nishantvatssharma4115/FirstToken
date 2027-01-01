'use strict';
// Puts the parts of a fleet together for the gateway, in the order that docs/FLEET.md section 8 asks for: the store first (it takes the
// lock and starts a new life), then what was left from the last life, and only then the listeners.
const fs = require('node:fs');
const path = require('node:path');
const {randomBytes} = require('node:crypto');
const {openFleetStore} = require('./store');
const {createRegistry} = require('./registry');
const {createRouter} = require('./router');
const {createFleet} = require('./fleet');
const {HttpError} = require('../runtime/errors');

const SYNTHETIC_RATES = {inputRate: 4000, outputRate: 1000 / 30}; // of one worker with speed 1: a quarter of a millisecond per token read, 30 ms per piece
const MAX_ATTEMPTS = 3;

// Whoever can read this file can give the coordinator workers, so only its owner may.
function tokenFrom(file) {
  fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
  try { fs.writeFileSync(file, randomBytes(32).toString('hex') + '\n', {flag: 'wx', mode: 0o600}); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  const token = fs.readFileSync(file, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(token)) throw new Error(`${file} does not hold a token; delete it to get a new one`);
  return token;
}

// The launcher is the parent process, reached over IPC. It alone starts, stops and disturbs worker processes.
function createLauncherLink(proc = process, {timeoutMs = 8000} = {}) {
  if (typeof proc.send !== 'function') return null;
  const waiting = new Map(); let n = 0;
  const STATUS = {unknown_worker: 404, not_possible: 409, invalid_request: 400};
  proc.on('message', m => {
    const w = m?.type === 'lab' && waiting.get(m.n);
    if (!w) return;
    waiting.delete(m.n); clearTimeout(w.timer);
    if (m.ok) w.resolve(m.result ?? {}); else w.reject(new HttpError(STATUS[m.code] ?? 500, String(m.code), String(m.message)));
  });
  return {
    ready: ports => proc.send({type: 'ready', ...ports}),
    ask: (action, args) => new Promise((resolve, reject) => {
      if (!proc.connected) return reject(new HttpError(409, 'no_launcher', 'the launcher has gone'));
      const timer = setTimeout(() => { waiting.delete(n0); reject(new HttpError(504, 'no_answer', 'the launcher did not answer')); }, timeoutMs), n0 = ++n;
      waiting.set(n0, {resolve, reject, timer});
      proc.send({...args, type: 'lab', n: n0, action});
    }),
  };
}

const LAB = {add: ['speed', 'places', 'models'], kill: ['workerId'], restart: ['workerId'], isolate: ['workerId', 'ms'], freeze: ['workerId', 'ms'], slow: ['workerId', 'factor'],
  drain: ['workerId'], resume: ['workerId'], 'restart-coordinator': []};

function createCoordinator({file, kind = 'synthetic', rates = kind === 'synthetic' ? SYNTHETIC_RATES : undefined, routing, seed, port = 8788, token, times, link = null, clock, wallClock = Date.now, open, context = null} = {}) {
  const store = openFleetStore(file, {clock: wallClock, maxAttempts: MAX_ATTEMPTS, ...(open ? {open} : {})}); // open: for tests of a failing disk
  let registry, router, fleet;
  try {
    registry = createRegistry({times, clock}); router = createRouter({strategy: routing, seed});
    fleet = createFleet({store, registry, router, kind, rates, port, token, clock});
  } catch (e) { store.close(); throw e; }
  // Room for a prompt in one place of the model server, so that demonstration sizes can be scaled to it. The coordinator never asks the server itself.
  if (context) fleet.roomFor = maxTokens => context - (maxTokens ?? 1024) - 16;
  const T = registry.times;
  let recovery = null, queue = null, stopped = false;

  return {
    worker: fleet, store,
    // What the queue needs to know about a fleet. The rest of its settings are the same as ever.
    queueOptions: {journal: store, maxRetries: MAX_ATTEMPTS - 1, breakerThreshold: 0, stopGraceMs: T.leaseMs + 3000, minTimeoutMs: T.leaseMs + 1},
    // Once, before any request can come in.
    attach(q) {
      queue = q;
      const left = store.recover(), count = code => left.ended.filter(e => e.error === code).length;
      if (left.queued.length || left.ended.length) recovery = {restored: left.queued.length, resubmit: count('resubmit_required'), interrupted: count('interrupted_after_output'),
        exhausted: count('attempts_exhausted'), at: wallClock()};
      fleet.onEvent((type, data) => {
        if (stopped) return;
        queue.emit(type, data);
        if (type === 'stale') return; // counted, but not worth a write to the disk each
        try { store.note({type, ...data}); } catch (e) { if (e.clean !== true) queue.fail(e); } // a note may be missing, a broken store may not go on
      });
      queue.restore(left, {waitMs: T.leaseMs});
    },
    listen: () => fleet.listen(),
    halt: error => fleet.halt(error),
    snapshot: () => fleet.snapshot({launcher: !!link, recovery}),
    setRouting: strategy => fleet.setRouting(strategy),
    async lab(body) {
      const {action, ...args} = body;
      if (typeof action !== 'string' || !Object.hasOwn(LAB, action)) throw new HttpError(400, 'invalid_request', 'action must be one of ' + Object.keys(LAB).join(', '));
      for (const k of Object.keys(args)) if (!LAB[action].includes(k)) throw new HttpError(400, 'unknown_field', `${action} takes only: ${LAB[action].join(', ') || 'nothing'}`);
      if (LAB[action].includes('workerId') && !/^[a-z0-9-]{1,32}$/.test(args.workerId ?? '')) throw new HttpError(400, 'invalid_request', 'workerId is needed');
      if (action === 'drain' || action === 'resume') { fleet[action](args.workerId); return {workerId: args.workerId}; }
      if (!link) throw new HttpError(409, 'no_launcher', 'these controls need the launcher: node fleet/launcher.mjs');
      return link.ask(action, args);
    },
    async close() { stopped = true; await fleet.close(); store.close(); },
  };
}
module.exports = {createCoordinator, createLauncherLink, tokenFrom, SYNTHETIC_RATES, MAX_ATTEMPTS};
