// What a gateway event means, in words. Workers are named 'w1', 'w2' and so on by the gateway (docs/INTERFACES.md, docs/FLEET.md).
export const workerName = id => 'Worker ' + String(id).replace(/^w(?=\d)/, '');
export const WORKER_STATES = {idle: 'free', busy: 'working', stopping: 'stopping', open: 'resting after repeated failures'};
const LOUD = new Set(['job_error', 'retry', 'cancellation', 'fault', 'worker', 'attempt_lost', 'recovered']); // problems and recoveries

const WORDS = {arrival: 'joined the queue', dispatch: 'started', first_text: 'showed its first text', completion: 'finished',
  cancellation: 'was cancelled', job_error: 'failed', retry: 'is being tried again'};
const spaced = s => String(s).replaceAll('_', ' ');
const reasonOf = d => {
  const r = d.error?.message || (typeof d.error === 'string' ? d.error : '') || d.reason || '';
  return r ? ': ' + spaced(r) : '';
};

/* ---------- worker processes (docs/FLEET.md) ---------- */

// Attempts are named <job>.<epoch>.<n> in the fleet's own protocol, and may be a plain number elsewhere.
const PARTS = /^(.+)\.(\d+)\.(\d+)$/;
export const attemptNo = a => { const m = PARTS.exec(String(a)); return m ? Number(m[3]) : Number.isInteger(Number(a)) && a !== null && a !== '' ? Number(a) : null; };
export const attemptJob = a => PARTS.exec(String(a))?.[1] ?? null;
export const seconds = v => { const s = Math.round(v / 100) / 10; return `${s} second${s === 1 ? '' : 's'}`; };
const silence = times => Number.isFinite(times?.leaseMs) ? `for ${seconds(times.leaseMs)}` : 'for too long';

// Why an attempt ended too early, by the codes of fleet/registry.js, fleet/fleet.js and the store. Any other code is the worker's own
// failure. It is shown as it is, without a guess.
const LOSS = {
  lease_expired: (w, times) => `${w} has been silent ${silence(times)}.`,
  worker_replaced: w => `${w} was started again as a new process.`,
  worker_left: w => `${w} has signed off.`,
  worker_stopped: w => `${w} stopped working on the request without being asked to.`,
  not_held: w => `${w} reports that it does not have the request.`,
  stopped_itself: w => `${w} had no answer from the coordinator for too long and gave its work up.`,
  start_unconfirmed: w => `${w} did not confirm that it had started.`,
  coordinator_restarted: () => 'The coordinator was started again, and work from before does not count any more.',
};
const REFUSED = {rejected_full: 'it has no free place', rejected_draining: 'it is being emptied', rejected_not_ready: 'its model is not ready', rejected_model: 'it does not have the model'};
export function lossText(why, worker, times) {
  const w = worker === null || worker === undefined ? 'The worker' : workerName(worker), code = String(why ?? '');
  if (Object.hasOwn(LOSS, code)) return LOSS[code](w, times);
  if (code.startsWith('rejected_')) return `${w} did not accept the request${Object.hasOwn(REFUSED, code) ? `, because ${REFUSED[code]}` : `, reason given: ${spaced(code.slice(9))}`}.`;
  return `${w} could not finish the request${why ? `, reason given: ${spaced(why)}` : ''}.`;
}
// The same event also reports attempts that went wrong on a worker that is still there.
export const isLoss = why => !why || Object.hasOwn(LOSS, why);
// What follows for the request. By the rule of section 7 it is only sent back while no text has been accepted from it.
export function nextText(next, because, who = 'The request') {
  const b = String(because ?? '');
  if (next === 'requeued') return `${who} had shown no text, so it may run again.`;
  if (/after_output|interrupted/.test(b)) return `${who} had already shown text, so it is not started again. A second answer could say something else.`;
  if (/exhausted/.test(b)) return `${who} had shown no text, but it has used all its attempts. It is not started again.`;
  if (/resubmit/.test(b)) return `The text of ${who.charAt(0).toLowerCase() + who.slice(1)} was never stored, so it must be sent again.`;
  return next === 'failed' ? `${who} is not started again${b ? `, reason given: ${spaced(b)}` : ''}.` : '';
}
export const FLEET_STATES = {ready: 'ready for work', busy: 'all places taken', draining: 'finishes what it has, takes nothing new', unhealthy: 'connected, but cannot work right now',
  suspect: 'silent, may be lost', unreachable: 'lost, silent for too long', left: 'signed off'};
