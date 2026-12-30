'use strict';
// Worker slots: the one place that knows how many worker.run() calls are executing.
//   idle -> busy -> idle                the call settled by itself
//   idle -> busy -> stopping -> idle    we asked it to stop; the slot returns only once the call has settled
// A slot is never reused because an abort was *requested*. A call that has not settled `stopGraceMs` after the request
// marks its slot `stuck`: out of service for as long as the call runs. The live queue and a policy comparison share one
// pool, so neither can start work next to a call the other one left behind.
function createSlots({size = 1, clock = () => performance.now(), stopGraceMs = 5000} = {}) {
  let slots = [];
  const watchers = new Set(); // fn('free' | 'stuck', slot)
  // The lowest free number is reused. A number stays taken for as long as its call is running, stopping included.
  const number = s => Number(s.id.slice(1)), sort = () => slots.sort((a, b) => number(a) - number(b));
  const lowestFree = () => { let n = 1; while (slots.some(s => number(s) === n)) n++; return n; };
  const add = () => { slots.push({id: 'w' + lowestFree(), state: 'idle', jobId: null, since: clock(), busySince: 0, busyTotal: 0,
    completed: 0, failed: 0, stuck: false, quiet: false, timer: null}); sort(); };
  for (let i = 0; i < size; i++) add();
  const tell = (what, slot) => { for (const fn of [...watchers]) fn(what, slot); };
  const executing = () => slots.filter(s => s.state !== 'idle').length;
  function release(slot) {
    clearTimeout(slot.timer);
    slot.busyTotal += clock() - slot.busySince;
    Object.assign(slot, {state: 'idle', jobId: null, since: clock(), stuck: false, timer: null});
  }
  // A slot that kept a high number only because it was slow to stop takes a lower one once it is idle.
  function settleNumber(slot) {
    const n = lowestFree();
    if (slot.state === 'idle' && slots.includes(slot) && n < number(slot)) { slot.id = 'w' + n; sort(); }
  }
  return {
    stopGraceMs,
    get size() { return slots.length; },
    get active() { return executing(); },
    get list() { return slots; },
    get vacating() { return slots.filter(s => s.state === 'stopping' && !s.stuck).length; }, // expected back soon
    idle: accept => slots.find(s => s.state === 'idle' && (!accept || accept(s))) || null,
    // onSettled(error | null) runs once the slot is idle again, before watchers hear that it is free.
    run(slot, jobId, call, onSettled) {
      if (slot.state !== 'idle') throw new Error(`slot ${slot.id} is ${slot.state}`);
      const t = clock();
      Object.assign(slot, {state: 'busy', jobId, since: t, busySince: t, quiet: false});
      let p;
      try { p = Promise.resolve(call()); } catch (e) { p = Promise.reject(e); }
      const settle = error => { release(slot); try { onSettled(error); } finally { settleNumber(slot); tell('free', slot); } };
      p.then(() => settle(null), e => settle(e ?? new Error('worker rejected')));
    },
    // `quiet`: the job's queue no longer cares (reset), so no event is due when the call ends.
    stopping(slot, {quiet = false} = {}) {
      if (slot.state === 'idle') return;
      slot.quiet = quiet;
      if (slot.state === 'stopping') return;
      slot.state = 'stopping'; slot.since = clock();
      slot.timer = setTimeout(() => { slot.stuck = true; tell('stuck', slot); }, stopGraceMs);
      slot.timer.unref?.();
    },
    resize(n) { // only idle slots can go; the caller checks that enough of them are
      const drop = slots.filter(s => s.state === 'idle').slice(-Math.max(0, slots.length - n) || slots.length);
      slots = slots.filter(s => !drop.includes(s));
      while (slots.length < n) add();
    },
    watch(fn) { watchers.add(fn); return () => watchers.delete(fn); },
    settled(timeoutMs = stopGraceMs) { // true once nothing is executing, false after timeoutMs
      if (!executing()) return Promise.resolve(true);
      return new Promise(resolve => {
        const end = ok => { clearTimeout(timer); watchers.delete(check); resolve(ok); };
        const check = () => { if (!executing()) end(true); };
        const timer = setTimeout(() => end(false), timeoutMs);
        watchers.add(check);
      });
    },
  };
}
module.exports = {createSlots};
