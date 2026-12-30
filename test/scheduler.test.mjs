import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {POLICIES, listPolicies, createScheduler} from '../scheduler/index.mjs';

const E = createRequire(import.meta.url)('../engine.js');
const IDS = Object.keys(POLICIES);
const CTX = {inputRate: 12000, outputRate: 100, workers: 2, defaultOutput: 50};
const sizeMs = t => 1000 * (t.inputTokens / CTX.inputRate + (t.predictedOutput ?? CTX.defaultOutput) / CTX.outputRate);

function rng(seed) { // mulberry32: every run of this file sees the same workloads
  return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
const int = (r, lo, hi) => lo + Math.floor(r() * (hi - lo + 1));

// Every ticket in this file is booby-trapped: reading a true output length fails the test that did it.
function trap(t) {
  for (const k of ['output', 'outputTokens', 'y']) Object.defineProperty(t, k, {enumerable: true, get() { throw new Error(`a policy read ${k}`); }});
  return t;
}
function randomTicket(r, id, arrival) { // each optional field is sometimes missing
  const t = {id, arrival, inputTokens: int(r, 0, 12) * 500}, k = int(r, 0, 3);
  if (r() < .8) { t.predictedOutput = int(r, 1, 40) * 10; if (r() < .8) { t.predictedLow = t.predictedOutput / 2; t.predictedHigh = t.predictedOutput * int(r, 1, 5); } }
  if (r() < .6) t.deadline = arrival + int(r, 50, 3000);
  if (r() < .7) t.priority = int(r, 0, 3);
  if (r() < .8) { t.tenant = 't' + k; t.weight = 1 + k; }
  return trap(t);
}

test('fifo, short, simple, sjf and guarded choose exactly what engine.take chooses, including bypass counts', () => {
  const r = rng(1); let decisions = 0;
  for (const [id, ref] of Object.entries({fifo: 'fifo', short: 'short', simple: 'simple', sjf: 'free', guarded: 'guarded'})) {
    for (let round = 0; round < 400; round++) {
      const cap = round % 6, cfg = {...E.defaults, cap}, q = [];
      const s = createScheduler(id, 'cap' in POLICIES[id].params ? {cap} : {}, E.defaults);
      for (let step = 0, n = 0; step < 60; step++) {
        if (r() < .55) { // few distinct sizes, so ties are common; some arrive with a bypass count, as a retry does
          const j = {id: n, x: int(r, 1, 6) * 700, pred: int(r, 1, 5) * 10, passed: r() < .2 ? int(r, 0, 4) : 0};
          q.push(j); s.push(trap({id: n++, arrival: step, inputTokens: j.x, predictedOutput: j.pred, passed: j.passed}), step);
        } else if (q.length) {
          const want = E.take(q, ref, cfg), got = s.pop(step); decisions++;
          assert.deepEqual([got.id, got.passed], [want.id, want.passed]);
        }
        assert.deepEqual(s.tickets().map(t => [t.id, t.passed]), q.map(j => [j.id, j.passed]));
      }
    }
  }
  assert.ok(decisions > 40000, `only ${decisions} decisions compared`);
});

for (const id of IDS) test(`${id}: conserves tickets, never idles, is deterministic, and peek and explain change nothing`, () => {
  for (let seed = 1; seed <= 40; seed++) {
    const r = rng(seed), s = createScheduler(id, {}, CTX), twin = createScheduler(id, {}, CTX), waiting = new Set(), left = [];
    let now = 0, n = 0;
    const leave = t => { assert.ok(waiting.delete(t.id), `${t.id} left twice`); left.push(t.id); };
    const popBoth = () => {
      const before = JSON.stringify(s.tickets()), p = s.peek(now), x = s.explain(now);
      s.peek(now + 1e6); s.explain(now + 1e6); s.explain(0); // looking from another time must not disturb this one
      assert.deepEqual(s.explain(now), x);
      assert.equal(JSON.stringify(s.tickets()), before);
      const got = s.pop(now), other = twin.pop(now); // the twin is never looked at, so a side effect would split them
      if (!waiting.size) return assert.deepEqual([got, other, p, x.chosen, x.order], [null, null, null, null, []]);
      assert.ok(got, 'returned nothing while requests were waiting');
      assert.deepEqual([p, x.chosen, x.order[0].id, other.id], [got.id, got.id, got.id, got.id]);
      assert.deepEqual(new Set(x.order.map(o => o.id)), waiting); assert.equal(x.order.length, waiting.size);
      for (const o of x.order) {
        assert.ok(Number.isFinite(o.score) && o.waited >= 0, JSON.stringify(o));
        assert.match(o.reason, /^[A-Z0-9].*\.$/); assert.doesNotMatch(o.reason + x.rule, /undefined|NaN|Infinity|null/);
      }
      leave(got);
      if (r() < .7) for (const [q, t] of [[s, got], [twin, other]]) q.onComplete(t, now, {outputTokens: 40});
    };
    for (let step = 0; step < 120; step++) {
      now += int(r, 0, 400);
      const roll = r();
      if (roll < .5) { const a = int(r, 1, 1e9); s.push(randomTicket(rng(a), n, now), now); twin.push(randomTicket(rng(a), n, now), now); waiting.add(n++); }
      else if (roll < .9) popBoth();
      else { const pick = [...waiting][int(r, 0, Math.max(0, waiting.size - 1))] ?? 'nobody', a = s.remove(pick), b = twin.remove(pick);
        if (waiting.has(pick)) { assert.equal(a.id, b.id); leave(a); } else assert.equal(a, null); }
      assert.equal(s.size, waiting.size);
    }
    while (waiting.size) popBoth();
    popBoth();
    assert.equal(new Set(left).size, n); assert.equal(left.length, n);
  }
});

/* ---------- starvation bounds ---------- */

const CAPPED = {simple: {}, guarded: {}, robust: {}, adaptive: {enter: .5, exit: 0}};
// `ahead` long requests, then the one we watch, then an endless supply of tiny ones. Returns how many went first.
function flood(id, params, ahead, limit = 2000) {
  const s = createScheduler(id, params, CTX); let n = 0, now = 0;
  const add = (name, inputTokens) => s.push(trap({id: name, arrival: now++, inputTokens, predictedOutput: inputTokens / 20}), now);
  for (let i = 0; i < ahead; i++) add('long' + i, 6000);
  add('watched', 6000);
  for (let gone = 0; gone < limit; gone++) { add('a' + n++, 20); add('b' + n++, 20); if (s.pop(now).id === 'watched') return gone; }
  return Infinity;
}
test('capped policies dispatch a request after at most (requests ahead of it + cap) others, and the bound is tight', () => {
  for (const [id, extra] of Object.entries(CAPPED)) for (const cap of [0, 1, 3, 10]) for (const ahead of [0, 1, 5])
    assert.equal(flood(id, {...extra, cap}, ahead), ahead + cap, `${id} cap=${cap} ahead=${ahead}`);
  assert.equal(flood('sjf', {}, 0), Infinity, 'without a cap the same stream must starve it, or this test proves nothing');
});

// Runs an overloaded stream and hands every overtaking to `check(overtaker, overtaken)`.
function overtakes(id, params, seed, make, check) {
  const r = rng(seed), s = createScheduler(id, params, CTX), waiting = new Map(); let now = 0, seen = 0;
  for (let n = 0; n < 1500; n++) {
    now += int(r, 1, 60);
    const t = make(r, n, now); s.push(t, now); waiting.set(n, t);
    if (n % 3 === 0) { const got = s.pop(now); waiting.delete(got.id); for (const w of waiting.values()) if (w.arrival < got.arrival) { seen++; check(got, w); } }
  }
  return seen;
}
test('aging: a request of size S is only overtaken by arrivals less than S / credit after it', () => {
  for (const credit of [.02, .1, 1]) for (const usePrediction of [0, 1]) {
    const size = t => usePrediction ? sizeMs(t) : 1000 * t.inputTokens / CTX.inputRate;
    const seen = overtakes('aging', {credit, usePrediction}, 5, randomTicket, (a, b) => assert.ok(a.arrival - b.arrival < size(b) / credit + 1e-6));
    assert.ok(seen > 0, 'nothing was ever overtaken, so nothing was tested');
  }
  // An endless stream of tiny requests cannot hold a long one back past the bound.
  const s = createScheduler('aging', {credit: .1}, CTX), long = trap({id: 'long', arrival: 0, inputTokens: 6000, predictedOutput: 100});
  s.push(long, 0); let now = 0, last;
  for (let n = 0; ; n++) { now += 10; s.push(trap({id: n, arrival: now, inputTokens: 12, predictedOutput: 1}), now); const g = s.pop(now); if (g.id === 'long') break; last = g.arrival; assert.ok(n < 5000, 'starved'); }
  assert.ok(last < sizeMs(long) / .1 && now <= sizeMs(long) / .1 + 10, `served at ${now}`);
});
test('priority: class p is only overtaken by arrivals less than p * promoteMs after it', () => {
  for (const promoteMs of [500, 5000])
    assert.ok(overtakes('priority', {promoteMs}, 9, randomTicket, (a, b) => assert.ok(a.arrival - b.arrival < (b.priority ?? 1) * promoteMs)) > 0);
});

/* ---------- fair queuing ---------- */

const work = (id, tenant, arrival, predictedOutput = 50, weight = 1) => trap({id, tenant, arrival, inputTokens: 600, predictedOutput, weight});
test('wfq: while two tenants are backlogged their weighted service never differs by more than one request each', () => {
  const r = rng(3);
  for (const [wa, wb] of [[1, 1], [3, 1], [1, 5]]) {
    const s = createScheduler('wfq', {}, CTX), used = {a: 0, b: 0}, weight = {a: wa, b: wb}; let most = 0;
    for (let i = 0; i < 3000; i++) { const t = work('a' + i, 'a', 0, int(r, 1, 300), wa); most = Math.max(most, sizeMs(t)); s.push(t, 0); } // a floods first
    for (let i = 0; i < 1000; i++) { const t = work('b' + i, 'b', 1, int(r, 1, 300), wb); most = Math.max(most, sizeMs(t)); s.push(t, 1); }
    for (let i = 0; i < 600; i++) { const t = s.pop(2 + i); used[t.tenant] += sizeMs(t) / weight[t.tenant];
      assert.ok(Math.abs(used.a - used.b) <= most / wa + most / wb + 1e-6, `step ${i}: ${used.a} against ${used.b}`); }
  }
});
test('wfq: an occasional tenant is not delayed by a flood, and a returning tenant has no saved-up credit', () => {
  const s = createScheduler('wfq', {}, CTX); let now = 0, n = 0;
  for (let i = 0; i < 2000; i++) s.push(work('flood' + i, 'flood', 0), 0);
  for (let i = 0; i < 300; i++) { s.pop(now += 10); if (i % 10 === 0) { s.push(work('light' + i, 'light', now), now); const next = [s.pop(now).tenant, s.pop(now).tenant]; assert.ok(next.includes('light'), `round ${i}`); } }
  for (let i = 0; i < 100; i++) s.pop(now += 10); // light stays away
  for (let i = 0; i < 100; i++) s.push(work('back' + i, 'light', now), now);
  for (let i = 0; i < 40; i++) n += s.pop(now += 10).tenant === 'light';
  assert.ok(n >= 19 && n <= 21, `light got ${n} of 40`);
});
test('wfq: cancelled requests cost nothing, and finished ones are charged for what they really used', () => {
  const s = createScheduler('wfq', {}, CTX);
  for (let i = 0; i < 50; i++) s.push(work('a' + i, 'a', 0), 0);
  for (let i = 0; i < 49; i++) s.remove('a' + i);
  s.push(work('b0', 'b', 1), 1); s.push(work('b1', 'b', 1), 1);
  assert.deepEqual([s.pop(2).id, s.pop(2).id], ['a49', 'b0']);
  const real = {liar: 200, honest: 20}, spent = feedback => { // both predict 20 output tokens; one always writes 200
    const q = createScheduler('wfq', {}, CTX), used = {liar: 0, honest: 0};
    for (let i = 0; i < 1000; i++) for (const t of ['liar', 'honest']) q.push(work(t + i, t, i, 20), i);
    for (let i = 0; i < 600; i++) { const t = q.pop(1000 + i); used[t.tenant] += 50 + 10 * real[t.tenant]; if (feedback) q.onComplete(t, 1000 + i, {outputTokens: real[t.tenant]}); }
    return used.liar / used.honest;
  };
  assert.ok(spent(false) > 5, 'without feedback the under-predicted tenant should come out far ahead');
  assert.ok(Math.abs(spent(true) - 1) < .05, `with feedback the ratio is ${spent(true)}`);
});

/* ---------- deadlines ---------- */

// One worker, twice as much work as it can do. `next(waiting, now)` chooses; returns how many made their deadline.
function overload(choose) {
  const r = rng(11), all = []; let now = 0, onTime = 0;
  for (let i = 0; i < 600; i++) { const arrival = i * 50; all.push(trap({id: i, arrival, inputTokens: 600, predictedOutput: 5, deadline: arrival + int(r, 200, 1500)})); } // 100 ms each
  const q = choose(); let i = 0, served = 0;
  while (served < all.length) {
    while (i < all.length && all[i].arrival <= now) q.push(all[i], all[i++].arrival);
    if (!q.size) { now = all[i].arrival; continue; }
    const t = q.pop(now); served++;
    if (now + 60 <= t.deadline) onTime++; // 50 ms to read the prompt, 10 ms for the first token
    now += 100;
  }
  return onTime;
}
const naiveEdf = () => { const q = []; return {push: t => q.push(t), get size() { return q.length; },
  pop() { let b = 0; q.forEach((t, i) => { if (t.deadline < q[b].deadline) b = i; }); return q.splice(b, 1)[0]; }}; };
test('edf: under 2x overload it keeps meeting deadlines where plain earliest-deadline-first collapses', t => {
  const naive = overload(naiveEdf), ours = overload(() => createScheduler('edf', {}, CTX)), pure = overload(() => createScheduler('edf', {lateEvery: 1000}, CTX));
  t.diagnostic(`on time of 600 at 2x load: plain EDF ${naive}, ours ${ours}, ours with almost no late share ${pure}`);
  assert.ok(ours > 3 * naive, `${ours} against ${naive}`); assert.ok(pure >= ours);
});
test('edf: soonest feasible deadline first, and a late request is served within (older + 1) * (lateEvery + 1) dispatches', () => {
  const s = createScheduler('edf', {}, CTX), t = (id, deadline) => trap({id, arrival: 0, inputTokens: 1200, predictedOutput: 5, deadline});
  s.push(t('gone', 50), 0); s.push(t('later', 900), 0); s.push(t('soon', 400), 0); s.push(t('hopeless', 309), 0);
  assert.match(s.explain(200).order.find(o => o.id === 'hopeless').reason, /^Too late: its deadline is in 109 ms but the first token needs 110 ms/);
  assert.deepEqual([1, 2, 3, 4].map(() => s.pop(200).id), ['soon', 'later', 'gone', 'hopeless']);
  for (const lateEvery of [1, 4]) for (const older of [0, 3]) {
    const q = createScheduler('edf', {lateEvery}, CTX); let gone = 0, now = 1000;
    for (let i = 0; i <= older; i++) q.push(t('late' + i, 10), 0);
    for (;; gone++) { for (let k = 0; k < 2; k++) q.push(trap({id: `ok${gone}-${k}`, arrival: now, inputTokens: 100, deadline: now + 5000}), now); if (q.pop(now += 5).id === 'late' + older) break; assert.ok(gone < 500, 'starved'); }
    assert.ok(gone + 1 <= (older + 1) * (lateEvery + 1), `dispatch ${gone + 1}`);
  }
});

/* ---------- the remaining policies ---------- */

test('srpt: pauses the longest running request only for a much shorter one, and never swaps straight back', () => {
  const s = createScheduler('srpt', {ratio: .5, minGainMs: 100}, CTX), run = (id, ms) => ({ticket: {id}, remainingPredicted: ms * CTX.outputRate / 1000}); // the contract counts tokens
  assert.equal(s.shouldPreempt([run('x', 9000)], 0), null, 'nobody is waiting');
  s.push(trap({id: 'w', arrival: 0, inputTokens: 1200, predictedOutput: 90}), 0); // 1000 ms
  assert.equal(s.shouldPreempt([run('x', 2100), run('y', 5000), run('z', 300)], 0), 'y');
  assert.equal(s.shouldPreempt([run('x', 1999)], 0), null);
  assert.equal(createScheduler('srpt', {minGainMs: 5000}, CTX).shouldPreempt([run('x', 2100)], 0), null);
  assert.equal(s.size, 1);
  const back = createScheduler('srpt', {}, CTX); back.push(trap({id: 'y', arrival: 0, inputTokens: 0, predictedOutput: 500}), 1);
  assert.equal(back.shouldPreempt([run('w', 1000)], 1), null);
  for (const id of IDS.filter(i => !POLICIES[i].requires.preemption)) { const q = createScheduler(id, {}, CTX); q.push(trap({id: 1, arrival: 0, inputTokens: 1}), 0); assert.equal(q.shouldPreempt([run('x', 1e6)], 0), null); }
});
test('robust: distrusts an uncertain short request, and equals guarded when caution is 0', () => {
  const load = s => { s.push(trap({id: 'unsure', arrival: 0, inputTokens: 100, predictedOutput: 50, predictedLow: 5, predictedHigh: 900}), 0); s.push(trap({id: 'sure', arrival: 1, inputTokens: 100, predictedOutput: 80, predictedLow: 75, predictedHigh: 85}), 1); return s; };
  assert.equal(load(createScheduler('guarded', {}, CTX)).pop(2).id, 'unsure');
  assert.equal(load(createScheduler('robust', {}, CTX)).pop(2).id, 'sure');
  const r = rng(8), a = createScheduler('robust', {caution: 0}, CTX), b = createScheduler('guarded', {}, CTX);
  for (let i = 0; i < 400; i++) { const k = int(r, 1, 1e9); a.push(randomTicket(rng(k), i, i), i); b.push(randomTicket(rng(k), i, i), i); if (i % 2) assert.equal(a.pop(i).id, b.pop(i).id); }
});
test('adaptive: arrival order when shallow, capped size order when deep, and no flapping in between', () => {
  const s = createScheduler('adaptive', {enter: 3, exit: 1}, CTX), mode = () => s.explain(1e4).rule.split(' ')[0]; let n = 0; // 2 workers: on at 6, off at 2
  const add = (inputTokens = 1000) => s.push(trap({id: n, arrival: n++, inputTokens, predictedOutput: 10}), n);
  add(5000); for (let i = 0; i < 4; i++) add();
  assert.deepEqual([mode(), s.peek(9)], ['Arrival', 0]);
  add(10); assert.deepEqual([mode(), s.peek(9)], ['Size', 5]);
  for (let i = 0; i < 20; i++) { s.pop(99); assert.equal(mode(), 'Size'); add(); } // hovers just below the switch-on point
  while (s.size > 3) s.pop(99);
  assert.equal(mode(), 'Size'); s.pop(99); assert.equal(mode(), 'Arrival');
  for (let i = 0; i < 3; i++) { add(); assert.equal(mode(), 'Arrival'); }
});

/* ---------- API ---------- */

test('the policy list matches the contract, is JSON-safe, and is written for people', () => {
  assert.deepEqual(IDS, ['fifo', 'short', 'simple', 'sjf', 'guarded', 'srpt', 'aging', 'priority', 'edf', 'wfq', 'robust', 'adaptive']);
  const list = listPolicies();
  assert.deepEqual(JSON.parse(JSON.stringify(list)), list);
  for (const p of list) {
    assert.deepEqual(Object.keys(p), ['id', 'label', 'family', 'summary', 'goodWhen', 'badWhen', 'requires', 'params']);
    for (const k of ['summary', 'goodWhen', 'badWhen']) assert.ok(p[k].length > 30 && p[k].endsWith('.'), `${p.id}.${k}`);
    for (const [k, v] of Object.entries(p.params)) assert.ok(v.min <= v.default && v.default <= v.max && v.step > 0 && v.label, `${p.id}.${k}`);
  }
  list[0].label = 'changed'; assert.notEqual(POLICIES.fifo.label, 'changed');
});
test('bad input is refused, and a broken estimator is not fatal', () => {
  const ok = {id: 1, arrival: 0, inputTokens: 5};
  for (const [id, params, ctx] of [['nope'], ['toString'], [undefined], ['fifo', {cap: 3}], ['guarded', {cap: -1}], ['guarded', {cap: 1.5}], ['guarded', {cap: '3'}], ['guarded', {cap: NaN}], ['adaptive', {enter: 2, exit: 2}], ['fifo', {}, {inputRate: 0}], ['fifo', []]])
    assert.throws(() => createScheduler(id, params, ctx), Error, JSON.stringify([id, params, ctx]));
  const s = createScheduler('guarded', {}, CTX); s.push({...ok}, 0);
  for (const bad of [null, {}, {...ok}, {...ok, id: 2, arrival: NaN}, {...ok, id: 2, inputTokens: -1}, {...ok, id: 2, priority: 1.5}, {...ok, id: 2, weight: 0}]) assert.throws(() => s.push(bad, 0));
  assert.throws(() => s.pop()); assert.equal(s.size, 1);
  s.push({...ok, id: 3, predictedOutput: NaN}, 0); assert.equal(s.size, 2); assert.equal(s.pop(1).id, 1);
});
test('the module has no imports, so the same file loads in a browser', () => {
  assert.doesNotMatch(readFileSync(new URL('../scheduler/index.mjs', import.meta.url), 'utf8'), /^\s*import\s|\brequire\(|\bprocess\.|\bimport\(/m);
});

test('regression: the simulator and srpt agree on the unit of remaining work', async () => {
  // The scheduler once read remaining tokens as milliseconds. At 100 tokens/s that hid nine tenths of the work, so a
  // long answer was hardly ever paused.
  const {simulate} = await import('../sim/index.mjs');
  const requests = [{id: 'long', arrival: 0, input: 100, output: 300, predicted: 300}, {id: 'tiny', arrival: 200, input: 10, output: 2, predicted: 2}];
  const {results} = simulate({requests, policy: {id: 'srpt', params: {}}, server: {model: 'slot', workers: 1, inputRate: 12000, outputRate: 100}});
  assert.equal(results.find(r => r.id === 'long').preemptions, 1, 'about 2.8 s of writing remain, so a 21 ms request may interrupt');
  assert.ok(results.find(r => r.id === 'tiny').ttft < 100);
});
