// What can honestly be said about the worker processes: who can take work, which request is where, why it waits, and what became of an
// attempt that was lost. Pure functions, no page access. Everything here comes from GET /v1/fleet, GET /v1/state and the events of
// docs/FLEET.md. Nothing is filled in: where the page has not seen something, it says so.
import {workerName, attemptNo, attemptJob, lossText, isLoss, describeEvent, FLEET_STATES} from './events.mjs';
import {ms, int, dec, pct} from './format.mjs';
import {errorText, jobName} from './requests.mjs';

const has = v => v !== null && v !== undefined, over = s => ['done', 'failed', 'cancelled'].includes(s), cap1 = t => t.charAt(0).toUpperCase() + t.slice(1);
export const plural = (n, w) => `${int(n)} ${w}${n === 1 ? '' : w.endsWith('s') ? 'es' : 's'}`;
export const sum = (list, f) => list.reduce((n, x) => n + (Number(f(x)) || 0), 0);

/* ---------- names and colours ---------- */

// A worker is told apart by its mark (a number or a few letters). The colour only repeats it, so nothing depends on seeing colours.
export const TONES = 6;
export function workerMark(id) { const s = String(id), n = /^w(\d+)$/.exec(s); if (n) return n[1]; return s.length <= 3 ? s.toUpperCase() : s[0].toUpperCase() + (/(\d+)$/.exec(s)?.[1] ?? s[1].toUpperCase()); }
export function workerTone(id) { const s = String(id), n = /(\d+)$/.exec(s); return (n ? Math.max(0, Number(n[1]) - 1) : [...s].reduce((a, c) => a + c.charCodeAt(0), 0)) % TONES; }
export const STRATEGIES = {
  round_robin: ['Take turns', 'The processes get a request one after the other.'],
  weighted_round_robin: ['Turns by size', 'The processes take turns, and one with more places has its turn more often.'],
  least_outstanding: ['Emptiest first', 'The process with the smallest share of its places taken gets the request.'],
  least_work: ['Earliest finish', 'The process that is expected to finish this request first gets it. Answer lengths are predicted, so this can be wrong.'],
  power_of_two: ['Better of two', 'Two processes are drawn at random, and the less loaded of them gets the request.'],
};
export const strategyName = id => STRATEGIES[id]?.[0] ?? cap1(String(id ?? 'not known').replaceAll('_', ' '));
export const ROUTING_LIMIT = 'Routing decides something only when several places are free at the same moment. A request is handed over only when a place is free, so the order comes from the rule of the queue, and routing cannot repair a bad order.';

/* ---------- the fleet now ---------- */

const GONE = new Set(['unreachable', 'left']);
export const isConnected = w => !GONE.has(w.state);
export const backendOf = w => String(w.backend?.id ?? w.backend ?? w.workerId);
export const reasonText = r => ({not_ready: 'its model is not ready', no_stream: 'it is not listening for work', no_command_stream: 'it is not listening for work', breaker_open: 'it rests after repeated failures', breaker: 'it rests after repeated failures'}[r] ?? String(r).replaceAll('_', ' '));
export function stateText(w) { return cap1(FLEET_STATES[w.state] ?? String(w.state ?? 'not known')) + (w.state === 'unhealthy' && w.reason ? `: ${reasonText(w.reason)}` : ''); }

