import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {runExperiment, EXPERIMENT_NAMES, fingerprint} from '../research/run.mjs';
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
test('--check-fresh exits 0 for matching results, and 1 once the simulator, the scheduler or a results file changes', () => {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'firsttoken-fresh-')), root = fileURLToPath(new URL('../', import.meta.url)); // never edits the real project
  try {
    for (const d of ['scheduler', 'sim', 'research']) fs.cpSync(path.join(root, d), path.join(copy, d), {recursive: true});
    const saved = name => path.join(copy, 'research/results', name + '.json'), check = () => spawnSync(process.execPath, [path.join(copy, 'research/run.mjs'), '--check-fresh'], {encoding: 'utf8'});
    for (const name of EXPERIMENT_NAMES) fs.writeFileSync(saved(name), JSON.stringify({fingerprint: fingerprint()}));
    assert.equal(check().status, 0);
    for (const file of ['sim/index.mjs', 'scheduler/index.mjs']) {
      const target = path.join(copy, file), before = fs.readFileSync(target);
      fs.appendFileSync(target, '\n// changed\n'); const r = check(); assert.equal(r.status, 1, file); assert.match(r.stdout, /Stale: policy-matrix/);
      fs.writeFileSync(target, before); assert.equal(check().status, 0);
    }
    fs.rmSync(saved('batching')); const r = check(); assert.equal(r.status, 1); assert.match(r.stdout, /Stale: batching\./);
  } finally { fs.rmSync(copy, {recursive: true, force: true}); }
});
