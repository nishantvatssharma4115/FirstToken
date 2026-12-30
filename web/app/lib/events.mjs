// What a gateway event means, in words. Workers are named 'w1', 'w2' and so on by the gateway (docs/INTERFACES.md).
export const workerName = id => 'Worker ' + String(id).replace(/^w(?=\d)/, '');
export const WORKER_STATES = {idle: 'free', busy: 'working', stopping: 'stopping', open: 'resting after repeated failures'};
const LOUD = new Set(['job_error', 'retry', 'cancellation', 'fault', 'worker']); // problems and recoveries

const WORDS = {arrival: 'joined the queue', dispatch: 'started', first_text: 'showed its first text', completion: 'finished',
  cancellation: 'was cancelled', job_error: 'failed', retry: 'is being tried again'};
const reasonOf = d => {
  const r = d.error?.message || (typeof d.error === 'string' ? d.error : '') || d.reason || '';
  return r ? ': ' + String(r).replaceAll('_', ' ') : '';
};

// Event as sent: {seq, type, t, ...fields} -> {text, loud, bad}
export function describeEvent(d) {
  const {type} = d, id = d.jobId ?? d.id;
  const result = (text, bad = false) => ({text, loud: LOUD.has(type), bad});
  if (type === 'config') return result('Settings changed');
  if (type === 'reset') return result('The queue was reset');
  if (type === 'worker') {
    if (d.worker === null || d.worker === undefined) return result(d.state === 'held' ? 'All workers are reserved for an experiment' : 'The workers are back on the live queue');
    if (d.stuck) return result(`${workerName(d.worker)} has not stopped yet, so it gets no new request`, true);
    return result(`${workerName(d.worker)} is ${WORKER_STATES[d.state] ?? d.state}`, d.state === 'open');
  }
  if (type === 'fault') return result(d.applied || id !== undefined ? `Request ${id} was hit by the fault: ${d.kind}` : `Fault armed: ${d.kind}${d.count > 1 ? `, ${d.count} times` : ''}`);
  if (type === 'job_error' && d.error === 'too_late') return result(`Request ${id} was refused, because it could no longer be on time`);
  const on = type === 'dispatch' && d.worker ? ` on ${workerName(d.worker).toLowerCase()}` : '';
  return result(`Request ${id} ${WORDS[type] ?? type}${on}${['job_error', 'retry'].includes(type) ? reasonOf(d) : ''}`, type === 'job_error');
}