// Free places: only of processes that are ready, and never more than the model server behind them has left.
export function capacity(f) {
  const workers = f?.workers ?? [], connected = workers.filter(isConnected), ready = connected.filter(w => w.state === 'ready'), limits = new Map((f?.backends ?? []).filter(b => has(b.places)).map(b => [String(b.id), Math.max(0, b.places - (b.active || 0) - (b.held || 0))])), open = new Map();
  for (const w of ready) { const k = backendOf(w); open.set(k, (open.get(k) ?? 0) + Math.max(0, w.places - w.active)); }
  let free = 0; for (const [k, n] of open) free += Math.min(n, limits.get(k) ?? n);
  if (Number.isFinite(f?.free)) free = f.free; // the coordinator's own count
  return {connected: connected.length, ready: ready.length, free, places: sum(connected, w => w.places), active: sum(connected, w => w.active), lost: workers.length - connected.length};
}
export function capacityText(c) {
  if (!c.connected) return c.lost ? 'No worker process is connected any more.' : 'No worker process is connected yet.';
  if (c.ready && c.free) return `${plural(c.free, 'place')} of ${int(c.places)} can take a request now.`;
  if (c.ready) return 'These processes have room, but the model server behind them is full.';
  return 'Every connected process is full, resting, silent or being emptied.';
}
// Processes that use the same backend belong together, because they share its places.
export function groups(f) {
  const out = new Map(), known = new Map((f?.backends ?? []).map(b => [String(b.id), b]));
  for (const w of f?.workers ?? []) { const id = backendOf(w); if (!out.has(id)) out.set(id, {id, backend: known.get(id) ?? null, workers: []}); out.get(id).workers.push(w); }
  return [...out.values()].map(g => {
    const n = g.workers.length, synthetic = g.workers.every(w => w.kind === 'synthetic'), p = plural(n, 'process');
    return {...g, synthetic, shared: n > 1, title: synthetic ? `${p}, ${n > 1 ? '1 shared' : '1'} stand-in, no model` : `${p}, 1 model server`,
      note: n > 1 ? `${synthetic ? 'They share one stand-in' : 'They share one model server'}${has(g.backend?.places) ? ` with ${plural(g.backend.places, 'place')}` : ''}. More processes do not make it faster.` : ''};
  });
}
export const speedText = s => s && Number.isFinite(s.inputRate) ? `reads ${int(s.inputRate)}, writes ${Number(s.outputRate) < 10 ? dec(s.outputRate) : int(s.outputRate)} tokens per second` : 'not known yet';
export const contactText = v => !has(v) ? 'not known' : v < 1500 ? 'just now' : `${ms(v)} ago`;
// What a process has: {id, attempt, sinceMs?, state?}. `state` is assigned, accepted, stopping or lost.
export const jobsOf = (w, f) => w.startedJobs ?? f?.runs?.[w.workerId] ?? [];
// The places of a fleet as the rows of the live queue: one row for each place, with the request in it.
export function placesOf(f) {
  return (f?.workers ?? []).filter(isConnected).flatMap(w => Array.from({length: Math.max(w.places, jobsOf(w, f).length)}, (_, i) => {
    const j = jobsOf(w, f)[i]; return {id: `${w.workerId}/${i}`, name: workerName(w.workerId), state: j ? 'busy' : 'idle', jobId: j?.id ?? null, note: j || ['ready', 'busy'].includes(w.state) ? null : FLEET_STATES[w.state] ?? w.state};
  }));
}

/* ---------- why a request waits ---------- */

export const WAITS = {
  no_worker: ['No worker process can take work', 'No process is connected and able to work. Requests stay in the queue until one is.'],
  no_worker_for_model: ['No process has this model', 'Processes are connected, but none of them offers the model that was asked for.'],
  workers_for_model_busy: ['The processes with this model are full', 'Other processes may have room, but they do not offer the model that was asked for.'],
  backend_full: ['The model server is full', 'A process has room, but the model server it shares with others has no free place.'],
  all_busy: ['Every place is taken', 'As soon as a place is free, the rule of the queue decides who goes next.'],
  previous_attempt: ['The process that had it may still be busy with it', 'The coordinator was started again. Before this request may run once more, its old process must come back without it, or its time limit must pass.'],
  retry: ['It pauses before the next attempt', 'Its last attempt was lost or failed. After a short pause it goes back in line.'],
  next: ['About to start', 'A place is free, so this should change in a moment.'],
};
// The gateway's own reason comes first. Without one, only what the state of the fleet shows is said.
export function waiting(job, f, rec = null, now = 0) {
  const c = capacity(f), own = Object.hasOwn(WAITS, job?.waitingFor ?? '') ? job.waitingFor === 'workers_for_model_busy' && f && !c.free ? 'all_busy' : job.waitingFor : null;
  const code = own ?? (!f ? null : rec?.retryAt > now ? 'retry' : !c.connected ? 'no_worker' : c.ready && !c.free ? 'backend_full' : !c.free ? 'all_busy' : 'next');
  return code ? {code, title: WAITS[code][0], text: WAITS[code][1]} : {code: 'unknown', title: 'The reason is not known', text: 'The coordinator has not said why.'};
}
export function waitingGroups(jobs, f, recOf = () => null, now = 0) {
  const out = new Map(); for (const j of jobs) { const w = waiting(j, f, recOf(j.id), now); if (!out.has(w.code)) out.set(w.code, {...w, ids: []}); out.get(w.code).ids.push(j.id); }
  return [...out.values()].sort((a, b) => b.ids.length - a.ids.length);
}

/* ---------- why this worker ---------- */

