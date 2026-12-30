// What the policy lab calculates. Pure functions with no page access: they run in a module worker, or in the page if workers are blocked.
// The scheduler and simulator are the same files that the gateway and the research harness use.
let mods;
export async function load() {
  mods ||= Promise.all([import('/lib/scheduler/index.mjs'), import('/lib/sim/index.mjs'), import('/lib/sim/workloads.mjs'), import('/lib/sim/stats.mjs')])
    .then(([sched, sim, work, stats]) => ({sched, sim, work, stats})).catch(e => { mods = null; throw e; });
  return mods;
}

// Assumed speeds. The page states them next to the result, because every number here follows from them.
export const SPEEDS = {
  slot: {model: 'slot', inputRate: 12000, outputRate: 100, target: 1000},
  batch: {model: 'batch', maxBatch: 8, kvTokens: 48000, prefillRate: 12000, stepBaseMs: 8, stepPerSeqMs: 0.5, target: 1000},
};
export const serverOf = spec => ({...SPEEDS[spec.server], workers: spec.workers, target: spec.target ?? 1000});

export async function catalog() {
  const {sched, work} = await load();
  return {policies: sched.listPolicies(), workloads: work.listWorkloads().map(w => ({id: w.id, label: w.label, summary: w.about || ''}))};
}

// Load is offered work as a share of what these workers can do, so 1 means arrivals exactly match capacity.
export async function requestsFor(spec, seed = spec.seed) {
  const {work} = await load(), server = serverOf(spec), requests = work.generate({kind: spec.kind, seed, count: spec.count, load: spec.load, server}), span = requests.at(-1).arrival - requests[0].arrival;
  return {requests, server, rate: 1000 * (requests.length - 1) / span};
}
const clone = list => list.map(r => ({...r}));
async function simulate(spec, prepared, policy) { const {sim} = await load(); return sim.simulate({requests: clone(prepared.requests), policy: {id: policy.id, params: policy.params || {}}, server: prepared.server, seed: spec.seed}); }

const yieldTurn = () => new Promise(r => setTimeout(r, 0));
export async function run(spec, {progress, stale = () => false} = {}) {
  const prepared = await requestsFor(spec), out = [];
  for (const p of spec.policies) {
    const r = await simulate(spec, prepared, p);
    out.push({id: p.id, params: p.params || {}, metrics: r.metrics, results: r.results});
    progress?.(out.length, spec.policies.length); await yieldTurn(); if (stale()) return null;
  }
  return {spec, server: prepared.server, rate: prepared.rate, policies: out};
}

// The same conditions with other arrivals, so one lucky workload cannot decide the result.
const PICK = {onTime: m => m.onTimeRate, tail: m => m.ttft?.p95, longTail: m => m.longTtftP95};
export async function repeat(spec, times, {progress, stale = () => false} = {}) {
  const {stats} = await load(), rows = spec.policies.map(() => ({onTime: [], tail: [], longTail: []}));
  for (let k = 1; k <= times; k++) {
    const prepared = await requestsFor(spec, spec.seed + 1000 * k);
    for (let i = 0; i < spec.policies.length; i++) { const {metrics} = await simulate(spec, prepared, spec.policies[i]); for (const key in PICK) rows[i][key].push(PICK[key](metrics)); }
    progress?.(k, times); await yieldTurn(); if (stale()) return null;
  }
  const out = rows.slice(1).map(row => Object.fromEntries(Object.keys(PICK).map(key => {
    const pairs = row[key].map((v, i) => [rows[0][key][i], v]).filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b));
    return [key, pairs.length < 3 ? null : stats.pairedBootstrap(pairs.map(p => p[0]), pairs.map(p => p[1]), {seed: 7, iterations: 1000})];
  })));
  return {times, policies: out};
}
