// Seeded synthetic workloads and trace import. Every random quantity has its own stream, so two calls that differ only in
// prediction quality have identical arrivals and sizes: comparisons between them are paired.
import {rng, exponential, uniform, lognormal, shuffle} from './random.mjs';
import {mean, pct} from './stats.mjs';
import {normalizeServer, aloneMs} from './index.mjs';

const clip = (v, low, high) => Math.max(low, Math.min(high, Math.round(v)));

// Size profiles. `code` has the medians and spread of the TRAINING rows of the Azure code trace (short answers).
// `chat` is an ASSUMED shape with answers about ten times longer. `mix` and `inverse` are constructed stress cases.
export const PROFILES = Object.freeze({
  code: r => ({input: clip(lognormal(r, 1450, 1.1), 16, 7500), output: clip(lognormal(r, 13, 1.1), 1, 2000)}),
  chat: r => ({input: clip(lognormal(r, 900, 1), 16, 7500), output: clip(lognormal(r, 130, 0.9), 1, 2000)}),
  // 15% are long in both directions, so the prompt length reveals the whole size.
  mix: r => (r() < 0.15 ? {input: clip(uniform(r, 4500, 7400), 16, 7500), output: clip(lognormal(r, 250, 0.5), 1, 2000)}
    : {input: clip(lognormal(r, 300, 0.5), 16, 7500), output: clip(lognormal(r, 20, 0.6), 1, 2000)}),
  // Half summarise (long prompt, short answer), half write (short prompt, long answer): the prompt length misleads.
  inverse: r => (r() < 0.5 ? {input: clip(uniform(r, 3000, 7400), 16, 7500), output: clip(lognormal(r, 15, 0.5), 1, 2000)}
    : {input: clip(lognormal(r, 200, 0.5), 16, 7500), output: clip(lognormal(r, 250, 0.5), 1, 2000)}),
});

export const WORKLOADS = Object.freeze({
  poisson: {label: 'Steady traffic', about: 'Independent arrivals at a constant average rate.', load: 0.8, profile: 'code'},
  bursty: {label: 'Bursts', about: 'Calm periods broken by bursts at 3.5 times the average rate.', load: 0.7, profile: 'code'},
  overload: {label: 'Sustained overload', about: 'More work arrives than the workers can do, for the whole run.', load: 1.25, profile: 'code'},
  mix: {label: 'Long and short mix', about: '15% of requests are long in both prompt and answer.', load: 0.8, profile: 'mix'},
  inverse: {label: 'Misleading prompt length', about: 'Long prompts get short answers and short prompts get long ones.', load: 0.8, profile: 'inverse'},
  tenants: {label: 'One flooding tenant', about: 'Three steady tenants share the workers with one that sends 55% of all requests in a third of the time.', load: 0.7, profile: 'code'},
  deadlines: {label: 'Mixed deadlines', about: '60% interactive requests due within seconds, 40% background requests due within half a minute.', load: 0.9, profile: 'code'},
  cancel: {label: 'Cancellation storm', about: 'Some people give up while waiting. Halfway through, 60% of recent requests are cancelled at once.', load: 1, profile: 'code'},
});
export const listWorkloads = () => Object.entries(WORKLOADS).map(([id, w]) => ({id, ...w}));

// Requests per second the server can complete. Exact for `slot`. For `batch` it is an estimate that assumes a full batch;
// research/run.mjs measures the real saturation throughput instead of trusting it.
export function capacityRps(server, sizes) {
  const s = normalizeServer(server);
  if (s.model === 'slot') return 1000 * s.workers / mean(sizes.map(r => aloneMs(r.input, r.output, s)));
  const batch = Math.max(1, Math.min(s.maxBatch, s.kvTokens / mean(sizes.map(r => r.input + r.output / 2))));
  return 1000 * s.workers / mean(sizes.map(r => 1000 * r.input / s.prefillRate + r.output * (s.stepBaseMs / batch + s.stepPerSeqMs)));
}

function steady(random, count, perMs, from = 0) { const out = []; for (let t = from, i = 0; i < count; i++) out.push(t += exponential(random, 1 / perMs)); return out; }

// Two-state Markov-modulated Poisson process with the requested long-run average rate.
function bursts(random, count, perMs, {burst = 3.5, share = 0.2, burstMs = 4000}) {
  if (!(burst >= 1 && share > 0 && share * burst < 1)) throw new RangeError('burst x share must stay below 1');
  const high = perMs * burst, low = perMs * (1 - share * burst) / (1 - share), calmMs = burstMs * (1 - share) / share, out = [];
  let t = 0, hot = random() < share, until = exponential(random, hot ? burstMs : calmMs);
  while (out.length < count) {
    const next = t + exponential(random, 1 / (hot ? high : low));
    if (next > until) { t = until; hot = !hot; until = t + exponential(random, hot ? burstMs : calmMs); continue; } // memoryless, so restarting the gap is exact
    out.push(t = next);
  }
  return out;
}

/**
 * prediction: {kind: 'noisy', sigma} multiplies the true length by lognormal noise. Its size differs per request (0.4 to
 * 1.6 sigma) and the 80% interval is honest about it. 'perfect' is sigma 0, 'constant' gives everyone the median,
 * 'shuffled' hands every request the length of another one (right distribution, no information), 'none' omits it.
 */
