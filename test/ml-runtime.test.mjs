import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {loadModel, FEATURE_COUNT} from '../ml/runtime.mjs';

const engine = createRequire(import.meta.url)('../engine.js');
const read = p => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const rows = engine.parse(read('data/code.csv'));
const artifact = id => JSON.parse(read(`ml/artifacts/${id}/model.json`));

test('converted v1 models give exactly the predictions of engine.predict on every row', () => {
  const old = JSON.parse(read('models.json')).models;
  for (const [id, key] of [['constant-v1', 'constant'], ['tree-v1', 'tree'], ['mlp-v1', 'mlp']]) {
    const model = loadModel(artifact(id)), seen = engine.history();
    for (const [t, x] of rows) {
      const f = seen(t, x), p = model.predict(f);
      assert.equal(p.p50, engine.predict(f, old[key]), id);
      assert.ok(p.low <= p.p50 && p.p50 <= p.high);
    }
  }
});

test('v1 manifests describe the file they ship with', () => {
  for (const id of ['constant-v1', 'tree-v1', 'mlp-v1']) {
    const manifest = JSON.parse(read(`ml/artifacts/${id}/manifest.json`));
    const sha = createHash('sha256').update(read(`ml/artifacts/${id}/model.json`)).digest('hex');
    assert.equal(manifest.sha256['model.json'], sha);
    assert.equal(manifest.id, id);
    assert.equal(manifest.dataset.rows, rows.length);
    assert.equal(manifest.dataset.split.test[1], rows.length);
  }
});

test('malformed models and features are refused', () => {
  const good = artifact('tree-v1'), bad = edit => { const m = structuredClone(good); edit(m); return () => loadModel(m); };
  assert.throws(() => loadModel(null), /Invalid model/);
  assert.throws(bad(m => { m.kind = 'magic'; }), /unknown kind/);
  assert.throws(bad(m => { m.featureVersion = 'f9'; }), /featureVersion/);
  assert.throws(bad(m => { m.params.left[0] = 0; }), /tree children/);     // would loop forever
  assert.throws(bad(m => { m.params.left[0] = 9999; }), /tree children/);
  assert.throws(bad(m => { m.params.feature[0] = 77; }), /feature index/);
  assert.throws(bad(m => { m.params.value[3] = null; }), /tree\.value/);
  const model = loadModel(good);
  assert.throws(() => model.predict([1, 2, 3]), /Expected 5 finite/);
  assert.throws(() => model.predict([1, 2, 3, 4, NaN]), /Expected 5 finite/);
  assert.equal(FEATURE_COUNT.f1, 5);
});

test('the linear and online kinds: arithmetic, and learning only through observe', () => {
  const zeros = Array(24).fill(0), line = v => ({coef: [1, ...Array(23).fill(0)], intercept: Math.log1p(v)});
  const params = {mean: zeros, scale: Array(24).fill(1), low: line(7), p50: line(13), high: line(55)};
  const json = {id: 'x', kind: 'linear', featureVersion: 'f2', space: 'log1p', params, interval: null};
  const linear = loadModel(json), near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} against ${b}`);
  near(linear.predict(zeros).p50, 13); near(linear.predict([Math.log(2), ...zeros.slice(1)]).p50, 27);
  const online = loadModel({...json, kind: 'online', params: {...params, rate: .05}});
  for (let i = 0; i < 400; i++) { linear.observe(zeros, 200); online.predict(zeros); }
  near(linear.predict(zeros).p50, 13); near(online.predict(zeros).p50, 13);      // neither moved: nothing was observed by the learner
  for (let i = 0; i < 400; i++) online.observe(zeros, 200);
  const p = online.predict(zeros);
  assert.ok(p.p50 > 170 && p.p50 < 230 && p.low <= p.p50 && p.p50 <= p.high);
  assert.equal(params.p50.intercept, Math.log1p(13));                            // the artifact itself is not modified
});