const VALUE = {least_work: v => ms(v), least_outstanding: v => pct(v), power_of_two: v => pct(v)}, LEFT_OUT = {busy: 'full', suspect: 'silent', unreachable: 'lost', draining: 'being emptied', unhealthy: 'unable to work', left: 'signed off', model: 'without this model', no_model: 'without this model', avoid: 'just lost this request', avoided: 'just lost this request', backend_full: 'behind a full model server', breaker_open: 'resting after failures', full: 'full', places: 'full'};
export function choiceText(why, worker) {
  if (!why || typeof why !== 'object') return {lead: 'The coordinator gave no reason for this choice.', more: []};
  const w = workerName(worker), n = why.considered, more = [], out = Object.entries(why.excluded ?? {}).filter(([, v]) => v > 0);
  const lead = n === 1 ? `${w} was the only process that could take it, so there was nothing to choose.` : {
    round_robin: `It was the turn of ${w.toLowerCase()}.`, weighted_round_robin: `It was the turn of ${w.toLowerCase()}. Processes with more places have their turn more often.`,
    least_outstanding: `${w} had the smallest share of its places taken.`, least_work: `${w} was expected to finish this request first.`, power_of_two: `Two processes were drawn at random, and ${w.toLowerCase()} was the less loaded one.`,
  }[why.strategy] ?? `${w} was chosen by the strategy "${strategyName(why.strategy).toLowerCase()}".`;
  if (n > 1) more.push(`${int(n)} processes could take it.`);
  if (out.length) more.push(`Left out: ${out.map(([k, v]) => `${int(v)} ${LEFT_OUT[k] ?? k.replaceAll('_', ' ')}`).join(', ')}.`);
  const values = Object.entries(why.values ?? {}).filter(([, v]) => Number.isFinite(v));
  if (n > 1 && values.length > 1 && VALUE[why.strategy]) more.push(`${why.strategy === 'least_work' ? 'Expected time to finish' : 'Share of places taken'}: ${values.map(([k, v]) => `${workerName(k).toLowerCase()} ${VALUE[why.strategy](v)}`).join(', ')}.`);
  return {lead, more};
}

/* ---------- the record: what this page has seen ---------- */

