'use strict';
// Deterministic local fault demo (MOCK workers, in process, no network).
// Run: node fault-demo.js   -> prints a recovery timeline and invariant results.
// Outcomes (not timings) are deterministic: each job's behaviour is scripted by its id.
const {createQueue} = require('./queue');

const wait = ms => new Promise(r => setTimeout(r, ms));
const abortErr = () => Object.assign(new Error('aborted'), {code: 'aborted'});

// behaviour per job number: ok | slow | fail | hang
function scriptedWorker(script, stats) {
  return {
    mock: true,
    async run(job, ctx) {
      const kind = script[Number(job.id.replace(/\D/g, ''))] || 'ok';
      stats.active++; stats.maxActive = Math.max(stats.maxActive, stats.active);
      stats.started++;
      // A slot is released when the queue aborts the job, which is before this async function unwinds.
      let released = false;
      const release = () => { if (!released) { released = true; stats.active--; } };
      ctx.signal.addEventListener('abort', release, {once: true});
      try {
        if (kind === 'fail') { await wait(2); throw Object.assign(new Error('boom'), {code: 'mock_crash'}); }
        if (kind === 'hang' || kind === 'slow') {
          await new Promise((res, rej) => {
            const t = kind === 'slow' ? setTimeout(res, 40) : null;
            ctx.signal.addEventListener('abort', () => { clearTimeout(t); rej(abortErr()); }, {once: true});
          });
        }
        ctx.text('[mock] hello ');
        await wait(1);
        ctx.text('[mock] done');
      } finally { release(); }
    },
  };
}

async function drain(q, ms = 3000) {
  const end = Date.now() + ms;
  while (!q.idle() && Date.now() < end) await wait(5);
  return q.idle();
}

function tally(events) {
  const completions = {}, finals = {};
  for (const e of events) {
    if (e.type === 'completion') completions[e.id] = (completions[e.id] || 0) + 1;
    if (['completion', 'cancellation', 'job_error'].includes(e.type)) finals[e.id] = (finals[e.id] || 0) + 1;
  }
  return {completions, finals};
}

