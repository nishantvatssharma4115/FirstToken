'use strict';
// Prometheus text format. Label values come from fixed sets, never from request content.
const BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];
function createMetrics({version}) {
  const started = Date.now(), http = new Map(), rejected = new Map(), lost = new Map(); // lost: job id -> when its attempt was lost
  const WORKER_STATES = ['ready', 'busy', 'draining', 'unhealthy', 'suspect', 'unreachable', 'left'];
  const hist = {wait: ['Time from arrival to dispatch', 'waitMs'], first_text: ['Time from arrival to first visible text', 'firstTextMs'], completion: ['Time from arrival to completion', 'totalMs'],
    reassignment: ['Time from the loss of an attempt to the next one, waiting included', null]};
  const data = Object.fromEntries(Object.keys(hist).map(k => [k, {counts: BUCKETS.map(() => 0), sum: 0, n: 0}]));
  const add = (k, ms) => { const d = data[k], s = ms / 1000; d.n++; d.sum += s; BUCKETS.forEach((b, i) => { if (s <= b) d.counts[i]++; }); };
  const bump = (m, k) => m.set(k, (m.get(k) || 0) + 1);
  return {
    observe(ev) {
      if (ev.type === 'dispatch') add('wait', ev.waitMs);
      if (ev.type === 'first_text') add('first_text', ev.firstTextMs);
      if (ev.type === 'completion') add('completion', ev.totalMs);
      if (ev.type === 'attempt_lost' && ev.next === 'requeued') lost.set(ev.id, ev.t);
      if (ev.type === 'assigned' && lost.has(ev.id)) { add('reassignment', ev.t - lost.get(ev.id)); lost.delete(ev.id); }
      if (['cancellation', 'job_error'].includes(ev.type)) lost.delete(ev.id);
      if (ev.type === 'reset') lost.clear();
    },
    request(method, status) { bump(http, `method="${/^(GET|HEAD|POST|DELETE)$/.test(method) ? method : 'OTHER'}",status="${status}"`); },
    rejected(code) { bump(rejected, `reason="${code}"`); },
    render(queue, fleet = null) {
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
      const guess = queue.estimatorStatus?.();
      if (guess) { // the reasons are a fixed list (runtime/length-model.js)
        put('predictions_total', 'counter', 'Answer lengths predicted from the prompt, and requests that got the fixed length instead', [['source="model"', guess.predictions], ...Object.entries(guess.fallbacks).map(([k, v]) => [`source="fallback",reason="${k}"`, v])]);
        put('prediction_paused', 'gauge', 'Whether the prediction model is paused', [['', guess.pausedBecause ? 1 : 0]]);
        if (guess.watched.insideInterval !== null) put('prediction_inside_interval_ratio', 'gauge', 'Share of recent answers inside the predicted 80% interval', [['', guess.watched.insideInterval]]);
        if (guess.drift) put('prediction_drift', 'gauge', 'Shift of the prompts since training: 0 stable, 1 watch, 2 act', [['', ['stable', 'watch', 'act'].indexOf(guess.drift.level)]]);
      }
      if (fleet) {
        const now = fleet.workers.filter(w => !['left', 'unreachable'].includes(w.state)), n = fleet.counters;
        put('fleet_epoch', 'gauge', 'How often this job store has been started', [['', fleet.epoch]]);
        put('fleet_processes', 'gauge', 'Worker processes by state', WORKER_STATES.map(k => [`state="${k}"`, fleet.workers.filter(w => w.state === k).length]));
        put('fleet_places', 'gauge', 'Places of connected workers', [['kind="all"', now.reduce((s, w) => s + w.places, 0)], ['kind="active"', now.reduce((s, w) => s + w.active, 0)], ['kind="free"', fleet.free]]);
        put('fleet_oldest_contact_seconds', 'gauge', 'Longest silence of a connected worker', [['', Math.max(0, ...now.map(w => w.lastContactMs)) / 1000]]);
        put('fleet_registrations_total', 'counter', 'Registrations, reconnections included', [['', n.registrations]]);
        put('fleet_attempts_total', 'counter', 'Ended attempts by outcome', ['done', 'failed', 'cancelled', 'rejected', 'lost'].map(k => [`outcome="${k}"`, n[k]]));
        put('fleet_messages_ignored_total', 'counter', 'Messages that changed nothing', [['reason="stale"', n.stale], ['reason="repeated"', n.repeated], ['reason="gap"', n.gaps]]);
        put('fleet_coordinator_pauses_total', 'counter', 'Times the coordinator itself stood still', [['', n.pauses]]);
      }
      put('rejected_total', 'counter', 'Requests refused', rejected);
      put('http_requests_total', 'counter', 'HTTP responses', http);
      for (const [k, [help]] of Object.entries(hist)) {
        if (k === 'reassignment' && !fleet) continue;
        const d = data[k], name = `firsttoken_${k}_seconds`;
        out.push(`# HELP ${name} ${help}`, `# TYPE ${name} histogram`, ...BUCKETS.map((b, i) => `${name}_bucket{le="${b}"} ${d.counts[i]}`), `${name}_bucket{le="+Inf"} ${d.n}`, `${name}_sum ${d.sum}`, `${name}_count ${d.n}`);
      }
      return out.join('\n') + '\n';
    },
  };
}
module.exports = {createMetrics};
