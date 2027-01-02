'use strict';
// Optional: answer lengths predicted from the prompt, by a model of the registry line mlops/length/ (docs/PREDICTION.md).
//
// Off unless somebody names a model (FIRSTTOKEN_LENGTH_MODEL). It gives the scheduler advice and can never stop a request: whatever goes wrong,
// the request gets the same fixed length as every other one without a prediction, and then a rule orders by prompt length alone.
// Nothing of a prompt is kept: only features (numbers), and of those only counts per bin.
const fs = require('node:fs');
const path = require('node:path');

const REASONS = ['no_prompt', 'other_model', 'unusual_prompt', 'bad_value', 'error', 'too_slow', 'resting', 'drift'];
const LIMITS = {budgetMs: 5, slowInARow: 3, restMs: 30000, maxTokens: 4096, minTokens: 1, window: 200, judgeFrom: 50, minCoverage: 0.5};
const DIR = path.join('mlops', 'length'), ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const off = (id, reason) => ({info: {id, source: 'fallback', reason, task: 'answer_tokens'}, create: () => null});

// root: the project folder. id: a registered model, or "champion". servedModel: a function that says which model the worker runs now, or null if it does not say.
function loadLengthModel(root, id, {servedModel = () => null, limits = {}, now = () => performance.now()} = {}) {
  let registry;
  try { registry = JSON.parse(fs.readFileSync(path.join(root, DIR, 'registry.json'), 'utf8')); } catch { return off(id, 'mlops/length/registry.json cannot be read'); }
  try {
    const {checkArtifact} = require('../mlops/artifacts.mjs'), {checkRegistry} = require('../mlops/registry.mjs');
    const {loadModel} = require('../ml/runtime.mjs'), {promptFeatures, PROMPT_FEATURES} = require('../ml/prompt-features.mjs'), {psiCounts} = require('../mlops/drift.mjs');
    const wrong = checkRegistry(registry); if (wrong.length) return off(id, 'the registry is not consistent: ' + wrong[0]);
    const name = id === 'champion' ? registry.champion : id, entry = registry.models.find(m => m.id === name);
    if (!entry || !ID.test(name)) return off(id, 'this model is not registered');
    const found = checkArtifact(name, {root, pinned: entry.manifestSha256, folder: registry.artifacts, task: 'answer_tokens'});
    if (!found.ok) return off(name, `${name} was refused: ${found.problems[0]}`);
    const m = found.manifest; // a length belongs to the language model that writes the answer
    const runs = servedModel(); if (runs && m.madeFor.model !== runs) return off(name, `${name} was made for ${m.madeFor.model}, and ${runs} is running`);
    const problem = checkServing(m, PROMPT_FEATURES[m.featureVersion].names.length); if (problem) return off(name, `${name} was refused: ${problem}`);
    return {info: {id: name, source: 'registry', reason: null, task: 'answer_tokens', status: entry.status, featureVersion: m.featureVersion, madeFor: m.madeFor.model},
      create: () => createLengthEstimator({json: found.model, manifest: m, loadModel, promptFeatures, psiCounts, now, running: servedModel, limits: {...LIMITS, ...limits}})};
  } catch (e) { return off(id, `the model could not be loaded (${e.code ?? e.name})`); }
}
const positive = v => typeof v === 'number' && Number.isFinite(v) && v > 0;
function checkServing(m, n) {
  const s = m.serving, b = m.reference?.bins;
  if (!positive(s?.fallbackTokens) || !positive(s?.maxDistance) || !Array.isArray(s?.inputTokens) || !s.inputTokens.every(positive)) return 'its limits for serving are missing';
  if (!Array.isArray(b) || b.length !== n || !b.every(x => Array.isArray(x.edges) && x.counts?.length === x.edges.length + 1)) return 'its reference for drift is missing';
  return null;
}

