'use strict';
// MOCK generator. Nothing here is real model output. The planned output (chunk count, text,
// delays) is derived inside the worker from the job id and size; the scheduler never sees it.
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(Object.assign(new Error('aborted'), {code: 'aborted'}));
    const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    function onAbort() { clearTimeout(t); reject(Object.assign(new Error('aborted'), {code: 'aborted'})); }
    signal.addEventListener('abort', onAbort, {once: true});
  });
}

function plan(job) {
  const n = Number(job.id.replace(/\D/g, '')) || 0;
  return {chunks: 6 + ((job.inputTokens + n * 7) % 9)};
}

// msPerInputToken: simulated prefill delay; chunkMs: delay between mock chunks.
function createMockWorker({msPerInputToken = 0.25, chunkMs = 30, sleepFn = sleep} = {}) {
  return {
    mock: true,
    async run(job, ctx) {
      await sleepFn(job.inputTokens * msPerInputToken, ctx.signal);
      const {chunks} = plan(job);
      for (let i = 0; i < chunks; i++) {
        await sleepFn(chunkMs, ctx.signal);
        ctx.text(`[mock ${i + 1}/${chunks}] `);
      }
    },
  };
}

module.exports = {createMockWorker, sleep, plan};
