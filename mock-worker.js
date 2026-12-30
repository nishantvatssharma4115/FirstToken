'use strict';
// MOCK generator. Nothing here is real model output. The planned output (chunk count, text,
// delays) is derived inside the worker from the job; the scheduler never sees it.
//
// Fault injection for the failure laboratory (see createMockWorker):
//   worker.injectFault({kind: 'crash' | 'slow' | 'hang', count})   the next `count` jobs misbehave
//   worker.clearFaults()                                           forget faults not yet used
//   worker.faultState()  -> {pending: [{kind, remaining}], applied: {crash, slow, hang}}
const FAULT_KINDS = ['crash', 'slow', 'hang'];
const MAX_FAULTS = 1000; // jobs that may be waiting to misbehave at any moment

const err = (code, message, extra) => Object.assign(new Error(message || code), {code, retryable: false, ...extra});

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(err('aborted'));
    const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    function onAbort() { clearTimeout(t); reject(err('aborted')); }
    signal.addEventListener('abort', onAbort, {once: true});
  });
}

// Never makes progress; rejects as soon as it is aborted.
function hang(signal) {
  return new Promise((_, reject) => {
    if (signal.aborted) return reject(err('aborted'));
    signal.addEventListener('abort', () => reject(err('aborted')), {once: true});
  });
}

// FNV-1a with a final mix, so keys that differ in one character land far apart.
function hash(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
  return (h ^ (h >>> 15)) >>> 0;
}

// Job ids keep counting up across runs, so a length taken from the id changes every time a workload is repeated,
// and two policies compared on "the same" burst would really be given different work. planKey names the job's place
// in the workload instead, so repeating the workload repeats its output lengths. Without a key: the old behaviour.
function plan(job) {
  let extra;
  if (typeof job.planKey === 'string' && job.planKey) extra = hash(job.planKey + '|' + job.inputTokens) % 9;
  else extra = (job.inputTokens + (Number(job.id.replace(/\D/g, '')) || 0) * 7) % 9;
  const chunks = 6 + extra;
  return {chunks: Number.isInteger(job.maxTokens) && job.maxTokens > 0 ? Math.min(chunks, job.maxTokens) : chunks};
}

const bounded = (v, name, lo, hi, whole = true) => {
  if (typeof v !== 'number' || !(v >= lo && v <= hi) || (whole && !Number.isInteger(v)))
    throw err('invalid_fault', `${name} must be ${whole ? 'an integer' : 'a number'} ${lo}..${hi}`);
  return v;
};

// msPerInputToken: simulated prefill delay; chunkMs: delay between mock chunks. One chunk counts as one token.
function createMockWorker({msPerInputToken = 0.25, chunkMs = 30, sleepFn = sleep} = {}) {
  let pending = [];
  const applied = {crash: 0, slow: 0, hang: 0};
  const faultState = () => ({pending: pending.map(f => ({kind: f.kind, remaining: f.remaining})), applied: {...applied}});

  function takeFault() {
    const f = pending[0];
    if (!f) return null;
    if (--f.remaining === 0) pending.shift();
    applied[f.kind]++;
    return f;
  }

  async function generate(job, ctx, fault) {
    const pace = fault?.kind === 'slow' ? fault.factor : 1;
    const {chunks} = plan(job);
    const failAt = fault && fault.kind !== 'slow' ? Math.min(fault.afterChunks, chunks) : -1;
    const t0 = performance.now();
    await sleepFn(job.inputTokens * msPerInputToken * pace, ctx.signal);
    const t1 = performance.now();
    for (let i = 0; i <= chunks; i++) {
      if (i === failAt) {
        if (fault.kind === 'hang') await hang(ctx.signal);
        throw err('worker_crash', 'injected mock crash', {retryable: i === 0}); // text already shown cannot be taken back
      }
      if (i === chunks) break;
      await sleepFn(chunkMs * pace, ctx.signal);
      ctx.upstream?.();
      ctx.text(`[mock ${i + 1}/${chunks}] `);
    }
    const ms = v => Math.round(v * 1000) / 1000;
    ctx.usage?.({promptTokens: job.inputTokens, outputTokens: chunks, loadMs: 0, promptEvalMs: ms(t1 - t0), evalMs: ms(performance.now() - t1)});
  }

  return {
    mock: true,
    // What a scheduler may know about this worker's speed. Without it, estimates such as "about 15 ms to read" are wrong.
    rates: msPerInputToken > 0 && chunkMs > 0 ? {inputRate: 1000 / msPerInputToken, outputRate: 1000 / chunkMs} : undefined,
    modelId: 'mock-worker',

    // Faults are used in the order they were injected, one per job, when the job starts running.
    //   crash: the job fails with code worker_crash. By default before any text, so it is safe to retry.
    //   slow:  every delay of the job is multiplied by `factor`.
    //   hang:  the job stops making progress until it is aborted.
    // afterChunks (crash, hang): let that many chunks out first. stopMs (any kind): how long the worker keeps its
    // slot after an abort, to show a slot that is still stopping. Bad input throws code invalid_fault.
    injectFault({kind, count = 1, factor = 5, afterChunks = 0, stopMs = 0} = {}) {
      if (!FAULT_KINDS.includes(kind)) throw err('invalid_fault', 'kind must be crash, slow or hang');
      bounded(count, 'count', 1, MAX_FAULTS);
      bounded(factor, 'factor', 1, 1000, false);
      bounded(afterChunks, 'afterChunks', 0, 1000);
      bounded(stopMs, 'stopMs', 0, 10000, false);
      if (pending.reduce((n, f) => n + f.remaining, count) > MAX_FAULTS) throw err('invalid_fault', `at most ${MAX_FAULTS} faults may be waiting`);
      pending.push({kind, remaining: count, factor, afterChunks, stopMs});
      return faultState();
    },
    clearFaults() { pending = []; return faultState(); },
    faultState,

    async run(job, ctx) {
      if (ctx.signal.aborted) throw err('aborted'); // does not use up a fault
      const fault = takeFault();
      try { await generate(job, ctx, fault); }
      catch (e) {
        if (e.code === 'aborted' && fault?.stopMs > 0) await new Promise(r => setTimeout(r, fault.stopMs));
        throw e;
      }
    },
  };
}

module.exports = {createMockWorker, sleep, plan, FAULT_KINDS};
