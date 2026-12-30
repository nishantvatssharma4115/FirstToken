import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {loadModel} from '../ml/runtime.mjs';
import {replayWith, modelEstimator, fixed} from '../ml/replay.mjs';

const engine = createRequire(import.meta.url)('../engine.js');
const read = p => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const ids = readdirSync(new URL('../ml/artifacts/', import.meta.url)).filter(id => id.endsWith('-v2'));
const rows = engine.parse(read('data/code.csv')).slice(5291, 7055);

test('exported models reproduce the scikit-learn predictions', () => {
  assert.ok(ids.includes('gbdt-v2'));
  for (const id of ids) {
    const json = JSON.parse(read(`ml/artifacts/${id}/model.json`)), {parity} = JSON.parse(read(`ml/results/parts/${json.kind}.json`));
    const model = loadModel({...json, interval: null});
    parity.features.forEach((f, i) => {
      const p = model.predict(f), got = [p.p50, p.low, p.high].map(Math.log1p);
      parity.python_log[i].forEach((want, k) => assert.ok(Math.abs(got[k] - want) < 1e-9, `${id} row ${i}: ${got[k]} against ${want}`));
    });
  }
});

test('manifests match their model file and the runtime reproduces the reported validation error and coverage', () => {
  for (const id of ids) {
    const text = read(`ml/artifacts/${id}/model.json`), manifest = JSON.parse(read(`ml/artifacts/${id}/manifest.json`));
    assert.equal(createHash('sha256').update(text).digest('hex'), manifest.sha256['model.json']);
    const {val} = JSON.parse(read(`ml/results/parts/${manifest.kind}.json`)), n = val.length;
    const mae = val.reduce((s, [p], i) => s + Math.abs(rows[i][2] - p), 0) / n;
    const inside = val.filter(([p, low, high], i) => { assert.ok(low <= p && p <= high); return rows[i][2] >= low && rows[i][2] <= high; }).length / n;
    assert.ok(Math.abs(mae - manifest.metrics.val.mae) < 1e-9);
    assert.ok(Math.abs(inside - manifest.metrics.val.coverage80) < 1e-12);
  }
});

test('the replay harness equals engine.replay for every policy, with v1 models', () => {
  const old = JSON.parse(read('models.json')).models;
  for (const [id, key] of [['constant-v1', 'constant'], ['tree-v1', 'tree']])
    for (const policy of ['fifo', 'short', 'simple', 'guarded', 'free'])
      for (const speed of [1, 2]) {
        const cfg = {...engine.defaults, workers: 2, speed};
        assert.deepEqual(replayWith(rows, cfg, policy, modelEstimator(JSON.parse(read(`ml/artifacts/${id}/model.json`)))), engine.replay(rows, cfg, policy, old[key]));
      }
});

test('with a constant estimate the capped rule is the prompt-length rule', () => {
  const cfg = {...engine.defaults, workers: 2, speed: 2}, starts = r => r.map(j => j.start);
  assert.deepEqual(starts(replayWith(rows, cfg, 'guarded', fixed(rows.map(() => 13)))), starts(replayWith(rows, cfg, 'simple', fixed(rows.map(() => 1)))));
});