export function predictions(sizes, {kind = 'noisy', sigma = 0.5} = {}, seed = 1) {
  const random = rng(seed, 'prediction'), outputs = sizes.map(s => s.output);
  if (kind === 'none') return sizes.map(() => ({}));
  if (kind === 'constant' || kind === 'shuffled') {
    const low = pct(outputs, 0.1), high = pct(outputs, 0.9), middle = pct(outputs, 0.5), other = kind === 'shuffled' ? shuffle(outputs, random) : null;
    return sizes.map((_, i) => ({predicted: other ? other[i] : middle, low, high}));
  }
  if (kind !== 'noisy' && kind !== 'perfect') throw new RangeError(`Unknown prediction kind: ${kind}`);
  const s = kind === 'perfect' ? 0 : sigma;
  return outputs.map(y => {
    const own = s * uniform(random, 0.4, 1.6), predicted = Math.max(1, lognormal(random, y, own));
    return {predicted, low: Math.max(1, predicted * Math.exp(-1.2816 * own)), high: predicted * Math.exp(1.2816 * own)};
  });
}

/**
 * rate: requests per second. Or load: offered work as a fraction of the capacity of `server` (default: the workload's own).
 * Other options: count, seed, profile, prediction, tight/loose (deadline ranges), burst/share/burstMs, patienceMs, stormShare.
 */
export function generate({kind = 'poisson', seed = 1, count = 500, rate, load, server, profile, prediction, ...options} = {}) {
  if (!Object.hasOwn(WORKLOADS, kind)) throw new RangeError(`Unknown workload: ${kind}. Known: ${Object.keys(WORKLOADS).join(', ')}`);
  if (!Number.isInteger(count) || count < 1 || count > 1e6) throw new RangeError('count must be a whole number from 1 to 1000000');
  const shape = profile ?? WORKLOADS[kind].profile;
  if (!Object.hasOwn(PROFILES, shape)) throw new RangeError(`Unknown size profile: ${shape}. Known: ${Object.keys(PROFILES).join(', ')}`);
  const sizeStream = rng(seed, 'sizes'), arrivals = rng(seed, 'arrivals'), extra = rng(seed, 'extra');
  const sizes = Array.from({length: count}, () => PROFILES[shape](sizeStream));
  const perMs = (rate ?? (load ?? WORKLOADS[kind].load) * capacityRps(server, sizes)) / 1000;
  if (!(perMs > 0) || !Number.isFinite(perMs)) throw new RangeError('rate or load must be above 0');
  const guess = predictions(sizes, prediction, seed);

  let times, tenant = null;
  if (kind === 'bursty') times = bursts(arrivals, count, perMs, options);
  else if (kind === 'tenants') {
    const flood = Math.round(count * 0.55), span = count / perMs, names = ['north', 'south', 'west'];
    const merged = [...steady(arrivals, count - flood, (count - flood) / span).map(t => [t, names[Math.floor(extra() * 3)]]),
      ...steady(arrivals, flood, flood / (0.35 * span), 0.25 * span).map(t => [t, 'flood'])].sort((a, b) => a[0] - b[0]);
    times = merged.map(m => m[0]); tenant = merged.map(m => m[1]);
  } else times = steady(arrivals, count, perMs);

  const requests = sizes.map((s, id) => ({id, arrival: times[id], ...s, ...guess[id]}));
  if (tenant) requests.forEach((r, i) => { r.tenant = tenant[i]; r.weight = 1; });
  if (kind === 'deadlines') {
    const {tight = [600, 2500], loose = [8000, 30000]} = options;
    for (const r of requests) {
      const interactive = extra() < 0.6;
      r.priority = interactive ? 0 : 2; r.deadline = r.arrival + uniform(extra, ...(interactive ? tight : loose));
    }
  }
  if (kind === 'cancel') {
    const {patienceMs = 6000, impatient = 0.35, stormShare = 0.6, stormWindowMs = 15000} = options, storm = times[Math.floor(count / 2)];
    for (const r of requests) {
      const leaves = extra() < impatient ? r.arrival + exponential(extra, patienceMs) : Infinity, swept = extra() < stormShare, delay = uniform(extra, 0, 250);
      const at = swept && r.arrival <= storm && r.arrival > storm - stormWindowMs ? Math.min(leaves, storm + delay) : leaves;
      if (at < Infinity) r.cancelAt = at;
    }
  }
  return requests;
}

/**
 * rows: [[arrivalMs, input, output], ...] as returned by engine.parse. speed 2 replays twice as fast.
 * predict: a number for everyone, or (row, index, requests so far) => number | {p50, low, high}.
 */
export function fromTrace(rows, {speed = 1, predict, tenant} = {}) {
  if (!Array.isArray(rows) || !rows.length) throw new RangeError('fromTrace needs at least one row');
  if (!(speed > 0)) throw new RangeError('speed must be above 0');
  const out = [];
  rows.forEach((row, id) => {
    const r = {id, arrival: (row[0] - rows[0][0]) / speed, input: row[1], output: row[2]};
    const p = typeof predict === 'function' ? predict(row, id, out) : predict;
    if (typeof p === 'number') r.predicted = p; else if (p) { r.predicted = p.p50; r.low = p.low; r.high = p.high; }
    if (tenant) r.tenant = typeof tenant === 'function' ? tenant(row, id) : tenant;
    out.push(r);
  });
  return out;
}