// Takes snapshots and events in the order they arrive and keeps, for each request, its attempts. Times of one life of the coordinator
// are on its own clock. Each life is placed on the page's clock once, so that one axis can go on across a restart.
export function createLog({keep = 150, stories = 400} = {}) {
  const jobs = new Map(), story = [], gaps = []; let life = null, began = null, serial = 0, lastEpoch = 0, awayFrom = null, times = null;
  const tell = (at, ev, said) => { story.unshift({key: ++serial, at, type: ev.type, worker: ev.worker ?? null, job: ev.id ?? attemptJob(ev.attempt), to: ev.to ?? null, bad: false, loud: true, ...said}); if (story.length > stories) story.length = stories; };
  const open = r => { const a = r.attempts.at(-1); return a && a.to === null ? a : null; };
  const close = (a, to, end, more) => { if (a) Object.assign(a, {to: Math.max(a.from, to), end}, more); };
  function make(id, job, at) {
    const r = {id, size: job?.inputTokens ?? null, arrived: has(job?.arrivedAt) && life ? life.origin + job.arrivedAt : at, attempts: [], state: job?.state ?? 'queued', end: null, error: null, first: null, retryAt: null, recovered: null, partial: false, asked: 0};
    jobs.set(id, r);
    if (jobs.size > keep) for (const [k, x] of jobs) { if (jobs.size <= keep) break; if (x.end !== null || jobs.size > 2 * keep) jobs.delete(k); }
    return r;
  }
  const finish = (r, state, at, error = null) => { r.state = state; r.end = at; r.error = error; r.retryAt = null; close(open(r), at, state === 'done' ? 'done' : state); };
  function begin(job, at, worker, n, why) { const a = {n, worker, why: why ?? null, from: at, first: null, to: null, end: null, next: null, because: null, loss: null}; job.attempts.push(a); return a; }

  function newLife(origin, at, epoch = null, loose = false) {
    if (life) {
      const from = Math.min(awayFrom ?? life.heard, at); gaps.push({from, to: at, kind: 'restart'}); if (gaps.length > 20) gaps.shift();
      for (const r of jobs.values()) if (r.end === null) { close(open(r), from, 'lost', {loss: 'coordinator_restarted'}); r.state = 'unknown'; r.retryAt = null; }
      tell(at, {type: 'restart'}, {text: 'The coordinator was started again. Attempts from before do not count any more.', bad: true});
      awayFrom = null;
    }
    life = {origin, epoch, now: 0, seq: 0, heard: at, loose};
  }
  // A job as the gateway lists it. Repairs what was missed, and never overrules an event that is newer than the snapshot.
  function repair(job) {
    const T = t => life.origin + t, known = jobs.get(job.id), r = known ?? make(job.id, job, T(job.arrivedAt)), given = job.assignment ?? null, n = given ? attemptNo(given.attempt) ?? job.attempts : job.attempts;
    if (!known) { // the page was opened later: the phases are known from the gateway, the workers of earlier attempts are not
      for (const s of job.lifecycle ?? []) {
        if (s.state === 'running') begin(r, T(s.t), null, null, null);
        else if (s.state === 'streaming') { const a = open(r); if (a) a.first = T(s.t); r.first ??= T(s.t); }
        else if (s.state === 'queued') close(open(r), T(s.t), 'gone', {loss: null, next: 'requeued'});
      }
      if (r.attempts.length > 1 || (r.attempts.length && !given)) r.partial = true;
      const a = r.attempts.at(-1); if (a && given && job.state !== 'queued') Object.assign(a, {worker: given.worker, n, why: given.why ?? null});
    } else if (!over(r.state)) {
      const a = open(r);
      if (['running', 'streaming'].includes(job.state)) {
        if (given && (!a || a.worker !== given.worker || (has(a.n) && a.n !== n))) { close(a, T(job.dispatchedAt ?? life.now), 'gone', {loss: null}); begin(r, T(job.dispatchedAt ?? life.now), given.worker, n, given.why); r.partial = true; }
        const b = open(r); if (b && b.first === null && has(job.firstTextMs)) { b.first = T(job.arrivedAt + job.firstTextMs); r.first ??= b.first; }
      } else if (job.state === 'queued' && a) { close(a, T(life.now), 'gone', {loss: null, next: 'requeued'}); r.partial = true; }
    }
    r.size ??= job.inputTokens ?? null;
    if (over(job.state)) { if (!over(r.state)) finish(r, job.state, has(job.totalMs) ? T(job.arrivedAt + job.totalMs) : T(life.now), job.error ?? null); } else r.state = job.state;
    return r;
  }
  return {
    jobs, story, gaps, get began() { return began; }, get life() { return life; }, get lostAt() { return awayFrom; },
    setTimes(t) { times = t ?? times; }, job: id => jobs.get(id) ?? null,
    // A snapshot of the gateway, received at page time `at`. A clock that went back means another process answers now.
    see(s, at) {
      const origin = at - s.now; began ??= at;
      if (!life || s.now < life.now - 500) newLife(origin, at); else if (life.loose || Math.abs(origin - life.origin) > 3000) { life.origin = origin; life.loose = false; } // the computer was asleep
      const stale = (s.lastSeq ?? Infinity) < life.seq; life.now = Math.max(life.now, s.now); life.heard = at; if (stale) return;
      const listed = new Set(); for (const j of s.jobs ?? []) { listed.add(j.id); repair(j); }
      if (Array.isArray(s.jobs)) for (const r of jobs.values()) if (r.end === null && !listed.has(r.id) && r.state !== 'unknown') { close(open(r), at, 'unknown'); r.state = 'unknown'; }
    },
    // What GET /v1/jobs/:id says about a request that the snapshot does not list any more. null: it is not known there either.
    answer(id, job, at) { const r = jobs.get(id); if (!r || r.end !== null) return; r.asked++; if (job && over(job.state)) finish(r, job.state, Math.max(at, r.attempts.at(-1)?.to ?? at), job.error ?? null); },
    unknown: () => [...jobs.values()].filter(r => r.state === 'unknown' && r.asked < 3).slice(0, 10).map(r => r.id),
    // The number of the coordinator's life from GET /v1/fleet. It also shows a restart that was too quick for the clock.
    epoch(n, at, now = null) { if (!Number.isFinite(n) || !life || n <= (life.epoch ?? 0)) return; if (life.epoch === null) { if (n > lastEpoch) life.epoch = lastEpoch = n; return; } newLife(has(now) ? at - now : at, at, n, !has(now)); lastEpoch = n; },
    away(at) { if (life) awayFrom ??= at; },
    back(at) { if (awayFrom === null) return; gaps.push({from: awayFrom, to: at, kind: 'silence'}); tell(at, {type: 'page'}, {text: `This page heard nothing for ${ms(at - awayFrom)}. What happened in that time may be missing here.`}); awayFrom = null; },
    fold(ev) {
      if (!life) return; life.seq = Math.max(life.seq, ev.seq ?? 0);
      const at = life.origin + ev.t; life.now = Math.max(life.now, ev.t); life.heard = Math.max(life.heard, at);
      if (ev.type === 'reset') jobs.clear();
      const id = ev.id, r = id ? jobs.get(id) ?? make(id, ev.job, at) : null;
      if (r) {
        r.size ??= ev.inputTokens ?? ev.job?.inputTokens ?? null;
        const prev = r.attempts.at(-1), cur = open(r);
        if (ev.type === 'assigned') { close(cur, at, 'gone', {loss: null}); begin(r, at, ev.worker, attemptNo(ev.attempt), ev.why); r.state = 'running'; r.retryAt = null; }
        else if (ev.type === 'first_text') { r.state = 'streaming'; r.first ??= at; if (cur) cur.first ??= at; }
        else if (ev.type === 'attempt_lost') {
          const n = attemptNo(ev.attempt), a = r.attempts.findLast(x => has(n) && x.n === n) ?? cur ?? prev;
          if (a) close(a, a.to === null ? at : Math.min(a.to, at), isLoss(ev.why) ? 'lost' : 'failed', {loss: ev.why ?? 'unknown', next: ev.next ?? null, because: ev.because ?? null}); else r.partial = true;
          if (r.end === null && ev.next === 'requeued') r.state = 'queued';
        } else if (ev.type === 'retry') { close(cur, at, 'failed', {next: 'requeued', loss: ev.error ?? null}); if (prev) prev.next = 'requeued'; r.state = 'queued'; r.retryAt = has(ev.delayMs) ? at + ev.delayMs : null; }
        else if (ev.type === 'completion') finish(r, 'done', at);
        else if (ev.type === 'cancellation') finish(r, 'cancelled', at);
        else if (ev.type === 'job_error') finish(r, 'failed', at, typeof ev.error === 'string' ? ev.error : ev.error?.code ?? null);
        else if (ev.type === 'recovered') { r.recovered = {at, as: ev.as ?? null}; if (r.end === null && notRepeated(ev.as)) finish(r, 'failed', at, ev.as); else if (r.state === 'unknown' && ev.as === 'queued') r.state = 'queued'; }
      }
      // `dispatch` and `worker` speak of the queue's own bookkeeping slots, which are not the processes.
      const told = story[0]?.type === 'attempt_lost' && story[0].job === id && ['retry', 'job_error'].includes(ev.type); // the same news again
      if (!told && !['dispatch', 'worker', 'progress'].includes(ev.type)) { const said = describeEvent(ev, {name: jobName, times}); tell(at, ev, ev.type === 'assigned' ? {...said, text: `${said.text}. ${choiceText(ev.why, ev.worker).lead}`} : said); }
    },
  };
}

