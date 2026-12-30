import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {runExperiment, EXPERIMENT_NAMES} from '../research/run.mjs';
import {buildReport} from '../research/report.mjs';
const read = f => fs.readFileSync(new URL('../research/' + f, import.meta.url), 'utf8');

test('saved experiments use at least 20 seeds, say they are simulated, and never touch the test split', () => {
  for (const name of EXPERIMENT_NAMES) {
    const r = JSON.parse(read(`results/${name}.json`));
    assert.equal(r.simulated, true); assert(r.seeds.length >= 20); assert.match(r.fingerprint.sha256, /^[0-9a-f]{64}$/);
    if (r.config.azure) assert(r.config.azure.rows[1] <= 7055);
  }
});
test('REPORT.md is exactly what the results files produce, so no number in it is typed by hand', () => assert.equal(read('REPORT.md'), buildReport()));
test('an experiment gives the same numbers twice', () => {
  const run = () => runExperiment('overload-and-faults', {seeds: 2});
  assert.deepEqual(run(), run()); assert.throws(() => runExperiment('nope'));
});
