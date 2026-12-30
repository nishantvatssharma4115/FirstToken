'use strict';
// The states a job may be in and the only moves between them. An illegal move is a bug in the queue, so it throws.
const NEXT = {
  queued: ['running', 'cancelled', 'failed'],
  running: ['streaming', 'done', 'failed', 'cancelled', 'queued'], // back to queued: a retry, before any text was sent
  streaming: ['done', 'failed', 'cancelled'],                      // never back: a retry would repeat visible text
  done: [], failed: [], cancelled: [],
};
const isFinal = state => NEXT[state].length === 0;
function transition(job, to, t) {
  if (!NEXT[job.state]?.includes(to)) throw new Error(`illegal job transition ${job.state} -> ${to}`);
  job.state = to; job.lifecycle.push({state: to, t});
}
module.exports = {NEXT, isFinal, transition};
