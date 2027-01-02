// Has the traffic changed since the model was trained? Population stability index (PSI) for every input feature and for
// the predictions, between a reference window and a recent one.
import {createEstimator} from './artifacts.mjs';
import {createFeatures, FEATURES} from '../ml/features.mjs';

// Upper 1% point of chi-square with k degrees of freedom (Wilson-Hilferty). Sampling alone gives a PSI of about
// chi-square(bins - 1) * (1/n + 1/m), so this is how large the index gets by chance in 1 of 100 comparisons.
const chance = (k, n, m) => k < 1 ? 0 : k * (1 - 2 / (9 * k) + 2.3263 * Math.sqrt(2 / (9 * k))) ** 3 * (1 / n + 1 / m);

// Bins are quantiles of the reference. A feature with few distinct values gets one bin per value. Two outer bins catch
// recent values outside the reference range.
export function psi(reference, recent, bins = 10) {
  const s = Float64Array.from(reference).sort(), distinct = [...new Set(s)];
  let edges = distinct.length <= bins ? distinct.slice(0, -1)
    : [...new Set(Array.from({length: bins - 1}, (_, i) => s[Math.ceil((i + 1) / bins * s.length) - 1]))].filter(v => v < s.at(-1));
  const count = values => {
    const c = Array(edges.length + 3).fill(0);           // below, bins, above
    for (const v of values) {
      if (v < s[0]) c[0]++;
      else if (v > s.at(-1)) c[c.length - 1]++;
      else { let i = 0; while (i < edges.length && v > edges[i]) i++; c[i + 1]++; }
    }
    return c;
  };
  const a = count(reference), b = count(recent), k = a.length;
  let index = 0;
  for (let i = 0; i < k; i++) {
    if (!a[i] && !b[i]) continue;                        // half a count is added so that an empty bin stays finite
    const p = (a[i] + .5) / (reference.length + .5 * k), q = (b[i] + .5) / (recent.length + .5 * k);
    index += (q - p) * Math.log(q / p);
  }
  return {index, chance: chance(edges.length, reference.length, recent.length), outside: (b[0] + b[k - 1]) / recent.length};
}

// The same index when only counts per bin were kept, as in a manifest. Used by the gateway, which stores no values.
export function psiCounts(a, b) {
  const n = a.reduce((s, v) => s + v, 0), m = b.reduce((s, v) => s + v, 0), k = a.length; let index = 0;
  for (let i = 0; i < k; i++) { if (!a[i] && !b[i]) continue; const p = (a[i] + .5) / (n + .5 * k), q = (b[i] + .5) / (m + .5 * k); index += (q - p) * Math.log(q / p); }
  return {index, chance: chance(k - 1, n, m)};
}

const median = values => { const s = Float64Array.from(values).sort(); return s[Math.ceil(s.length / 2) - 1]; };
const undoLog = name => /^log_/.test(name) ? Math.expm1 : v => v;
const TEXT = {log_size: 'Prompt size (tokens)', log_gap: 'Gap since the previous request (ms)', arrivals_1s: 'Arrivals in the last second (log)',
  arrivals_10s: 'Arrivals in the last 10 s (log)', arrivals_60s: 'Arrivals in the last minute (log)',
  size_step: 'Size change from the previous request (log)', similar_in_last_32: 'Similar sizes among the last 32',
  prediction: 'Predicted output (tokens)', output: 'Actual output (tokens)'};
const show = v => Math.abs(v) >= 100 ? String(Math.round(v)) : String(Math.round(v * 100) / 100);

// rows: [arrival ms, input tokens, output tokens][] in arrival order. Outputs are used only for finished requests.
export function signals(rows, model) {
  const names = FEATURES[model.featureVersion].names, features = createFeatures(model.featureVersion);
  const estimator = createEstimator(model), out = Object.fromEntries([...names, 'prediction', 'output'].map(n => [n, []]));
  let error = 0;
  rows.forEach(([t, x, y], i) => {
    features.arrive(t, x).forEach((v, k) => out[names[k]].push(v));
    const p = estimator.predict(i, t, x).p50;
    out.prediction.push(p); out.output.push(y);
    error += Math.abs(p - y);
    const finish = t + x / 12 + 10 * y;                  // service time alone at the default speeds: no queue is recorded
    features.finish(finish, x, y); estimator.observe(i, finish, y);
  });
  return {values: out, mae: error / rows.length};
}

export function drift({model, reference, recent, policy}) {
  const {bins, minRows, watch, act} = policy.drift;
  if (reference.length < minRows || recent.length < minRows)
    throw new Error(`Each window needs at least ${minRows} rows: the reference has ${reference.length}, the recent one ${recent.length}`);
  const a = signals(reference, model), b = signals(recent, model);
  const rows = Object.keys(a.values).map(name => {
    const r = psi(a.values[name], b.values[name], bins), back = undoLog(name);
    const level = r.index <= r.chance || r.index < watch ? 'stable' : r.index < act ? 'watch' : 'act';
    const from = back(median(a.values[name])), to = back(median(b.values[name])), label = TEXT[name] ?? name;
    return {name, label, ...r, level, medianBefore: from, medianNow: to,
      sentence: `${label}: ${{stable: 'no meaningful shift', watch: 'moderate shift', act: 'large shift'}[level]} ` +
        `(index ${r.index.toFixed(3)}, chance alone reaches ${r.chance.toFixed(3)}); median ${show(from)} before, ${show(to)} now` +
        (r.outside > .01 ? `; ${(100 * r.outside).toFixed(0)}% of recent values lie outside the reference range` : '') + '.'};
  });
  const worst = rows.some(r => r.level === 'act') ? 'act' : rows.some(r => r.level === 'watch') ? 'watch' : 'stable';
  const moved = rows.filter(r => r.level !== 'stable');
  return {level: worst, model: model.id, windows: {reference: reference.length, recent: recent.length}, signals: rows,
    mae: {reference: a.mae, recent: b.mae},
    summary: {
      stable: 'The recent traffic looks like the traffic the model was trained on. No action needed.',
      watch: `${moved.length} of ${rows.length} signals moved a little. Keep watching, and evaluate the model on the newer rows.`,
      act: `${moved.length} of ${rows.length} signals moved, at least one of them a lot. Do not trust this model on the new traffic until it is evaluated again.`,
    }[worst] + ` Its mean error was ${a.mae.toFixed(1)} tokens on the reference rows and is ${b.mae.toFixed(1)} on the recent rows.`};
}

// For demonstrations and tests: the same rows with larger prompts, longer outputs or faster arrivals.
export function shift(rows, {input = 1, output = 1, rate = 1} = {}) {
  const t0 = rows[0][0];
  return rows.map(([t, x, y]) => [t0 + (t - t0) / rate, Math.max(1, Math.round(x * input)), Math.max(1, Math.round(y * output))]);
}
