'use strict';
// Which of the workers that could start this request now should get it (docs/FLEET.md section 10). The registry has already left out
// everybody who cannot. Only what is known before the run is used: sizes, predicted lengths and measured speeds, never a real length.
// The order of the candidates does not matter, and the same seed and the same calls always give the same choices.
const {defaults} = require('../engine');
const {HttpError} = require('../runtime/errors');

const DEFAULT_OUTPUT = 13; // as in queue.js: the median length, used when nobody predicted one
const good = v => Number.isFinite(v) && v > 0;
const size = v => Number.isFinite(v) && v >= 0 ? v : 0;
const placesOf = c => Math.max(1, size(c.places));
const loadOf = c => size(c.active) / placesOf(c);

/* ---------- speed ---------- */

// Measured speed first, then what the worker said about itself.
const known = (c, k) => [c.observed?.[k], c.rates?.[k]].find(good) ?? null;
// A worker that does not say how fast it is counts as average. Otherwise silence would be an advantage, or a reason never to be tried.
function usualSpeed(candidates) {
  const mean = k => { const v = candidates.map(c => known(c, k)).filter(good); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : defaults[k]; };
  return {inputRate: mean('inputRate'), outputRate: mean('outputRate')};
}
// How long this job should take on this worker when it starts now. Also the workMs that the registry wants to know in assign().
function expectedMs(c, job, usual = usualSpeed([c])) {
  const length = Math.min(good(job?.predictedOutput) ? job.predictedOutput : DEFAULT_OUTPUT, good(job?.maxTokens) ? job.maxTokens : Infinity);
  return 1000 * (size(job?.inputTokens) / (known(c, 'inputRate') ?? usual.inputRate) + length / (known(c, 'outputRate') ?? usual.outputRate));
}

/* ---------- strategies ---------- */

// Each one returns a number for every worker it looked at; the smallest wins. A tie goes to the worker that was used longest ago.
const byId = (a, b) => a.workerId < b.workerId ? -1 : a.workerId > b.workerId ? 1 : 0;
const used = c => c.lastAssigned ?? -Infinity;
const RULES = {
  // The next name after the last one, in a circle. A worker that is missing now loses its turn.
  round_robin(list, job, memory) {
    const next = Math.max(0, list.findIndex(c => c.workerId > memory.last));
    return list.map((c, i) => [c, (i - next + list.length) % list.length]);
  },
  // Smooth: everybody earns its places, the richest is chosen and pays what all have earned. So shares come out as the places are, spread over time.
  weighted_round_robin(list, job, memory) {
    for (const c of list) memory.credit.set(c.workerId, (memory.credit.get(c.workerId) ?? 0) + placesOf(c));
    return list.map(c => [c, -memory.credit.get(c.workerId)]);
  },
  least_outstanding: list => list.map(c => [c, loadOf(c)]),
  // The work that is already there is shared by the places of a worker, and the job itself takes as long as this worker needs for it.
  least_work(list, job) {
    const usual = usualSpeed(list);
    return list.map(c => [c, size(c.outstandingWorkMs) / placesOf(c) + expectedMs(c, job, usual)]);
  },
  // Two at random, the less loaded of them. Nearly as good as looking at all, when looking is expensive.
  power_of_two(list, job, memory) {
    if (list.length < 3) return RULES.least_outstanding(list);
    const i = Math.floor(memory.random() * list.length), j = Math.floor(memory.random() * (list.length - 1));
    return RULES.least_outstanding([list[i], list[j < i ? j : j + 1]]);
  },
};
const STRATEGIES = Object.freeze(Object.keys(RULES));
function checkStrategy(s) {
  if (!STRATEGIES.includes(s)) throw new HttpError(400, 'invalid_strategy', 'strategy must be one of ' + STRATEGIES.join(', '));
  return s;
}

function createMemory(seed = 1) { // everything that a choice depends on besides its arguments
  let a = seed >>> 0;
  return {last: '', credit: new Map(), random() { // mulberry32
    a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  }};
}
// `candidates.excluded` comes from registry.candidates(): why the others were not considered.
function choose(strategy, candidates, job, memory) {
  const list = [...candidates].sort(byId), why = {strategy, considered: list.length, excluded: {...candidates.excluded}, values: {}};
  if (!list.length) return {worker: null, why};
  const scored = RULES[checkStrategy(strategy)](list, job, memory);
  let best = null;
  for (const [c, value] of scored) { // in the order of the names unless drawn at random, so the name decides the last tie
    why.values[c.workerId] = Math.round(value * 1000) / 1000 + 0; // never -0, which JSON would change
    if (!best || value < best.value || (value === best.value && (used(c) < used(best.c) || (used(c) === used(best.c) && byId(c, best.c) < 0)))) best = {c, value};
  }
  const worker = best.c.workerId;
  memory.last = worker;
  if (strategy === 'weighted_round_robin') {
    memory.credit.set(worker, memory.credit.get(worker) - list.reduce((sum, c) => sum + placesOf(c), 0));
    if (memory.credit.size > 200) for (const id of memory.credit.keys()) if (!list.some(c => c.workerId === id)) memory.credit.delete(id); // workers come and go
  }
  return {worker, why};
}

function createRouter({strategy = 'least_work', seed = 1} = {}) {
  let current = checkStrategy(strategy), memory = createMemory(seed);
  return {
    choose: (candidates, job) => choose(current, candidates, job, memory),
    get strategy() { return current; },
    set(s) { checkStrategy(s); if (s !== current) { current = s; memory.last = ''; memory.credit.clear(); } return current; },
  };
}
module.exports = {STRATEGIES, createRouter, choose, createMemory, expectedMs};
