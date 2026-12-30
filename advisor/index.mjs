// "Would another rule have served these same people better?"
// Takes requests that already finished, replays them through the simulator under every policy, and recommends a change
// only when the gain is clear and nobody else pays too much for it. Plain ES module: runs in the gateway and the browser.
//
// This is hindsight. It uses true output lengths, which is legitimate only because those requests are over. The policies
// inside the replay still see nothing but what they would have known at the time.
import {simulate} from '../sim/index.mjs';
import {pairedBootstrap} from '../sim/stats.mjs';

export const MIN_REQUESTS = 30;
export const CANDIDATES = [['fifo', {}], ['short', {}], ['simple', {cap: 3}], ['simple', {cap: 8}], ['aging', {}], ['adaptive', {}]];
const TOLERANCE = 0.05; // the same 5 percent guard as the offline benchmark
const mean = a => a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0;
const variation = a => { const m = mean(a); return m ? Math.sqrt(mean(a.map(v => (v - m) ** 2))) / m : 0; };
const pct = (a, q) => a.length ? a.slice().sort((x, y) => x - y)[Math.ceil(q * a.length) - 1] : null;
// Neighbouring requests share the same queue, so their waits rise and fall together. Resampling single requests would
// pretend they are independent and give intervals that are far too narrow. Averages of consecutive blocks are nearly independent.
const blockMeans = a => { const blocks = Math.min(20, Math.floor(a.length / 3)); return Array.from({length: blocks}, (_, i) => mean(a.slice(Math.floor(i * a.length / blocks), Math.floor((i + 1) * a.length / blocks)))); };
const key = (id, params) => id + (Object.keys(params).length ? ':' + Object.entries(params).map(([k, v]) => k + '=' + v).join(',') : '');

// Learn how fast the workers really are from finished jobs: a straight line for reading the prompt, a mean gap for writing.
export function calibrate(jobs) {
  const seen = jobs.filter(j => j.state === 'done' && j.firstTextMs !== null && j.waitMs !== null);
  const x = seen.map(j => j.inputTokens), y = seen.map(j => j.firstTextMs - j.waitMs), mx = mean(x), my = mean(y);
  const spread = x.reduce((s, v) => s + (v - mx) ** 2, 0);
  const slope = spread ? x.reduce((s, v, i) => s + (v - mx) * (y[i] - my), 0) / spread : 0;
  const chunks = j => j.outputTokens ?? j.visibleChunks;
  const gaps = seen.filter(j => chunks(j) > 1).map(j => (j.totalMs - j.firstTextMs) / (chunks(j) - 1));
  const msPerInputToken = slope > 0 ? slope : my / Math.max(1, mx); // too few sizes to fit a line: charge it all to reading
  return {samples: seen.length, msPerInputToken, msPerOutputToken: Math.max(0.001, mean(gaps)), inputRate: 1000 / msPerInputToken, outputRate: 1000 / Math.max(0.001, mean(gaps))};
}

export function fromJobs(jobs) {
  const done = jobs.filter(j => j.state === 'done' && j.firstTextMs !== null).sort((a, b) => a.arrivedAt - b.arrivedAt);
  const t0 = done[0]?.arrivedAt ?? 0;
  return done.map(j => ({id: j.id, arrival: j.arrivedAt - t0, input: j.inputTokens, output: Math.max(1, j.outputTokens ?? j.visibleChunks ?? 1), priority: j.priority, tenant: j.tenant}));
}

export function characterize(requests, server) {
  const gaps = requests.slice(1).map((r, i) => r.arrival - requests[i].arrival), work = requests.map(r => 1000 * (r.input / server.inputRate + r.output / server.outputRate));
  const span = requests.length > 1 ? requests.at(-1).arrival - requests[0].arrival : 0;
  return {requests: requests.length, spanMs: span, meanServiceMs: mean(work), load: span ? work.reduce((s, v) => s + v, 0) / (span * server.workers) : null,
    burstiness: variation(gaps), // 1 is what random independent arrivals give. Above 1 means clumps
    sizeVariation: variation(work)}; // 0 means every request costs the same, so order cannot help much
}

