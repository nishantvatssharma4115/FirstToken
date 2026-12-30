'use strict';
const test = require('node:test');
const assert = require('node:assert');
const {runFaultDemo} = require('../fault-demo');

test('fault demo: overload, slow/failed/hung workers, disconnects recover', async () => {
  const r = await runFaultDemo();
  const [over, disc, rec, post] = r.phases;
  assert.strictEqual(over.accepted, 7); // 2 running + 5 waiting
  assert.strictEqual(over.rejected, 13);
  assert.ok(disc.cancelledRunning);
  assert.ok(rec.drained);
  assert.deepStrictEqual(rec.errors.sort(), ['job-000002:mock_crash', 'job-000007:timeout']);
  assert.ok(post.allDone);
});

test('fault demo: no stranded slots, no duplicate completions, bounded memory', async () => {
  const r = await runFaultDemo();
  for (const [k, v] of Object.entries(r.invariants)) assert.ok(v, k);
  assert.ok(r.ok);
});
