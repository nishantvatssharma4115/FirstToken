// Loads estimator artifacts and refuses any that cannot be trusted. Used by every command that touches a model.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {loadModel, FEATURE_COUNT} from '../ml/runtime.mjs';
import {createFeatures, FEATURES} from '../ml/features.mjs';
import {PROMPT_FEATURES} from '../ml/prompt-features.mjs';

const E = createRequire(import.meta.url)('../engine.js');
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');
// Two lines of models: lengths guessed from recent traffic, and lengths guessed from the prompt (mlops/length/).
export const ARTIFACTS = {output_tokens: 'ml/artifacts', answer_tokens: 'ml/length/artifacts'};
export const manifestPath = (id, folder = ARTIFACTS.output_tokens) => `${folder}/${id}/manifest.json`;

// Training and validation rows only. The test rows are dropped here, so nothing in mlops/ can read them by accident.
export function loadTrace(root = ROOT) {
  const bytes = fs.readFileSync(path.join(root, 'data/code.csv'));
  const all = E.parse(bytes.toString('utf8'));
  const a = Math.floor(.6 * all.length), b = Math.floor(.8 * all.length);
  return {sha256: sha256(bytes), count: all.length, split: {train: [0, a], val: [a, b], test: [b, all.length]},
    train: all.slice(0, a), val: all.slice(a, b)};
}

// Versions that both the feature code and the runtime know, with the same number of features.
export const featureVersions = (task = 'output_tokens') => { const known = task === 'answer_tokens' ? PROMPT_FEATURES : FEATURES; return Object.keys(known).filter(v => FEATURE_COUNT[v] === known[v].names.length); };

// Returns {id, ok, problems, manifest, manifestSha256, model}. It never throws for a bad artifact: the caller decides.
export function checkArtifact(id, {root = ROOT, trace, pinned = null, task = 'output_tokens', folder: line = ARTIFACTS[task]} = {}) {
  const problems = [], out = {id, ok: false, problems, manifest: null, manifestSha256: null, model: null};
  if (!ID.test(id)) { problems.push('the id is not a plain lower-case name'); return out; }
  if (line !== ARTIFACTS[task]) { problems.push('the registry points at an unexpected folder'); return out; }
  const folder = path.join(root, line, id);
  let raw;
  try { raw = fs.readFileSync(path.join(folder, 'manifest.json')); } catch { problems.push('manifest.json is missing'); return out; }
  out.manifestSha256 = sha256(raw);
  if (pinned && pinned !== out.manifestSha256) problems.push('manifest.json has changed since the model was registered');
  let m;
  try { m = JSON.parse(raw); } catch { problems.push('manifest.json is not valid JSON'); return out; }
  out.manifest = m;
  if (m.id !== id) problems.push(`the manifest is for "${m.id}", not "${id}"`);
  if (m.task !== task) problems.push(`the task is "${m.task}", expected "${task}"`);

  const files = m.sha256 && typeof m.sha256 === 'object' ? Object.entries(m.sha256) : [];
  if (!files.some(([f]) => f === 'model.json')) problems.push('the manifest has no hash for model.json');
  for (const [file, expected] of files) {
    if (path.basename(file) !== file) { problems.push(`${file} points outside the artifact folder`); continue; }
    let bytes;
    try { bytes = fs.readFileSync(path.join(folder, file)); } catch { problems.push(`${file} is missing`); continue; }
    if (sha256(bytes) !== expected) { problems.push(`${file} does not match its recorded hash`); continue; }
    if (file !== 'model.json') continue;
    try {
      const json = JSON.parse(bytes);
      for (const k of ['id', 'kind', 'featureVersion'])
        if (json[k] !== m[k]) problems.push(`model.json and manifest.json disagree about ${k}`);
      loadModel(json);
      out.model = json;
    } catch (e) { problems.push('model.json cannot be loaded: ' + e.message); }
  }

  const versions = featureVersions(task);
  if (!versions.includes(m.featureVersion))
    problems.push(`feature version "${m.featureVersion}" is not one this project can compute (${versions.join(', ')})`);
  if (trace) {
    const d = m.dataset ?? {};
    if (d.sha256 !== trace.sha256) problems.push('the model was trained on a different file than data/code.csv');
    if (d.rows !== trace.count) problems.push(`the manifest counts ${d.rows} rows, the file has ${trace.count}`);
    for (const k of ['train', 'val', 'test'])
      if (JSON.stringify(d.split?.[k]) !== JSON.stringify(trace.split[k])) problems.push(`the ${k} rows differ from this project's split`);
  }
  out.ok = !problems.length;
  return out;
}

// A fresh estimator for one replay. It sees arrivals and finished requests in time order and nothing else.
export function createEstimator(modelJson) {
  const model = loadModel(modelJson), features = createFeatures(modelJson.featureVersion), open = new Map();
  return {
    predict(id, arrival, input) {
      const f = features.arrive(arrival, input);
      open.set(id, {f, input});
      return model.predict(f);
    },
    // Called when request `id` has finished: its output length becomes known at that moment and not before.
    observe(id, finish, output) {
      const {f, input} = open.get(id);
      open.delete(id);
      features.finish(finish, input, output);
      model.observe(f, output);
    },
  };
}
