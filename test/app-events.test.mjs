// The event log must describe what the real queue sends. The page once expected numbered workers while the gateway names
// them 'w1', so every worker event was reported as "The workers are back on the live queue" and worker 1 was shown as "w11".
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {describeEvent, workerName} from '../web/app/lib/events.mjs';
const require = createRequire(import.meta.url);
const {createQueue} = require('../queue.js'), {createMockWorker} = require('../mock-worker.js');

test('every event of a queue with failures is described in words that match it', async () => {
  const worker = createMockWorker({msPerInputToken: .02, chunkMs: 2}), events = [];
  const queue = createQueue({worker, workers: 1, timeoutMs: 300, maxRetries: 1, retryBaseMs: 5});
  queue.subscribe(e => events.push(e));
  const settled = async () => { while (queue.state().running.length + queue.state().queued.length) await new Promise(r => setTimeout(r, 5)); };
  worker.injectFault({kind: 'crash'});
  for (const inputTokens of [500, 900, 700]) queue.submit({inputTokens});
  await settled();
  worker.injectFault({kind: 'hang'});
  queue.submit({inputTokens: 600});
  await settled();
  queue.lease('comparison').release();

  const told = events.map(e => ({type: e.type, state: e.state, worker: e.worker, ...describeEvent(e)}));
  for (const {text} of told) assert.doesNotMatch(text, /undefined|null|NaN|\[object|w1|_/, text);
  const of = (type, state) => told.filter(e => e.type === type && (!state || e.state === state));
  assert.match(of('dispatch')[0].text, /^Request job-\d+ started on worker 1$/);
  assert.match(of('retry')[0].text, /is being tried again: worker crash$/);
  assert(of('job_error').length && of('job_error').every(e => e.bad));
  assert(of('worker', 'stopping').length && of('worker', 'stopping').every(e => e.text.startsWith('Worker 1 ')));
  assert.deepEqual(told.filter(e => /back on the live queue/.test(e.text)).map(e => e.state), ['released']);
  assert.deepEqual(told.filter(e => /reserved for an experiment/.test(e.text)).map(e => e.state), ['held']);
  assert.equal(workerName('w12'), 'Worker 12');
  await queue.close?.();
});