/* ---------- lanes: one row for each request on one time axis ---------- */

export const notRepeated = error => ['interrupted_after_output', 'attempts_exhausted', 'resubmit_required'].includes(error);
const at2 = a => a.worker === null ? 'a worker this page did not see' : workerName(a.worker).toLowerCase();
export function outcome(r) {
  const a = r.attempts.at(-1);
  if (r.state === 'done') return 'finished'; if (r.state === 'cancelled') return 'cancelled'; if (r.state === 'failed') return 'failed';
  if (r.state === 'unknown') return 'not known'; if (a && a.to === null) return a.first !== null ? 'writing' : 'started'; return r.attempts.length ? 'waiting again' : 'waiting';
}
// The story of one request in sentences, for reading and for screen readers. Says only what was observed.
export function tripText(r, now, times = null) {
  const out = [];
  r.attempts.forEach((a, i) => {
    const on = cap1(at2(a)), took = ms((a.to ?? now) - a.from), text = a.first !== null ? 'after it had shown text' : 'before it had shown any text';
    if (a.to === null) out.push(`${on} ${a.first !== null ? 'is writing the answer' : 'has it, no text yet'}.`);
    else if (a.end === 'done') out.push(`${i ? `${on} took over and finished` : `${on} finished it`} in ${took}.`);
    else if (a.end === 'cancelled') out.push(`It was cancelled while ${at2(a)} had it.`);
    else if (a.end === 'unknown') out.push(`${on} had it. The coordinator does not list it any more.`);
    else if (a.end === 'lost') out.push(`${on} had it for ${took}. The attempt was lost ${text}.${a.loss && a.loss !== 'unknown' ? ` ${lossText(a.loss, a.worker, times)}` : ''}`);
    else if (a.end === 'gone') out.push(`${on} had it for ${took} and did not finish it. This page did not see why.`);
    else if (String(a.loss).startsWith('rejected_')) out.push(lossText(a.loss, a.worker, times));
    else out.push(`${on} failed after ${took}, ${text}.${a.loss && a.loss !== 'unknown' ? ` Reason given: ${String(a.loss).replaceAll('_', ' ')}.` : ''}`);
  });
  if (r.state === 'failed') out.push(errorText(r.error) || 'It failed.');
  else if (r.state === 'queued' && r.attempts.length) out.push('It had shown no text, so it waits for another attempt.');
  else if (r.state === 'queued') out.push('It waits for a place.');
  else if (r.state === 'done' && !r.attempts.length) out.push('It finished. This page did not see which worker had it.');
  else if (r.state === 'cancelled' && !r.attempts.length) out.push('It was cancelled before its turn came.');
  else if (r.state === 'unknown') out.push('The coordinator has not said what became of it.');
  return out.join(' ');
}
export const troubled = r => r.attempts.length > 1 || r.attempts.some(a => ['lost', 'failed', 'gone', 'unknown'].includes(a.end)) || ['failed', 'unknown'].includes(r.state);

