// Small helpers shared by the measurements in this folder.
import fs from 'node:fs';
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const mean = a => a.length && a.every(Number.isFinite) ? a.reduce((s, v) => s + v, 0) / a.length : null;
export const median = a => { if (!a.length) return null; const s = a.slice().sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
export const sd = a => { if (a.length < 2) return null; const m = mean(a); return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / (a.length - 1)); };
export function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = Math.imul(a ^ (a >>> 15), a | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
export const shuffle = (a, r) => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
export const readWorkload = name => fs.readFileSync(new URL(`../workloads/${name}.jsonl`, import.meta.url), 'utf8').trim().split('\n').map(l => JSON.parse(l));
// Least squares for y = a + b1 x1 + b2 x2 ... Rows are arrays of x. Returns [a, b1, b2, ...].
export function leastSquares(xs, y) {
  const X = xs.map(r => [1, ...r]), n = X[0].length, A = Array.from({length: n}, (_, i) => [...Array.from({length: n}, (_, j) => X.reduce((s, r) => s + r[i] * r[j], 0)), X.reduce((s, r, k) => s + r[i] * y[k], 0)]);
  for (let i = 0; i < n; i++) {
    const p = A.slice(i).reduce((b, r, k) => Math.abs(r[i]) > Math.abs(A[b][i]) ? k + i : b, i); [A[i], A[p]] = [A[p], A[i]];
    for (let k = 0; k < n; k++) if (k !== i) { const f = A[k][i] / A[i][i]; for (let j = i; j <= n; j++) A[k][j] -= f * A[i][j]; }
  }
  return A.map((r, i) => r[n] / r[i]);
}
export const round = (v, d = 2) => v === null || v === undefined || !Number.isFinite(v) ? null : Number(v.toFixed(d));
export function save(name, data) { fs.writeFileSync(new URL(`../research/results/${name}.json`, import.meta.url), JSON.stringify(data, null, 1) + '\n'); console.log(`saved research/results/${name}.json`); }
