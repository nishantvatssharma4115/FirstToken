// Decision cost: one pop plus one push at a steady queue depth. Run: node scheduler/bench.mjs [ms per cell]
import {POLICIES, createScheduler} from './index.mjs';

const DEPTHS = [10, 100, 1000, 10000], BUDGET = Number(process.argv[2]) || 150;
let seed = 7; const rand = () => (seed = (seed * 48271) % 2147483647) / 2147483647; // same tickets for every policy
const ticket = (id, arrival) => { const p = 1 + rand() * 300;
  return {id, arrival, inputTokens: 1 + Math.floor(rand() * 7000), predictedOutput: p, predictedLow: p / 2, predictedHigh: p * 2,
    deadline: arrival + rand() * 20000, priority: Math.floor(rand() * 4), tenant: 't' + Math.floor(rand() * 8), weight: 1, passed: 0}; };

function measure(policy, depth) {
  seed = 7;
  const s = createScheduler(policy, {}, {workers: 4}); let id = 0, now = 0;
  while (id < depth) s.push(ticket(id++, now), now += 1);
  const batch = Math.max(1, Math.floor(2000 / depth)), samples = [];
  const until = performance.now() + BUDGET;
  while (performance.now() < until || samples.length < 20) {
    const fresh = Array.from({length: batch}, () => ticket(id++, now += 1)), t0 = performance.now();
    for (const t of fresh) { s.pop(now); s.push(t, now); }
    samples.push((performance.now() - t0) * 1000 / batch);
  }
  samples.sort((a, b) => a - b);
  return samples[samples.length >> 1];
}

measure('guarded', 100); // warm up the shared code first, so the first row is not penalised
console.log(`Node ${process.version}, median microseconds per decision (pop + push)\n${'policy'.padEnd(10)}${DEPTHS.map(d => String(d).padStart(10)).join('')}`);
for (const id of Object.keys(POLICIES)) console.log(id.padEnd(10) + DEPTHS.map(d => measure(id, d).toFixed(2).padStart(10)).join(''));
