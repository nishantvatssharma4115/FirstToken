// Executes exported output-length estimators. Plain ES module with no imports: the same file runs in the gateway, the
// research harness and the browser.
//
//   const model = loadModel(json);
//   model.predict(features) -> {p50, low, high}     tokens; low..high is a nominal 80% interval
//   model.observe(features, outputTokens)           feedback after a request finished. Only kind "online" learns from it
//
// `features` is the array made by ml/features.mjs for model.featureVersion ("f1" is what engine.history() returns).

export const KINDS = ['constant', 'tree', 'linear', 'gbdt', 'mlp', 'online'];
export const FEATURE_COUNT = {f1: 5, f2: 24, p1: 25, h1: 66}; // f: from recent traffic (features.mjs). p, h: from the prompt (prompt-features.mjs)
const MIN = 1, MAX = 4096;          // same output clamp as engine.predict
const QUANTILES = ['low', 'p50', 'high'];

const fail = message => { throw new Error('Invalid model: ' + message); };
const finite = v => typeof v === 'number' && Number.isFinite(v);
const vector = (v, n, name) => {
  if (!Array.isArray(v) || (n !== undefined && v.length !== n) || !v.every(finite)) fail(name);
  return v;
};
const clamp = v => Math.max(MIN, Math.min(MAX, v));

// ---- trees. `left[i] === -1` marks a leaf. Children always come after their parent, so a walk must terminate.
function checkTree(t, n) {
  const size = t?.feature?.length;
  if (!size) fail('empty tree');
  for (const k of ['feature', 'threshold', 'left', 'right', 'value']) vector(t[k], size, 'tree.' + k);
  for (let i = 0; i < size; i++) {
    if (t.left[i] === -1) continue;
    const ok = c => Number.isInteger(c) && c > i && c < size;
    if (!ok(t.left[i]) || !ok(t.right[i])) fail('tree children');
    if (!Number.isInteger(t.feature[i]) || t.feature[i] < 0 || t.feature[i] >= n) fail('tree feature index');
  }
  return t;
}
function walk(t, f, float32) {
  let i = 0;
  while (t.left[i] !== -1) {
    const v = f[t.feature[i]];
    i = (float32 ? Math.fround(v) : v) <= t.threshold[i] ? t.left[i] : t.right[i];
  }
  return t.value[i];
}

// ---- each builder returns a function features -> {low, p50, high} or a bare p50, in the model's output space
const builders = {
  constant(p) {
    if (!finite(p.p50)) fail('constant value');
    return () => (finite(p.low) && finite(p.high) ? {low: p.low, p50: p.p50, high: p.high} : p.p50);
  },
  tree(p, n) {                                   // scikit-learn DecisionTree compares in float32
    checkTree(p, n);
    return f => walk(p, f, true);
  },
  linear(p, n) {
    vector(p.mean, n, 'mean'); vector(p.scale, n, 'scale');
    for (const q of QUANTILES) { vector(p[q]?.coef, n, q + '.coef'); if (!finite(p[q].intercept)) fail(q + '.intercept'); }
    return f => {
      const out = {};
      for (const q of QUANTILES) {
        let s = p[q].intercept;
        for (let i = 0; i < n; i++) s += p[q].coef[i] * ((f[i] - p.mean[i]) / p.scale[i]);
        out[q] = s;
      }
      return out;
    };
  },
  gbdt(p, n) {                                   // HistGradientBoosting compares in float64
    for (const q of QUANTILES) {
      if (!finite(p[q]?.baseline) || !Array.isArray(p[q].trees)) fail(q);
      p[q].trees.forEach(t => checkTree(t, n));
    }
    return f => {
      const out = {};
      for (const q of QUANTILES) {
        let s = p[q].baseline;
        for (const t of p[q].trees) s += walk(t, f, false);
        out[q] = s;
      }
      return out;
    };
  },
  mlp(p, n) {                                    // same operation order as engine.predict, so results are identical
    vector(p.mean, n, 'mean'); vector(p.scale, n, 'scale');
    if (!Array.isArray(p.layers) || !p.layers.length) fail('layers');
    let width = n;
    for (const l of p.layers) {
      if (!Array.isArray(l.w) || l.w.length !== width) fail('layer weights');
      vector(l.b, undefined, 'layer bias');
      l.w.forEach(row => vector(row, l.b.length, 'layer weights'));
      width = l.b.length;
    }
    return f => {
      let a = f.map((v, i) => (v - p.mean[i]) / p.scale[i]);
      for (const [k, l] of p.layers.entries()) {
        const prev = a;
        a = l.b.map((b, j) => {
          let sum = b;
          for (let i = 0; i < prev.length; i++) sum += prev[i] * l.w[i][j];
          return k === p.layers.length - 1 ? sum : Math.max(0, sum);
        });
      }
      return a[0];
    };
  },
};