async function runFaultDemo({log = () => {}} = {}) {
  const report = {phases: [], invariants: {}};
  const allEvents = [];
  const stats = {active: 0, maxActive: 0, started: 0};
  // 1=slow 2=fail 3=ok 4=hang(client disconnects) 5=ok 6=ok(cancelled while queued) 7=hang(times out)
  const script = {1: 'slow', 2: 'fail', 4: 'hang', 7: 'hang'};
  const q = createQueue({worker: scriptedWorker(script, stats), workers: 2, maxQueue: 5, timeoutMs: 120, maxEvents: 40, maxDone: 10});
  q.subscribe(e => { allEvents.push(e); log(`  [${String(e.t).padStart(7)}ms] ${e.type} ${e.id || ''}`); });
  const deadListener = q.subscribe(() => { throw new Error('dead sse client'); });
  const quietListener = q.subscribe(() => {});

  // Phase 1: overload
  log('Phase 1: overload (20 submits, 2 workers, queue limit 5)');
  let accepted = 0, rejected = 0;
  for (let i = 0; i < 20; i++) {
    try { q.submit({inputTokens: 10 + i, sizeSource: 'demo'}); accepted++; }
    catch (e) { if (e.status === 429) rejected++; else throw e; }
  }
  report.phases.push({name: 'overload', accepted, rejected});
  log(`  accepted=${accepted} rejected(429)=${rejected}`);

  // Phase 2: disconnects. job 6 leaves while queued; job 4 leaves while running (once started).
  log('Phase 2: client disconnects');
  q.cancel('job-000006');
  quietListener(); // an SSE client going away
  let cancelledRunning = false;
  for (let i = 0; i < 400 && !cancelledRunning; i++) {
    const j = q.get('job-000004');
    if (j && j.state === 'running') { q.cancel('job-000004'); cancelledRunning = true; } else await wait(5);
  }
  report.phases.push({name: 'disconnect', cancelledQueued: true, cancelledRunning});

  // Phase 3: recovery (fail, slow, timeout resolve by themselves)
  log('Phase 3: waiting for slow / failed / hung workers to resolve');
  const drained = await drain(q);
  const snap = q.snapshot();
  const byState = {};
  for (const j of snap.jobs) byState[j.state] = (byState[j.state] || 0) + 1;
  report.phases.push({name: 'recovery', drained, byState, errors: snap.jobs.filter(j => j.error).map(j => j.id + ':' + j.error)});
  log(`  drained=${drained} states=${JSON.stringify(byState)}`);

  // Phase 4: service still works after faults
  log('Phase 4: new work after the faults');
  const after = [1, 2, 3].map(() => q.submit({inputTokens: 5, sizeSource: 'demo'}).id);
  await drain(q);
  const afterDone = after.every(id => q.get(id).state === 'done');
  report.phases.push({name: 'post-fault', jobs: after, allDone: afterDone});
  log(`  post-fault jobs done: ${afterDone}`);

  const {completions, finals} = tally(allEvents);
  const counts = q.counts;
  report.invariants.noStrandedSlots = counts.running === 0 && counts.queued === 0 && stats.active === 0;
  report.invariants.maxConcurrentWithinWorkers = stats.maxActive <= 2;
  report.invariants.noDuplicateCompletions = Object.values(completions).every(n => n === 1);
  report.invariants.oneFinalEventPerJob = Object.values(finals).every(n => n === 1);
  report.invariants.deadListenerDropped = counts.listeners <= 1 && counts.listeners >= 0;
  report.invariants.expectedOutcomes = byState.failed === 2 /* fail + timeout */ && byState.cancelled === 2 && cancelledRunning;
  q.close();

  // Phase 5: bounded memory under sustained load
  log('Phase 5: sustained load, bounded memory (300 jobs, maxEvents=50, maxDone=20)');
  const stats2 = {active: 0, maxActive: 0, started: 0};
  const q2 = createQueue({worker: scriptedWorker({}, stats2), workers: 2, maxQueue: 8, timeoutMs: 1000, maxEvents: 50, maxDone: 20});
  const ev2 = []; q2.subscribe(e => ev2.push(e));
  let peakEvents = 0, peakJobs = 0, sent = 0, over = 0;
  while (sent < 300) {
    try { q2.submit({inputTokens: 3, sizeSource: 'demo'}); sent++; }
    catch (e) { if (e.status !== 429) throw e; over++; await wait(3); }
    peakEvents = Math.max(peakEvents, q2.counts.events); peakJobs = Math.max(peakJobs, q2.counts.jobs);
  }
  await drain(q2);
  const t2 = tally(ev2);
  const c2 = q2.counts;
  report.phases.push({name: 'sustained', sent, overloadRejections: over, peakEvents, peakJobs});
  log(`  sent=${sent} 429s=${over} peakEvents=${peakEvents} peakJobs=${peakJobs}`);
  report.invariants.boundedMemory = peakEvents <= 50 && peakJobs <= 20 + 2 + 8 && c2.jobs <= 20;
  report.invariants.noStrandedSlotsSustained = c2.running === 0 && c2.queued === 0 && stats2.active === 0;
  report.invariants.noDuplicateCompletionsSustained = Object.values(t2.completions).every(n => n === 1) && Object.keys(t2.completions).length === 300;
  q2.close();

  report.ok = Object.values(report.invariants).every(Boolean);
  return report;
}

module.exports = {runFaultDemo};

if (require.main === module) {
  runFaultDemo({log: s => console.log(s)}).then(r => {
    console.log('\nInvariants (MOCK workers, in-process, no network):');
    for (const [k, v] of Object.entries(r.invariants)) console.log(`  ${v ? 'PASS' : 'FAIL'} ${k}`);
    process.exitCode = r.ok ? 0 : 1;
  });
}
