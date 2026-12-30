// Small statistics kit shared by the simulator, the research runner and the browser lab.
import {rng} from './random.mjs';

// Nearest-rank percentile, identical to engine.js `pct`: no interpolation, null when empty.
export function pct(values, q = 0.95) {
  if (!values.length) return null;
  return Float64Array.from(values).sort()[Math.ceil(q * values.length) - 1];
}

export function mean(values) {
  if (!values.length) return null;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

export function spread(values) { // {p50, p95, p99, mean} with a single sort
  if (!values.length) return {p50: null, p95: null, p99: null, mean: null};
  const a = Float64Array.from(values).sort(), at = q => a[Math.ceil(q * a.length) - 1];
  return {p50: at(0.5), p95: at(0.95), p99: at(0.99), mean: mean(values)};
}

// Jain's fairness index: 1 when everybody gets the same, 1/n when one gets everything.
export function jain(values) {
  if (!values.length) return null;
  let sum = 0, squares = 0;
  for (const v of values) { sum += v; squares += v * v; }
  return squares === 0 ? 1 : (sum * sum) / (values.length * squares);
}

export function spearman(a, b) { // rank correlation with average ranks for ties; null when one side is constant
  if (a.length !== b.length || a.length < 2) return null;
  const rank = v => {
    const order = v.map((x, i) => [x, i]).sort((p, q) => p[0] - q[0]), out = Array(v.length);
    for (let i = 0; i < order.length;) {
      let j = i;
      while (j + 1 < order.length && order[j + 1][0] === order[i][0]) j++;
      for (let k = i; k <= j; k++) out[order[k][1]] = (i + j) / 2;
      i = j + 1;
    }
    return out;
  };
  const x = rank(a), y = rank(b), mx = mean(x), my = mean(y);
  let xy = 0, xx = 0, yy = 0;
  for (let i = 0; i < x.length; i++) { xy += (x[i] - mx) * (y[i] - my); xx += (x[i] - mx) ** 2; yy += (y[i] - my) ** 2; }
  return xx && yy ? xy / Math.sqrt(xx * yy) : null;
}

function resample(n, iterations, seed, statistic) {
  const random = rng(seed, 'bootstrap'), draws = new Float64Array(iterations), index = new Int32Array(n);
  for (let k = 0; k < iterations; k++) {
    for (let i = 0; i < n; i++) index[i] = Math.floor(random() * n);
    draws[k] = statistic(index);
  }
  return draws.sort();
}

function interval(draws, level) {
  const tail = (1 - level) / 2, last = draws.length - 1;
  return {low: draws[Math.max(0, Math.floor(tail * draws.length))], high: draws[Math.min(last, Math.ceil((1 - tail) * draws.length) - 1)]};
}

const pick = (values, index) => { const out = Array(index.length); for (let i = 0; i < index.length; i++) out[i] = values[index[i]]; return out; };

// Paired percentile bootstrap of statistic(b) - statistic(a). `a` is the baseline and `b` the candidate, so a positive
// estimate means b is larger. a[i] and b[i] must come from the same workload (seed or trace window): pairs are resampled
// together, which removes the between-workload variation that both share. Default statistic: mean. 95% interval.
export function pairedBootstrap(a, b, {seed = 1, iterations = 2000, statistic = mean, level = 0.95} = {}) {
  if (a.length !== b.length || !a.length) throw Error('pairedBootstrap needs two non-empty arrays of equal length');
  const estimate = statistic(b) - statistic(a);
  let draws;
  if (statistic === mean) { // fast path: the mean difference is the mean of the differences
    const d = b.map((v, i) => v - a[i]);
    draws = resample(d.length, iterations, seed, index => { let s = 0; for (const i of index) s += d[i]; return s / d.length; });
  } else draws = resample(a.length, iterations, seed, index => statistic(pick(b, index)) - statistic(pick(a, index)));
  return {estimate, ...interval(draws, level), n: a.length};
}

// Percentile bootstrap of one statistic over independent replications.
export function bootstrap(values, {seed = 1, iterations = 2000, statistic = mean, level = 0.95} = {}) {
  if (!values.length) throw Error('bootstrap needs at least one value');
  const draws = resample(values.length, iterations, seed, index => statistic(pick(values, index)));
  return {estimate: statistic(values), ...interval(draws, level), n: values.length};
}