// -> [{kind, key, from, to, worker, n, open, fresh, cut}] without regard to a window. Kinds: `wait` nobody works on it, `run` a worker has
// it and no text has come, `write` text is coming. `cut` says how it broke off, `fresh` that an attempt begins here.
export function pieces(r, now) {
  const out = []; let t = r.arrived;
  r.attempts.forEach((a, i) => {
    const end = a.to ?? Math.max(now, a.from), mid = a.first === null ? end : Math.min(Math.max(a.first, a.from), end), cut = ['lost', 'failed', 'gone', 'unknown'].includes(a.end) ? a.end : null, same = {worker: a.worker, n: a.n ?? i + 1, open: a.to === null};
    if (a.from > t) out.push({kind: 'wait', key: 'w' + i, from: t, to: a.from, again: i > 0});
    if (mid > a.from || mid === end) out.push({...same, kind: 'run', key: 'r' + i, from: a.from, to: mid, fresh: true, cut: mid === end ? cut : null});
    if (end > mid) out.push({...same, kind: 'write', key: 't' + i, from: mid, to: end, fresh: mid === a.from, cut});
    t = Math.max(t, end);
  });
  const last = r.end ?? now; if ((!r.attempts.length || r.attempts.at(-1).to !== null) && last > t && !(r.end !== null && r.attempts.length)) out.push({kind: r.state === 'unknown' ? 'unknown' : 'wait', key: 'w' + r.attempts.length, from: t, to: last, again: r.attempts.length > 0});
  return out;
}
// Rows for the figure, oldest first, cut to the window. `worker` and `id` are filters, `span` is the length of the window or null for all.
export function lanes(log, now, {worker = null, id = null, trouble = false, span = null, limit = 16} = {}) {
  const moved = r => r.end ?? now, match = [...log.jobs.values()].filter(r => (!worker || r.attempts.some(a => a.worker === worker)) && (!id || r.id === id) && (!trouble || troubled(r)));
  if (!match.length) return {rows: [], from: 0, to: 0, gaps: [], more: 0, hidden: log.jobs.size};
  const to0 = Math.max(...match.map(moved)), cut = span === null || id ? -Infinity : to0 - span, inside = match.filter(r => moved(r) > cut).sort((a, b) => a.arrived - b.arrived), shown = inside.slice(-limit);
  const from = Math.max(cut, Math.min(...shown.map(r => r.arrived))), to = Math.max(from + 2000, to0);
  return {from, to, more: inside.length - shown.length, hidden: log.jobs.size - inside.length, gaps: log.gaps.filter(g => g.to > from && g.from < to).map(g => ({...g, from: Math.max(from, g.from), to: Math.min(to, g.to)})),
    rows: shown.map(r => ({rec: r, parts: pieces(r, now).filter(p => p.to >= from && p.from <= to).map(p => ({...p, from: Math.max(from, p.from), fresh: p.fresh || p.from < from}))}))};
}

/* ---------- failure lab: what should happen, and what did ---------- */

// Real numbers at one moment. null means that nobody answered.
export function reading(f, s) { const c = f && capacity(f); return {ready: c?.ready ?? null, connected: c?.connected ?? null, waiting: s ? s.queued?.length ?? 0 : null, running: s ? s.running?.length ?? 0 : null, done: (s?.totals ?? s?.summary)?.done ?? null, failed: (s?.totals ?? s?.summary)?.failed ?? null, lost: f ? sum(f.workers ?? [], w => w.lost) : null, epoch: f?.epoch ?? null}; }
export const READINGS = [['connected', 'Worker processes connected'], ['waiting', 'Requests waiting'], ['running', 'Requests being served'], ['done', 'Requests finished'], ['failed', 'Requests failed'], ['lost', 'Attempts lost with a worker'], ['epoch', 'Life of the coordinator']];

