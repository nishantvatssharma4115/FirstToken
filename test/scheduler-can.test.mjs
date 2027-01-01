// pop(now, can): the rule chooses among the requests that can run now. Without can, and with one that always says yes, nothing changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import {POLICIES, createScheduler} from '../scheduler/index.mjs';

const IDS = Object.keys(POLICIES), CTX = {inputRate: 12000, outputRate: 100, workers: 2, defaultOutput: 50};
function rng(seed) { // mulberry32
  return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
const int = (r, lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
function ticket(r, id, arrival) {
  const t = {id, arrival, inputTokens: int(r, 0, 12) * 500}, k = int(r, 0, 3);
  if (r() < .8) { t.predictedOutput = int(r, 1, 40) * 10; if (r() < .8) { t.predictedLow = t.predictedOutput / 2; t.predictedHigh = t.predictedOutput * int(r, 1, 5); } }
  if (r() < .6) t.deadline = arrival + int(r, 50, 3000);
  if (r() < .7) t.priority = int(r, 0, 3);
  if (r() < .8) { t.tenant = 't' + k; t.weight = 1 + k; }
  if (r() < .2) t.passed = int(r, 0, 4);
  return t;
}
const yes = () => true;

for (const id of IDS) test(`${id}: pop(now, () => true) is pop(now), with the same order, counts and charges`, () => {
  let decisions = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const r = rng(seed), a = createScheduler(id, {}, CTX), b = createScheduler(id, {}, CTX), waiting = new Set(), out = []; let now = 0, n = 0;
    for (let step = 0; step < 150; step++) {
      now += int(r, 0, 300);
      const roll = r();
      if (roll < .5) { const k = int(r, 1, 1e9); a.push(ticket(rng(k), n, now), now); b.push(ticket(rng(k), n, now), now); waiting.add(n++); }
      else if (roll < .85) {
        assert.equal(a.peek(now), b.peek(now, yes)); assert.deepEqual(a.explain(now), b.explain(now, yes));
        const x = a.pop(now), y = b.pop(now, yes); decisions++;
        assert.deepEqual(x, y); // the whole ticket, `passed` included
        if (x) { waiting.delete(x.id); out.push([x, y]); }
      } else if (roll < .93 && out.length) { // finished ones are charged in the same way
        const [x, y] = out.splice(int(r, 0, out.length - 1), 1)[0], used = r() < .5 ? {outputTokens: int(r, 1, 400)} : {usedMs: int(r, 0, 4000)};
        a.onComplete(x, now, used); b.onComplete(y, now, used);
      } else if (waiting.size) { const gone = [...waiting][int(r, 0, waiting.size - 1)]; assert.deepEqual(a.remove(gone), b.remove(gone)); waiting.delete(gone); }
      assert.deepEqual(a.tickets(), b.tickets());
      assert.deepEqual(a.explain(now), b.explain(now)); // includes the accounts of the fair rule and the mode of the adaptive one
    }
  }
  assert.ok(decisions > 2000, `only ${decisions} decisions`);
});

for (const id of IDS) test(`${id}: whoever cannot run keeps its place and its count, and nobody is lost`, () => {
  for (let seed = 1; seed <= 40; seed++) {
    const r = rng(seed), s = createScheduler(id, {}, CTX), waiting = new Set(), left = []; let now = 0, n = 0;
    for (let step = 0; step < 150; step++) {
      now += int(r, 0, 300);
      if (r() < .5) { s.push(ticket(r, n, now), now); waiting.add(n++); continue; }
      const open = new Set([...waiting].filter(() => r() < .5)), can = t => open.has(t.id), before = new Map(s.tickets().map(t => [t.id, t.passed]));
      const place = s.tickets().map(t => t.id), next = s.peek(now, can), why = s.explain(now, can), got = s.pop(now, can);
      assert.equal(got?.id ?? null, next); assert.equal(why.chosen, next);
      assert.deepEqual(new Set(why.order.filter(o => o.blocked).map(o => o.id)), new Set([...waiting].filter(x => !open.has(x))));
      assert.equal(why.order.length, waiting.size);
      if (!open.size) { assert.equal(got, null); assert.equal(s.size, waiting.size); continue; }
      assert.ok(open.has(got.id)); waiting.delete(got.id); left.push(got.id);
      for (const t of s.tickets()) assert.equal(t.passed - before.get(t.id), open.has(t.id) && place.indexOf(t.id) < place.indexOf(got.id) ? 1 : 0);
      assert.deepEqual(s.tickets().map(t => t.id), place.filter(x => x !== got.id));
      if (r() < .7) s.onComplete(got, now, {outputTokens: 30});
    }
    while (waiting.size) { const got = s.pop(now); assert.ok(waiting.delete(got.id)); left.push(got.id); }
    assert.equal(new Set(left).size, n);
  }
});

// For rules that only look at the waiting requests, choosing among some of them is the same as never having heard of the others.
for (const id of ['fifo', 'short', 'simple', 'sjf', 'guarded', 'srpt', 'aging', 'priority', 'robust']) test(`${id}: the choice is the one it would make if the others were not there`, () => {
  for (let seed = 1; seed <= 200; seed++) {
    const r = rng(seed), all = createScheduler(id, {}, CTX), some = createScheduler(id, {}, CTX), now = 9000;
    for (let n = 0; n < 20; n++) { const t = ticket(r, n, n * 400), open = r() < .5; t.open = open; all.push({...t}, t.arrival); if (open) some.push({...t}, t.arrival); }
    for (;;) { const a = all.pop(now, t => t.open), b = some.pop(now); assert.equal(a?.id, b?.id); assert.equal(a?.passed, b?.passed); if (!a) break; }
  }
});

test('a request at its bypass limit does not stop the others while it cannot run, and does as soon as it can', () => {
  const s = createScheduler('simple', {cap: 1}, CTX), add = (id, inputTokens, arrival) => s.push({id, arrival, inputTokens, model: id === 'long' ? 'b' : 'a'}, arrival);
  add('long', 9000, 0); for (let n = 0; n < 5; n++) add('s' + n, 100 + n, 1 + n);
  const only = t => t.model === 'a';
  assert.deepEqual([s.pop(9).id, s.pop(9, only).id, s.pop(9, only).id], ['s0', 's1', 's2']);
  assert.equal(s.tickets()[0].passed, 1);
  assert.equal(s.pop(9).id, 'long');
});

test('wfq: a tenant whose oldest request cannot run is served with its next one, and pays for that one', () => {
  const s = createScheduler('wfq', {}, CTX), add = (id, tenant, predictedOutput) => s.push({id, tenant, arrival: s.size, inputTokens: 600, predictedOutput}, s.size);
  add('a0', 'a', 100); add('a1', 'a', 20); add('a2', 'a', 20); add('b0', 'b', 50); add('b1', 'b', 50);
  const can = t => t.id !== 'a0';
  assert.deepEqual([s.pop(9, can).id, s.pop(9, can).id, s.pop(9, can).id], ['a1', 'b0', 'a2']); // a has used 250 ms, then b 550 ms
  assert.deepEqual(s.tickets().map(t => t.id), ['a0', 'b1']);
  assert.deepEqual([s.pop(9).id, s.pop(9).id], ['a0', 'b1']); // 500 against 550
  assert.equal(s.pop(9, can), null);
});

test('edf: a late request that could not run for a while gets its turn as soon as it can', () => {
  const s = createScheduler('edf', {lateEvery: 2}, CTX), add = (id, deadline) => s.push({id, arrival: 0, inputTokens: 100, deadline}, 0);
  add('late', 1); for (let n = 0; n < 6; n++) add('ok' + n, 5000 + n);
  const can = t => t.id !== 'late';
  for (let n = 0; n < 4; n++) assert.equal(s.pop(100, can).id, 'ok' + n);
  assert.equal(s.pop(100).id, 'late');
});

test('can is asked once for each waiting request, and an error in it changes nothing', () => {
  const s = createScheduler('guarded', {}, CTX), asked = [];
  for (let n = 0; n < 4; n++) s.push({id: n, arrival: n, inputTokens: 100}, n);
  const before = JSON.stringify(s.tickets());
  assert.throws(() => s.pop(9, () => { throw new Error('broken'); }), /broken/);
  assert.equal(JSON.stringify(s.tickets()), before);
  s.pop(9, t => { asked.push(t.id); return true; });
  assert.deepEqual(asked, [0, 1, 2, 3]);
});
