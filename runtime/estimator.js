'use strict';
// Output-length estimates from the model registry's champion, for the scheduler.
//
// The champion is used only if the registry is consistent and the artifact is exactly the one that was registered: the
// manifest must match the hash in the registry, and model.json the hash in the manifest. Anything else falls back to the
// scheduler's constant default and says why. Serving never depends on a model being available.
const fs = require('node:fs');
const path = require('node:path');

const fallback = reason => ({info: {id: 'constant-default', source: 'fallback', reason}, create: () => null});

// root: the folder that holds mlops/registry.json and ml/artifacts/. -> {info: {id, source, reason}, create() -> estimator | null}
function loadChampion(root) {
  if (!root) return fallback('no model registry is configured');
  let text, registry;
  try { text = fs.readFileSync(path.join(root, 'mlops', 'registry.json'), 'utf8'); } catch { return fallback('mlops/registry.json cannot be read'); }
  try { registry = JSON.parse(text); } catch { return fallback('mlops/registry.json is not valid JSON'); }
  try {
    const {checkArtifact} = require('../mlops/artifacts.mjs'), {checkRegistry} = require('../mlops/registry.mjs');
    const {loadModel} = require('../ml/runtime.mjs'), {createFeatures} = require('../ml/features.mjs');
    const id = registry?.champion, wrong = checkRegistry(registry);
    if (wrong.length) return fallback('the registry is not consistent: ' + wrong[0]);
    if (!id) return fallback('the registry has no champion');
    const found = checkArtifact(id, {root, pinned: registry.models.find(m => m.id === id).manifestSha256});
    if (!found.ok) return fallback(`${id} was refused: ${found.problems[0]}`);
    return {info: {id, source: 'registry', reason: null}, create: () => createEstimator(found.model, loadModel, createFeatures)};
  } catch (e) { return fallback(`the champion could not be loaded (${e.code ?? e.name})`); }
}

// One estimator per queue: it remembers that queue's recent traffic. Only what is known on arrival goes into a prediction.
// Feature version f1 is engine.history(); an output counts only once its request has finished.
function createEstimator(json, loadModel, createFeatures) {
  let model, features, open;
  const reset = () => { model = loadModel(json); features = createFeatures(json.featureVersion); open = new Map(); };
  const close = id => { const o = open.get(id); open.delete(id); return o; };
  reset();
  return {
    reset,
    predict({id, arrival, inputTokens}) {
      const f = features.arrive(arrival, inputTokens);
      open.set(id, {f, inputTokens});
      return model.predict(f);
    },
    finish(id, now, outputTokens) {
      const o = close(id);
      if (!o) return;
      features.finish(now, o.inputTokens, outputTokens);
      model.observe(o.f, outputTokens);
    },
    drop(id) { const o = close(id); if (o) features.drop(o.inputTokens); }, // failed, cancelled or cut off: its length is unknown
  };
}
module.exports = {loadChampion};