function fleetWorker(d, times) {
  const w = workerName(d.worker), {from, to} = d, why = d.reason ? ` Reason given: ${spaced(d.reason)}.` : '', again = from === 'suspect' ? `${w} answers again.` : null;
  switch (to) {
    case 'ready': return [again ?? (from === 'busy' ? `${w} has a free place again.` : from === 'draining' ? `${w} takes new requests again.` : from === 'unhealthy' ? `${w} can take work now.` : `${w} has connected and can take work.`), from !== 'busy'];
    case 'busy': return [again ? `${again} All its places are taken.` : `${w} has no free place left.`, Boolean(again)];
    case 'draining': return [`${w} finishes what it has and takes nothing new.`, true];
    case 'unhealthy': // a process that has just connected has not opened its line for commands yet, and a dead one has lost it
      if (!from || ['unreachable', 'left'].includes(from) || d.reason === 'registered') return [`${w} has connected and is getting ready.`, false];
      if (/stream/.test(d.reason ?? '')) return [`${w} has lost the line over which it gets its work. It gets nothing new until the line is open again.`, true];
      return [`${w} is connected, but cannot work right now.${why}`, true, true];
    case 'suspect': return [`${w} has missed a sign of life. It gets no new work until it answers.`, true];
    case 'unreachable': return [/replaced/.test(d.reason ?? '') ? `${w} was replaced by a new process.` : `${w} has been silent ${silence(times)}. The coordinator has given it up.`, true, true];
    case 'left': return [`${w} has signed off.`, true];
    default: return [`${w} is now ${spaced(to)}.${why}`, true];
  }
}
function recoveredText(as, who) {
  const a = String(as ?? '');
  if (/resubmit/.test(a)) return [`${who} must be sent again after the restart, because its text was never stored`, true];
  if (/interrupted|after_output/.test(a)) return [`${who} had shown text before the restart, so it was not started again`, true];
  if (/exhausted/.test(a)) return [`${who} had used all its attempts before the restart and failed`, true];
  if (/queued|restored|continued|generated/.test(a)) return [`${who} came back after the restart and waits again`, false];
  return [`${who} was found again after the restart${a ? `, now: ${spaced(a)}` : ''}`, false];
}

// Event as sent: {seq, type, t, ...fields} -> {text, loud, bad}. `name` says how a request is called, `times` are the fleet's time limits.
export function describeEvent(d, {name = id => id, times = null} = {}) {
  const {type} = d, id = d.jobId ?? d.id, who = 'Request ' + name(id);
  const result = (text, bad = false, loud = LOUD.has(type)) => ({text, loud, bad});
  if (type === 'config') return result('Settings changed');
  if (type === 'reset') return result('The queue was reset');
  if (type === 'assigned') { const n = attemptNo(d.attempt); return result(`${who} went to ${workerName(d.worker).toLowerCase()}${n > 1 ? `, attempt ${n}` : ''}`); }
  if (type === 'attempt_lost') return result([lossText(d.why, d.worker, times), nextText(d.next, d.because, who)].filter(Boolean).join(' '), d.next === 'failed');
  if (type === 'fleet_worker') { const [text, loud, bad = false] = fleetWorker(d, times); return result(text, bad, loud); }
  if (type === 'coordinator_paused') return result(`The coordinator itself stood still for ${seconds(d.ms ?? 0)}. Silence in that time says nothing about the workers, so each of them got its full time again.`, false, true);
  if (type === 'stale') { const job = attemptJob(d.attempt); return result(`A late message from ${workerName(d.worker).toLowerCase()}${job ? ` about request ${name(job)}` : ''} was ignored, because that attempt is over`); }
  if (type === 'recovered') { const [text, bad] = recoveredText(d.as, who); return result(text, bad); }
  if (type === 'worker') {
    if (d.worker === null || d.worker === undefined) return result(d.state === 'held' ? 'All workers are reserved for an experiment' : 'The workers are back on the live queue');
    if (d.stuck) return result(`${workerName(d.worker)} has not stopped yet, so it gets no new request`, true);
    return result(`${workerName(d.worker)} is ${WORKER_STATES[d.state] ?? d.state}`, d.state === 'open');
  }
  if (type === 'fault') return result(d.applied || id !== undefined ? `${who} was hit by the fault: ${d.kind}` : `Fault armed: ${d.kind}${d.count > 1 ? `, ${d.count} times` : ''}`);
  if (type === 'job_error' && d.error === 'too_late') return result(`${who} was refused, because it could no longer be on time`);
  const on = type === 'dispatch' && d.worker ? ` on ${workerName(d.worker).toLowerCase()}` : '';
  return result(`${who} ${WORDS[type] ?? type}${on}${['job_error', 'retry'].includes(type) ? reasonOf(d) : ''}`, type === 'job_error');
}
