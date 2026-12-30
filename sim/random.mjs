// Seeded random numbers. No Math.random anywhere in sim/ or research/: the same seed always gives the same workload.
// Independent named streams keep comparisons paired: changing how predictions are drawn never moves an arrival.

export function hashSeed(seed, label = '') {
  let h = 2166136261;
  for (const c of `${seed}|${label}`) h = Math.imul(h ^ c.codePointAt(0), 16777619);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

// mulberry32: 32-bit state, uniform on [0, 1).
export function rng(seed = 0, label = '') {
  let a = hashSeed(seed, label);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const exponential = (random, mean) => -mean * Math.log(1 - random());
export const uniform = (random, low, high) => low + (high - low) * random();

export function normal(random) { // Box-Muller, one value per call so a stream never holds hidden state
  const r = Math.sqrt(-2 * Math.log(1 - random()));
  return r * Math.cos(2 * Math.PI * random());
}

export const lognormal = (random, median, sigma) => median * Math.exp(sigma * normal(random));

export function shuffle(items, random) { // Fisher-Yates on a copy
  const a = items.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
