'use strict';
// Remembers which job an Idempotency-Key created, so that a repeated request never creates a second one. Memory only,
// bounded in number and age, unless a store is given. A request body is kept as a hash, never as text.
//
// store: fleet/store.js. Then the store alone is asked and nothing is kept here. The key is stored in the same transaction as the job,
// so a crash can leave neither a job without its key nor a key without its job.
const {createHash} = require('node:crypto');
const {HttpError} = require('./errors');
const {isFinal} = require('./lifecycle');

function createIdempotency({maxKeys = 1000, ttlMs = 600000, now = Date.now, store = null} = {}) {
  const keys = new Map(), byJob = new Map(); // key -> entry, oldest first; job id -> the same entry
  const canonical = body => JSON.stringify(Object.keys(body).sort().map(k => [k, body[k]])), sha = text => createHash('sha256').update(text).digest('base64');
  const digest = body => sha(canonical(body));
  function stored(key, body, create) {
    // The body is hashed together with the key, which is not stored itself: a short prompt could otherwise be guessed from its hash.
    const ours = {hash: sha(key), body: sha(JSON.stringify([key, canonical(body)]))}, seen = store.key(ours.hash);
    if (seen && seen.body !== ours.body) throw conflict();
    return seen ? {job: store.job(seen.job), replayed: true} : {job: create(ours), replayed: false};
  }
  const conflict = () => new HttpError(409, 'idempotency_conflict', 'this Idempotency-Key was already used with a different body');
  function sweep() {
    for (const [key, e] of keys) {
      if (now() - e.at < ttlMs && keys.size <= maxKeys) break;
      keys.delete(key); byJob.delete(e.job.id);
    }
  }
  return {
    get size() { return keys.size; },
    // create() makes the job and returns it. Nothing here waits, so two requests with one key cannot both get past the
    // lookup. A request that is refused throws before it is remembered, and may be repeated with the same key.
    // With a store, create(key) must pass its argument on: queue.submit(spec, {key}).
    once(key, body, create) {
      if (!/^[\x21-\x7e]{1,200}$/.test(key)) throw new HttpError(400, 'invalid_idempotency_key', 'Idempotency-Key must be 1..200 printable characters without spaces');
      if (store) return stored(key, body, create);
      sweep();
      const hash = digest(body), seen = keys.get(key);
      if (seen && seen.hash !== hash) throw conflict();
      if (seen) return {job: seen.job, replayed: true};
      const entry = {hash, at: now(), job: create()};
      keys.set(key, entry); byJob.set(entry.job.id, entry);
      sweep();
      return {job: entry.job, replayed: false};
    },
    // The queue forgets old jobs; keep the last view so that a late repeat still gets its answer.
    observe(ev, inspect) {
      if (ev.type === 'reset') { for (const e of keys.values()) if (!isFinal(e.job.state)) e.job = {...e.job, state: 'cancelled'}; return; }
      const e = ['completion', 'cancellation', 'job_error'].includes(ev.type) && byJob.get(ev.id);
      if (e) e.job = inspect(ev.id) ?? e.job;
    },
  };
}
module.exports = {createIdempotency};
