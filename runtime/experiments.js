'use strict';
// Live policy comparisons that are kept.
// Experiment = {id, label, createdAt, parentId, mock, modelId, estimator, seed, count, burst, metric, policies, params: {policy: {...}},
//   jobs: [{label, inputTokens, tenant, priority, deadlineMs, results: {policy: {...}}, winners, losers}], summary: {policy: {...}}, note}
const {HttpError} = require('./errors');
const {runComparison} = require('../compare');

function createExperiments({queue, worker, now, store, champion}) {
  async function run({policies, seed, count, params, metric, label, runTimeoutMs, timeoutMs}, {signal, parentId = null} = {}) {
    label ??= '';
    if (typeof label !== 'string' || label.length > 80 || /[\x00-\x1f\x7f]/.test(label)) throw new HttpError(400, 'invalid_label', 'label must be at most 80 printable characters');
    const lease = queue.lease('experiment'); // live jobs wait; two experiments can never overlap
    let r;
    try {
      r = await runComparison({worker, now, slots: lease.slots, signal, estimator: champion?.create, policies, seed: seed ?? (count !== undefined ? 1 : undefined), count, params, metric, runTimeoutMs, timeoutMs});
    } finally { lease.release(); }
    return store.add({label, createdAt: new Date().toISOString(), parentId, mock: r.mock, modelId: worker.modelId ?? (r.mock ? 'mock-worker' : null), estimator: champion?.info.id ?? null, seed: r.seed,
      count: r.burst.length, burst: r.burst, metric: r.metric, policies: r.policies, params: r.params, jobs: r.jobs, summary: r.summary, note: r.note});
  }
  const get = id => { const e = store.get(id); if (!e) throw new HttpError(404, 'not_found', 'unknown experiment'); return e; };
  return {
    run, get, store,
    list: () => store.list().map(({jobs, burst, ...rest}) => rest),
    remove(id) { get(id); store.remove(id); },
    async replay(id, ctx) {
      const e = get(id);
      const again = await run({policies: e.policies, seed: e.seed ?? undefined, count: e.seed === null ? undefined : e.count, params: e.params, metric: e.metric, label: e.label}, {...ctx, parentId: e.id});
      const order = (x, p) => JSON.stringify(x.jobs.map(j => j.results[p].startOrder));
      const orderMatches = Object.fromEntries(e.policies.map(p => [p, order(e, p) === order(again, p)])), sameBurst = JSON.stringify(e.burst) === JSON.stringify(again.burst);
      return {...again, replay: {of: e.id, sameBurst, orderMatches, deterministicMatch: sameBurst && Object.values(orderMatches).every(Boolean)}};
    },
    csv(e) {
      const cols = ['startOrder', 'bypassed', 'waitMs', 'firstTextMs', 'totalMs', 'metDeadline', 'error'];
      const rows = e.jobs.flatMap(j => e.policies.map(p => [j.label, j.inputTokens, j.tenant, j.priority, j.deadlineMs, p, j.results[p].state, ...cols.map(c => j.results[p][c] ?? '')]));
      return [['job', 'inputTokens', 'tenant', 'priority', 'deadlineMs', 'policy', 'state', ...cols], ...rows].map(r => r.join(',')).join('\r\n') + '\r\n';
    },
  };
}
module.exports = {createExperiments};