export function advise(requests, {server, current = {id: 'fifo', params: {}}, candidates = CANDIDATES, longInput = null} = {}) {
  const about = characterize(requests, server), base = {basis: 'simulated', characteristics: about, server, current: key(current.id, current.params || {})};
  if (requests.length < MIN_REQUESTS) return {...base, outcomes: [], recommendation: {policy: null, change: false, strength: 'none',
    sentence: `Only ${requests.length} finished requests so far. At least ${MIN_REQUESTS} are needed before a comparison means anything.`}};
  const cut = longInput ?? pct(requests.map(r => r.input), 0.8), all = [[current.id, current.params || {}], ...candidates].filter(([id, p], i, a) => a.findIndex(([x, q]) => key(x, q) === key(id, p)) === i);
  const measure = ([id, params]) => {
    const res = simulate({requests, policy: {id, params}, server: {model: 'slot', target: 1000, ...server}, seed: 1}).results;
    const by = new Map(res.map(r => [r.id, r])), rows = requests.map(r => by.get(r.id)), ttft = rows.map(r => r.ttft);
    return {policy: id, params, key: key(id, params), ttft, onTime: ttft.filter(v => v <= (server.target ?? 1000)).length, meanTtft: mean(ttft), ttftP95: pct(ttft, .95), longP95: pct(rows.filter(r => r.input >= cut).map(r => r.ttft), .95), totalP95: pct(rows.map(r => r.total), .95), maxPassed: Math.max(...rows.map(r => r.passed))};
  };
  const runs = all.map(measure), now = runs[0], worse = (v, w) => v > w * (1 + TOLERANCE);
  const outcomes = runs.map(o => {
    const costs = [];
    if (o !== now) { if (worse(o.longP95, now.longP95)) costs.push('large requests wait longer'); if (worse(o.ttftP95, now.ttftP95)) costs.push('the slowest first words get slower'); if (worse(o.totalP95, now.totalP95)) costs.push('the slowest answers finish later'); }
    const change = pairedBootstrap(blockMeans(now.ttft), blockMeans(o.ttft), {seed: 7, iterations: 1000}); // negative: first words come sooner
    const {ttft, ...rest} = o; return {...rest, costs, meanChangeMs: o.meanTtft - now.meanTtft, low: change.low, high: change.high};
  });
  const better = outcomes.slice(1).filter(o => !o.costs.length && o.high < 0).sort((a, b) => a.meanChangeMs - b.meanChangeMs)[0];
  const refused = outcomes.slice(1).filter(o => o.costs.length && o.high < 0).sort((a, b) => a.meanChangeMs - b.meanChangeMs)[0];
  const s = v => Math.abs(v) < 1000 ? Math.round(Math.abs(v)) + ' ms' : (Math.abs(v) / 1000).toFixed(1) + ' s';
  const why = about.load !== null && about.load < 0.5 && about.burstiness < 1.3 ? ' The queue was mostly empty, so the order hardly mattered.' : about.sizeVariation < 0.3 ? ' The requests were all about the same size, so the order hardly mattered.' : '';
  const recommendation = better ? {policy: better.policy, params: better.params, change: true, strength: better.high < better.meanChangeMs / 2 ? 'clear' : 'slight',
      sentence: `First words would have come ${s(better.meanChangeMs)} sooner on average (between ${s(better.high)} and ${s(better.low)}), with no group of requests more than 5 percent worse off.`}
    : {policy: current.id, params: current.params || {}, change: false, strength: 'none', sentence: (refused ? `Keep the current rule. ${s(refused.meanChangeMs)} could be saved on average, but then ${refused.costs.join(' and ')}.` : 'Keep the current rule. No other rule would clearly have done better on these requests.' + why)};
  return {...base, outcomes, recommendation};
}