// The interface of runtime/estimator.js. predict() also gets prompt and maxTokens, and always returns a length.
function createLengthEstimator({json, manifest, loadModel, promptFeatures, psiCounts, now, limits, running = () => null}) {
  const model = loadModel(json), {serving, reference} = manifest, bins = reference.bins, n = bins.length;
  // Mean and spread of each feature in training, from the bins, would be rough. The linear model carries the exact ones.
  const mean = json.params.mean ?? null, scale = json.params.scale ?? null, unused = i => json.params.p50?.coef?.[i] === 0; // the limit is in the list and this model does not look at it
  const open = new Map(), count = Object.fromEntries(['model', ...REASONS].map(k => [k, 0]));
  let slow = 0, restUntil = -Infinity, worstMs = 0, times = [], recent, finished, drifted = false;
  const clearWindow = () => { recent = []; finished = []; drifted = false; };
  clearWindow();
  const plain = reason => { count[reason]++; return {p50: serving.fallbackTokens, low: limits.minTokens, high: limits.maxTokens, source: 'fallback', reason}; };
  const binOf = (e, v) => { let i = 0; const r = Math.round(v * 1e6) / 1e6; while (i < e.length && r > e[i]) i++; return i; };
  const keep = (list, v) => { list.push(v); if (list.length > limits.window) list.shift(); };
  // Far from everything in training: a size beyond its range, or an unlikely mixture of signs.
  function unusual(f, inputTokens) {
    const [lo, hi] = serving.inputTokens; if (inputTokens > 2 * hi || inputTokens < lo / 2) return true;
    if (!mean) return false;
    let d = 0; for (let i = 0; i < n; i++) if (!unused(i)) d += Math.min(2500, ((f[i] - mean[i]) / scale[i]) ** 2);
    return d / n > serving.maxDistance;
  }
  function think({prompt, inputTokens, maxTokens, model: asked}) {
    if (typeof prompt !== 'string' || !prompt) return ['no_prompt'];
    // Asked for every request: worker processes connect after the start, and a model server can be replaced while the gateway runs.
    const runs = asked ?? running(), learned = manifest.madeFor?.model; if (learned && runs && runs !== learned) return ['other_model'];
    if (drifted) return ['drift'];
    const t0 = now(); if (t0 < restUntil) return ['resting'];
    let f, p; try { f = promptFeatures(json.featureVersion, {prompt, inputTokens, maxTokens}); p = model.predict(f); } catch { return ['error']; }
    const ms = now() - t0; worstMs = Math.max(worstMs, ms); keep(times, ms);
    if (ms > limits.budgetMs) { if (++slow >= limits.slowInARow) { restUntil = now() + limits.restMs; slow = 0; } return ['too_slow']; }
    slow = 0;
    keep(recent, f.map((v, i) => binOf(bins[i].edges, v))); // also for unusual ones: they are what drift looks like
    if (!['low', 'p50', 'high'].every(k => positive(p[k]) && p[k] <= limits.maxTokens) || p.low > p.p50 || p.p50 > p.high) return ['bad_value'];
    return unusual(f, inputTokens) ? ['unusual_prompt'] : [null, p];
  }
  // What was promised against what came. An answer that was cut off says only "at least this long".
  function learn(id, tokens, cut) {
    const p = open.get(id); open.delete(id);
    // Judged only if the limit left room for an answer above the interval. With a tighter limit the long answers are cut and say nothing,
    // only the short misses would be counted, and a good model would look bad.
    if (!p?.fair || !(tokens >= 0) || (cut && tokens <= p.high)) return;
    keep(finished, {inside: !cut && tokens >= Math.floor(p.low) && tokens <= Math.ceil(p.high), log: cut ? null : Math.log1p(tokens) - Math.log1p(p.p50)});
    if (finished.length >= limits.judgeFrom && finished.filter(x => x.inside).length / finished.length < limits.minCoverage) drifted = true;
  }
  return {
    readsPrompt: true,
    predict({id, prompt, inputTokens, maxTokens = null, model: asked = null}) {
      const [reason, p] = think({prompt, inputTokens, maxTokens, model: asked});
      if (reason) return plain(reason);
      count.model++; open.set(id, {...p, fair: maxTokens === null || maxTokens > p.high}); return {...p, source: 'model'};
    },
    finish: (id, at, tokens) => learn(id, tokens, false),
    cut: (id, at, tokens) => learn(id, tokens, true),
    drop: id => { open.delete(id); },
    reset() { open.clear(); slow = 0; restUntil = -Infinity; }, // counts and the watch on drift go on: they are about the model, not about one run
    // By hand, after somebody has looked. A paused model does not come back by itself.
    resume: clearWindow,
    status() {
      const logs = finished.map(x => x.log).filter(v => v !== null).sort((a, b) => a - b), sorted = times.slice().sort((a, b) => a - b);
      const shift = recent.length < limits.judgeFrom ? null : bins.map((b, i) => { const c = b.counts.map(() => 0); for (const r of recent) c[r[i]]++; const x = psiCounts(b.counts, c); return {feature: i, ...x, level: x.index <= x.chance || x.index < 0.1 ? 'stable' : x.index < 0.25 ? 'watch' : 'act'}; });
      return {predictions: count.model, fallbacks: Object.fromEntries(REASONS.map(r => [r, count[r]])), pausedBecause: drifted ? 'drift' : now() < restUntil ? 'too_slow' : null,
        latencyMs: sorted.length ? {median: sorted[sorted.length >> 1], p99: sorted[Math.min(sorted.length - 1, Math.floor(0.99 * sorted.length))], worst: worstMs} : null,
        watched: {finished: finished.length, insideInterval: finished.length ? finished.filter(x => x.inside).length / finished.length : null, medianErrorFactor: logs.length ? Math.exp(logs[logs.length >> 1]) : null},
        drift: shift && {requests: recent.length, level: shift.some(s => s.level === 'act') ? 'act' : shift.some(s => s.level === 'watch') ? 'watch' : 'stable', moved: shift.filter(s => s.level !== 'stable').length}};
    },
  };
}
module.exports = {loadLengthModel, createLengthEstimator, REASONS, LIMITS};