// Online estimator: starts from the exported linear quantile model, then every finished request moves each quantile line
// by one step down the gradient of its pinball loss. Long-run coverage follows from the intercept steps alone.
function online(p, n) {
  builders.linear(p, n);                         // validates
  if (!finite(p.rate) || p.rate < 0 || p.rate > 1) fail('rate');
  const levels = p.levels ?? {low: .1, p50: .5, high: .9}, state = {};
  for (const q of QUANTILES) {
    if (!(levels[q] > 0 && levels[q] < 1)) fail('levels');
    state[q] = {coef: p[q].coef.slice(), intercept: p[q].intercept};
  }
  const scaled = f => f.map((v, i) => Math.max(-4, Math.min(4, (v - p.mean[i]) / p.scale[i])));
  const line = (q, z) => z.reduce((s, v, i) => s + v * state[q].coef[i], state[q].intercept);
  return {
    raw(f) { const z = scaled(f); return {low: line('low', z), p50: line('p50', z), high: line('high', z)}; },
    observe(f, output) {
      if (!Array.isArray(f) || f.length !== n || !f.every(finite) || !finite(output) || output < 0) return;
      const z = scaled(f), y = Math.log1p(output);
      for (const q of QUANTILES) {
        const step = p.rate * (y > line(q, z) ? levels[q] : levels[q] - 1);
        state[q].intercept += step;
        for (let i = 0; i < n; i++) state[q].coef[i] += step * z[i];
      }
    },
  };
}

export function loadModel(json) {
  if (!json || typeof json !== 'object') fail('not an object');
  const {id, kind, featureVersion, params} = json, n = FEATURE_COUNT[featureVersion];
  if (!KINDS.includes(kind)) fail('unknown kind ' + kind);
  if (!n) fail('unknown featureVersion ' + featureVersion);
  if (!params || typeof params !== 'object') fail('params');
  const space = json.space ?? 'tokens';          // 'tokens' or 'log1p'
  if (space !== 'tokens' && space !== 'log1p') fail('space');
  const c = json.interval ?? null;               // calibration, applied in log1p space so it scales with the prediction
  if (c && !(finite(c.low) && finite(c.high) && ['around', 'widen'].includes(c.mode))) fail('interval');

  const learner = kind === 'online' ? online(params, n) : null;
  const raw = learner ? learner.raw : builders[kind](params, n);
  const toTokens = v => clamp(space === 'log1p' ? Math.expm1(v) : v);
  const tidy = v => Math.round(v * 1e9) / 1e9;   // going through log space turns 7 into 7.000000000000002, which excludes a true 7

  function predict(features) {
    if (!Array.isArray(features) || features.length !== n || !features.every(finite))
      throw new Error(`Expected ${n} finite ${featureVersion} features`);
    const r = raw(features), point = typeof r === 'number';
    const p50 = kind === 'constant' || kind === 'tree' ? (point ? r : r.p50) : toTokens(point ? r : r.p50);
    if (point && !c) return {p50, low: p50, high: p50};
    let low = point ? p50 : toTokens(r.low), high = point ? p50 : toTokens(r.high);
    if (c) {                                     // 'around': offsets from p50. 'widen': conformal shift of both ends
      low = tidy(clamp(Math.expm1(Math.log1p(c.mode === 'around' ? p50 : low) + c.low)));
      high = tidy(clamp(Math.expm1(Math.log1p(c.mode === 'around' ? p50 : high) + c.high)));
    }
    return {p50, low: Math.min(low, p50), high: Math.max(high, p50)};
  }
  return {id, kind, featureVersion, adaptive: kind === 'online', predict,
    observe: learner ? learner.observe : () => {}};
}
