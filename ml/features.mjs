// Features for the output-length estimators. Plain ES module with no imports: training, the replay harness, the gateway
// and the browser all call this file, so training and serving cannot drift apart.
//
//   const features = createFeatures('f2');
//   const f = features.arrive(now, inputTokens);        // on arrival. Call in arrival order
//   features.finish(now, inputTokens, outputTokens);    // when a request has finished
//
// No future leakage: an output is held back until the clock of `arrive` has reached its finish time, even when the
// caller reports it early. A failed or cancelled request must not be reported as finished: use `drop`.

const SECOND = 1000, MINUTE = 60000, FAR = 10 * MINUTE;
const SAME = 10 * SECOND;              // on the training rows a repeated size stops being informative after about 10 s
const NEAR = .03;                      // sizes within about 3% count as similar
const KEEP = 128;                      // finished requests remembered for the rolling statistics
const PRIOR = Math.log1p(13);          // used until something has finished: median output of the training rows

export const FEATURES = {
  f1: {names: ['log_size', 'log_gap', 'arrivals_1s', 'size_step', 'similar_in_last_32'],
       groups: {size: [0], load: [1, 2], repeat: [3, 4]}},
  f2: {names: ['log_size', 'log_gap', 'arrivals_1s', 'arrivals_10s', 'arrivals_60s', 'mean_size_last_8',
         'since_same_size', 'same_size_10s', 'similar_size_10s', 'since_similar_size', 'size_step',
         'median_out_last_16', 'mean_out_last_64', 'long_share_last_32', 'same_done', 'same_done_dev',
         'since_same_done', 'same_done_mean_dev', 'same_done_count', 'similar_done_dev', 'similar_done_distance',
         'same_unfinished', 'last_out', 'std_out_last_32'],
       groups: {size: [0], load: [1, 2, 3, 4, 5], repeat: [6, 7, 8, 9, 10, 21],
         same_output: [14, 15, 16, 17, 18, 19, 20], recent_output: [11, 12, 13, 22, 23]}},
};

function f1() {                        // identical to engine.history()
  const recent = [];
  return {
    arrive(t, x) {
      const gap = recent.length ? t - recent.at(-1).t : MINUTE, z = Math.log1p(x);
      const f = [z, Math.log1p(Math.min(MINUTE, gap)), Math.log1p(recent.filter(r => t - r.t <= SECOND).length),
        Math.abs(z - (recent.at(-1)?.z ?? z)), recent.filter(r => Math.abs(r.z - z) < NEAR).length];
      recent.push({t, z});
      if (recent.length > 32) recent.shift();
      return f;
    },
    finish() {}, drop() {},
  };
}

const mean = a => a.reduce((s, v) => s + v, 0) / a.length;
const median = a => { const s = a.slice().sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

function f2() {
  let arrivals = [];                   // {t, x, z}, last minute (and always the latest one)
  let done = [];                       // {t: finish time, x, z, y: log output}, by finish time
  let pending = [];                    // reported as finished, but later than the current clock
  const lastSame = new Map();          // exact size -> last arrival time
  const open = new Map();              // exact size -> requests that arrived and have not finished
  const close = x => { const n = (open.get(x) ?? 0) - 1; if (n > 0) open.set(x, n); else open.delete(x); };

  function advance(t) {
    if (pending.length) {
      const ready = pending.filter(d => d.t <= t).sort((a, b) => a.t - b.t);
      pending = pending.filter(d => d.t > t);
      for (const d of ready) { done.push(d); close(d.x); }
      if (ready.length) done.sort((a, b) => a.t - b.t);
    }
    if (done.length > KEEP) done = done.filter((d, i) => i >= done.length - KEEP || t - d.t <= MINUTE);
    arrivals = arrivals.filter((a, i) => t - a.t <= MINUTE || i >= arrivals.length - 8);
    if (lastSame.size > 5000) for (const [x, at] of lastSame) if (t - at > FAR) lastSame.delete(x);
  }

  return {
    arrive(t, x) {
      advance(t);
      const z = Math.log1p(x), last = arrivals.at(-1), within = ms => arrivals.filter(a => t - a.t <= ms);
      const second = within(SECOND), ten = within(SAME), minute = within(MINUTE);
      const since = ms => Math.log1p(Math.min(FAR, ms));
      const near = minute.filter(a => Math.abs(a.z - z) < NEAR);

      const outs = done.map(d => d.y), typical = outs.length ? median(outs.slice(-64)) : PRIOR;
      const recent32 = outs.slice(-32), avg32 = recent32.length ? mean(recent32) : PRIOR;
      const same = done.filter(d => d.x === x && t - d.t <= SAME), newest = same.at(-1);
      const similar = done.filter(d => Math.abs(d.z - z) < NEAR && t - d.t <= SAME)
        .sort((a, b) => Math.abs(a.z - z) - Math.abs(b.z - z) || b.t - a.t)[0];

      const f = [
        z,
        Math.log1p(last ? Math.min(MINUTE, t - last.t) : MINUTE),
        Math.log1p(second.length), Math.log1p(ten.length), Math.log1p(minute.length),
        arrivals.length ? mean(arrivals.slice(-8).map(a => a.z)) : z,
        since(lastSame.has(x) ? t - lastSame.get(x) : FAR),
        ten.filter(a => a.x === x).length,
        ten.filter(a => Math.abs(a.z - z) < NEAR).length,
        since(near.length ? t - near.at(-1).t : FAR),
        last ? Math.abs(z - last.z) : 0,
        outs.length ? median(outs.slice(-16)) : PRIOR,
        outs.length ? mean(outs.slice(-64)) : PRIOR,
        recent32.length ? recent32.filter(y => y > Math.log1p(50)).length / recent32.length : .1,
        newest ? 1 : 0,
        newest ? newest.y - typical : 0,
        since(newest ? t - newest.t : FAR),
        same.length ? mean(same.map(d => d.y)) - typical : 0,
        same.length,
        similar ? similar.y - typical : 0,
        similar ? Math.abs(similar.z - z) : NEAR,
        open.get(x) ?? 0,
        outs.length ? outs.at(-1) : PRIOR,
        recent32.length > 1 ? Math.sqrt(mean(recent32.map(y => (y - avg32) ** 2))) : 1,
      ];
      arrivals.push({t, x, z});
      lastSame.set(x, t);
      open.set(x, (open.get(x) ?? 0) + 1);
      return f;
    },
    finish(t, x, output) {
      if (!Number.isFinite(t) || !(output >= 0)) throw new Error('finish(time, inputTokens, outputTokens)');
      pending.push({t, x, z: Math.log1p(x), y: Math.log1p(output)});
    },
    drop: close,                       // failed or cancelled: it is no longer unfinished, and its output is unknown
  };
}

export function createFeatures(version) {
  if (version === 'f1') return f1();
  if (version === 'f2') return f2();
  throw new Error('Unknown feature version ' + version);
}

// Features of a recorded trace, for training. rows: [arrival, input, output][]. finishAt[i]: when row i finished.
export function traceFeatures(rows, finishAt, version) {
  const features = createFeatures(version);
  return rows.map(([t, x, y], i) => {
    const f = features.arrive(t, x);
    features.finish(finishAt[i], x, y);
    return f;
  });
}
