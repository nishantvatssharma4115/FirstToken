'use strict';
// Prometheus text format. Label values come from fixed sets, never from request content.
const BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];
function createMetrics({version}) {
  const started = Date.now(), http = new Map(), rejected = new Map();
  const hist = {wait: ['Time from arrival to dispatch', 'waitMs'], first_text: ['Time from arrival to first visible text', 'firstTextMs'], completion: ['Time from arrival to completion', 'totalMs']};
  const data = Object.fromEntries(Object.keys(hist).map(k => [k, {counts: BUCKETS.map(() => 0), sum: 0, n: 0}]));
  const add = (k, ms) => { const d = data[k], s = ms / 1000; d.n++; d.sum += s; BUCKETS.forEach((b, i) => { if (s <= b) d.counts[i]++; }); };
  const bump = (m, k) => m.set(k, (m.get(k) || 0) + 1);
  return {
    observe(ev) {
      if (ev.type === 'dispatch') add('wait', ev.waitMs);
      if (ev.type === 'first_text') add('first_text', ev.firstTextMs);
      if (ev.type === 'completion') add('completion', ev.totalMs);
    },
    request(method, status) { bump(http, `method="${/^(GET|HEAD|POST|DELETE)$/.test(method) ? method : 'OTHER'}",status="${status}"`); },
    rejected(code) { bump(rejected, `reason="${code}"`); },
    render(queue) {
      const out = [], t = queue.totals(), c = queue.counts, s = queue.state();
      const put = (name, type, help, rows) => { out.push(`# HELP firsttoken_${name} ${help}`, `# TYPE firsttoken_${name} ${type}`); for (const [labels, v] of rows) out.push(`firsttoken_${name}${labels ? `{${labels}}` : ''} ${v}`); };
      put('build_info', 'gauge', 'Version and kind of worker', [[`version="${version}",mode="${s.mode}"`, 1]]);
      put('uptime_seconds', 'gauge', 'Seconds since start', [['', (Date.now() - started) / 1000]]);
      put('jobs_total', 'counter', 'Jobs by final state', ['done', 'failed', 'cancelled'].map(k => [`state="${k}"`, t[k]]));
      put('jobs_submitted_total', 'counter', 'Jobs admitted', [['', t.submitted]]);
      put('dispatches_total', 'counter', 'Worker calls started', [['', t.dispatched]]);
      put('retries_total', 'counter', 'Attempts repeated before any text', [['', t.retried]]);
      put('worker_stuck_total', 'counter', 'Calls that did not stop in time', [['', t.stuck]]);
      put('breaker_open_total', 'counter', 'Times a circuit breaker opened', [['', t.breakerTrips]]);
      put('queue_depth', 'gauge', 'Jobs waiting', [['', c.queued]]);
      put('running', 'gauge', 'Worker calls for live jobs', [['', s.running.length]]);
      put('workers', 'gauge', 'Worker slots by state', ['idle', 'busy', 'stopping', 'open'].map(k => [`state="${k}"`, s.workers.filter(w => w.state === k).length]));
      put('ready', 'gauge', 'Whether the gateway can take work', [['', queue.readiness().ready ? 1 : 0]]);
      put('rejected_total', 'counter', 'Requests refused', rejected);
      put('http_requests_total', 'counter', 'HTTP responses', http);
      for (const [k, [help]] of Object.entries(hist)) {
        const d = data[k], name = `firsttoken_${k}_seconds`;
        out.push(`# HELP ${name} ${help}`, `# TYPE ${name} histogram`, ...BUCKETS.map((b, i) => `${name}_bucket{le="${b}"} ${d.counts[i]}`), `${name}_bucket{le="+Inf"} ${d.n}`, `${name}_sum ${d.sum}`, `${name}_count ${d.n}`);
      }
      return out.join('\n') + '\n';
    },
  };
}
module.exports = {createMetrics};