const row = (what, expected, got, ok) => ({what, expected, got, ok}), notYet = 'not yet', yes = v => v === null ? null : Boolean(v);
export function verdict(rows) {
  const open = rows.filter(r => r.ok === null).length, off = rows.filter(r => r.ok === false).length;
  return off ? {ok: false, text: `${int(off)} of ${int(rows.length)} results ${off === 1 ? 'differs' : 'differ'} from what was expected.`} : open ? {ok: null, text: `${int(rows.length - open)} of ${int(rows.length)} results are in.`} : {ok: true, text: 'Everything happened as expected.'};
}
// A worker was stopped while it had the request. `shown`: whether the experiment wanted text to be out by then. `over`: no more waiting.
export function judgeLoss(r, victim, {shown, leaseMs = null, killedAt = null, over: closed = false} = {}) {
  const hit = r?.attempts.findIndex(a => a.worker === victim) ?? -1, a = hit < 0 ? null : r.attempts[hit], lost = a?.end === 'lost', after = a ? r.attempts.slice(hit + 1) : [], next = after[0] ?? null, done = r ? r.end !== null : false, end = done || closed, W = workerName(victim);
  const noticed = row(`The loss of ${W.toLowerCase()} is noticed`, Number.isFinite(leaseMs) ? `after about ${ms(leaseMs)} of silence` : 'when its time limit has passed',
    lost ? killedAt === null ? 'noticed' : `${ms(Math.max(0, a.to - killedAt))} after it was stopped` : a && a.to !== null ? `no, the attempt had ended before (${a.end})` : closed ? 'not noticed' : notYet, lost ? true : a && a.to !== null ? false : closed ? false : null);
  const text = row('Text shown by then', shown ? 'some' : 'none', a ? a.first !== null ? 'some' : lost || end ? 'none' : 'none so far' : notYet, !a || (!lost && !end) ? null : (a.first !== null) === shown);
  const state = done ? outcome(r) + (r.error ? `, ${r.error.replaceAll('_', ' ')}` : '') : closed ? `still ${r ? outcome(r) : 'not known'}` : notYet, tries = `${plural(r?.attempts.length ?? 0, 'attempt')}`;
  return shown ? [noticed, text, row('Another attempt', 'none, although other workers are free', next ? `yes, on ${at2(next)}` : end ? 'none' : notYet, next ? false : end ? true : null), row('End of the request', 'failed, because text had been shown', state, done ? r.error === 'interrupted_after_output' : closed ? false : null)]
    : [noticed, text, row('Another worker takes over', 'yes', next ? next.worker === victim ? `no, ${W.toLowerCase()} got it again` : cap1(at2(next)) : end ? 'no' : notYet, next ? next.worker !== victim : end ? false : null), row('End of the request', 'finished, 2 attempts', done || closed ? `${state}, ${tries}` : state, done ? r.state === 'done' && r.attempts.length === 2 : closed ? false : null)];
}
// What the rules promise for one request if the coordinator ends now. `before`: {state, text: shown, secret: it has a private text}.
export function promise(before) {
  if (over(before.state)) return {kind: 'over', words: 'it was already over'};
  if (before.text) return {kind: 'broken', error: 'interrupted_after_output', words: 'fails, because text had been shown'};
  return before.secret ? {kind: 'resend', error: 'resubmit_required', words: 'must be sent again, its text was never stored'} : {kind: 'back', words: 'comes back and is finished'};
}
// before and after: Map id -> job. `after` holds what the new coordinator says, null where it does not know the request.
export function judgeRestart(before, after, {epochs: [e0, e1] = [], awayMs = null, over: closed = false} = {}) {
  const again = Number.isFinite(e1) && e1 > e0, rows = [row('The coordinator comes back', 'as a new life with a higher number', again ? `life ${e1} after life ${e0}${awayMs === null ? '' : `, no answer for ${ms(awayMs)}`}` : closed ? 'it did not come back' : notYet, again ? true : closed ? false : null)];
  const NAMES = {back: ['without text shown', 'come back and finish'], resend: ['with a private text', 'must be sent again'], broken: ['with text already shown', 'fail and are not repeated']};
  for (const kind of ['back', 'resend', 'broken']) {
    const ids = [...before].filter(([, b]) => promise(b).kind === kind).map(([id]) => id); if (!ids.length) continue;
    const ends = ids.map(id => { const j = after.get(id), want = promise(before.get(id)); return !again || j === undefined ? null : j === null ? false : !over(j.state) ? null : want.error ? j.error === want.error : j.state === 'done'; }), n = v => ends.filter(e => e === v).length;
    const odd = ids.filter((_, i) => ends[i] === false).map(id => { const j = after.get(id); return `${jobName(id)} ${j ? `is ${j.state}${j.error ? `, ${j.error.replaceAll('_', ' ')}` : ''}` : 'is not known any more'}`; });
    rows.push(row(`${plural(ids.length, 'request')} ${NAMES[kind][0]}`, NAMES[kind][1], !again && !closed ? notYet : [n(true) && `${int(n(true))} as expected`, n(null) && `${int(n(null))} ${closed ? 'not over in time' : 'not over yet'}`, ...odd].filter(Boolean).join(', '), odd.length ? false : n(null) ? closed ? false : null : true));
  }
  const idle = [...before.values()].filter(b => over(b.state)).length; if (idle) rows.push(row(`${plural(idle, 'request')} already over before`, 'nothing to lose', 'not affected by the rules', true));
  return rows;
}

// One action on one worker. `words` is shown before the click, `done` decides from the changes of state seen since the click.
const list = a => a.length ? a.map(s => FLEET_STATES[s.to] ?? s.to).join(', then ') : 'no change of state';
export function expectation(action, {workerId = null, times = {}, holdMs = 0} = {}) {
  const w = has(workerId) ? workerName(workerId) : 'The worker', lease = times.leaseMs ?? 6000, short = holdMs > 0 && holdMs < (times.selfStopMs ?? 5000), margin = 4000;
  const E = {
    add: [`A new worker process starts, connects and can take work.`, 15000, s => s.some(x => x.to === 'ready')],
    drain: [`${w} gets no new request. What it has is finished first.`, 3000, s => s.some(x => x.to === 'draining')],
    resume: [`${w} takes new requests again.`, 3000, s => s.some(x => ['ready', 'busy'].includes(x.to))],
    slow: [`${w} works four times slower from now on. It stays connected, and with the strategy "${STRATEGIES.least_work[0].toLowerCase()}" it should get fewer requests.`, 3000, (s, t) => t ? !s.some(x => ['suspect', 'unreachable'].includes(x.to)) : null, true],
    fast: [`${w} works at its own speed again.`, 3000, (s, t) => t ? !s.some(x => ['suspect', 'unreachable'].includes(x.to)) : null, true],
    isolate: short ? [`${w} is silent for ${ms(holdMs)}, which is shorter than its limit of ${ms(lease)}. It answers again in time and keeps what it has.`, holdMs + margin, (s, t) => s.some(x => x.to === 'unreachable') ? false : t ? true : null, true]
      : [`${w} is silent for ${ms(holdMs)}. After ${ms(lease)} the coordinator gives it up, and a request that had shown no text goes to another worker. Then ${w.toLowerCase()} connects again.`, holdMs + margin + lease, s => { const i = s.findIndex(x => x.to === 'unreachable'); return i >= 0 && s.slice(i + 1).some(x => ['ready', 'busy'].includes(x.to)); }],
    freeze: [`${w} stands completely still for ${ms(holdMs)} and cannot even notice it. After ${ms(lease)} it is given up. When it wakes up it must throw away its old work and connect again.`, holdMs + margin + lease, s => { const i = s.findIndex(x => x.to === 'unreachable'); return i >= 0 && s.slice(i + 1).some(x => ['ready', 'busy'].includes(x.to)); }],
    kill: [`${w} ends at once and cannot say goodbye. After ${ms(lease)} of silence it is given up. It does not come back by itself.`, lease + margin, s => s.some(x => x.to === 'unreachable')],
    restart: [`${w} ends and starts again as a new process. What the old process had is lost at once, without waiting for the time limit.`, 15000, s => s.some(x => x.fresh || (x.to === 'ready' && x.from !== 'busy'))],
  }[action];
  return E ? {words: E[0], withinMs: E[1], check: E[2], quiet: Boolean(E[3])} : null;
}
// seen: [{to, from, ms, fresh?}] since the click. -> {ok: true | false | null, text}
export function judgeAction(exp, seen, elapsed) {
  const late = elapsed >= exp.withinMs, v = exp.check(seen, late), said = `Seen: ${list(seen)}${seen.length ? `, the last after ${ms(seen.at(-1).ms)}` : ''}.`;
  if (v) return {ok: true, text: `As expected. ${said}`};
  if (v === false && (late || exp.quiet)) return {ok: false, text: `This differs from what was expected${late ? ` within ${ms(exp.withinMs)}` : ''}. ${said}`};
  return {ok: null, text: seen.length ? `Going on. ${said}` : 'Going on. Nothing has been reported yet.'};
}
// Sizes for the experiments: long enough that a person can press a button while the worker still reads, short enough that the slowest
// worker can read the whole of it and write the answer within the time limit, because it may be the one that takes over.
export const ANSWER = 64; // tokens; the synthetic workers write fewer
export function readingSize(f, wantMs, {timeoutMs = 30000, slower = 1, max = 60000} = {}) {
  const on = (f?.workers ?? []).filter(w => isConnected(w)), of = k => on.map(w => w.speed?.[k]).filter(v => v > 0);
  const fast = Math.max(...of('inputRate'), 0) || 4000, slow = Math.min(...of('inputRate'), fast), writing = slower > 1 ? 0 : ANSWER * 1000 / Math.min(...of('outputRate'), 1000); // a slowed worker is stopped at its first word
  return Math.round(Math.max(100, Math.min(max, fast / slower * wantMs / 1000, slow / slower * Math.max(0, timeoutMs * .85 - writing) / 1000)));
}
