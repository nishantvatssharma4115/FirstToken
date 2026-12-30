// Turns the stored research reports into four plain findings. Every number is read from a report when the page opens.
// If the reports are missing, that is said, not hidden.
import {h, source} from '../lib/dom.mjs';
const n0 = v => String(Math.round(v)), n1 = v => Math.abs(v).toFixed(1), secs = v => (v / 1000).toFixed(1) + ' s';
const range = (m, f = n0) => `${f(m.low)} to ${f(m.high)}`;

const none = () => h('div', {class: 'empty'}, h('h3', {}, 'No research results are stored in this copy yet'),
  h('p', {class: 'quiet'}, 'Create them with ', h('code', {}, 'node research/run.mjs'), ', then reload. Until then you can compare the rules yourself in the policy lab.'), h('a', {class: 'btn', href: '#/lab'}, 'Open the policy lab'));
async function report(api, name) { for (const p of ['/v1/research/' + name, '/research/' + name + '.json']) try { const r = await api.get(p); if (r?.results || r?.summary) return r; } catch { /* try the next place */ } return null; }

const BUILD = {
  'load-sweep'(r) {
    const at = (l, p) => r.results['poisson@' + l][p].mean.onTimePct, a = at(0.5, 'fifo'), b = at(0.5, 'short'), c = at(1, 'fifo'), d = at(1, 'short');
    return {title: 'The rule matters only when it is busy', big: [[n0(c.estimate), 'arrival order'], [n0(d.estimate), 'shortest first']], unit: 'of 100 people in time, at full load',
      text: `When the machine is half busy, ${n1(a.estimate)} of 100 people see a first word within a second in arrival order, and ${n1(b.estimate)} with shortest first. At full load the two rules are far apart.`, sure: `Likely ranges at full load: ${range(c)}, and ${range(d)}.`};
  },
  'policy-matrix'(r) {
    const m = r.results.azure, f = m.fifo.mean, s = m.short.mean;
    return {title: 'The biggest requests pay for it', big: [[secs(f.longTtftP95.estimate), 'arrival order'], [secs(s.longTtftP95.estimate), 'shortest first']], unit: 'to a first word, exceeded by 5 in 100 big requests',
      text: `On a public recording of real requests to a coding assistant, played at double speed, shortest first lifts the share in time from ${n0(f.onTimePct.estimate)} to ${n0(s.onTimePct.estimate)} of 100. The big requests wait longer instead.`, sure: `Likely ranges: ${range(f.longTtftP95, secs)}, and ${range(s.longTtftP95, secs)}.`};
  },
  'prediction-value'(r) {
    const c = r.curve.chat, good = c.find(x => x.level === 'perfect').sjfVsShort.onTimePct, bad = c.find(x => x.level === 'random').sjfVsShort.onTimePct, sign = v => (v < 0 ? '−' : '+') + n1(v);
    return {title: 'A bad guess is worse than no guess', big: [[sign(good.estimate), 'perfect guess'], [sign(bad.estimate), 'random guess']], unit: 'more or fewer people in time, of 100',
      text: 'A rule can also guess how long an answer will be. In made up chat traffic, a perfect guess helps a little compared with looking only at the prompt. A random guess does harm.', sure: `Likely ranges: ${sign(good.low)} to ${sign(good.high)}, and ${sign(bad.low)} to ${sign(bad.high)}.`};
  },
  'drop-late'(r) {
    const at = late => r.summary.find(s => s.policy === 'fifo' && s.dropLate === late), a = at(false), b = at(true);
    return {title: 'Too much work? Say no early', measured: true, big: [[n0(a.onTime), 'answer everybody'], [n0(b.onTime), 'refuse who is too late']], unit: 'of 100 people in time, with a quarter too much work',
      text: `When more arrives than the machines can do, everybody ends up late. Refusing the ${n0(b.refused)} of 100 who can no longer be in time frees their turn for others. No change of order helped as much.`, sure: `Lowest to highest of ${r.config.SEEDS.length} runs: ${n0(a.lowest)} to ${n0(a.highest)}, and ${n0(b.lowest)} to ${n0(b.highest)}.`};
  },
};

export async function findings(api) {
  const names = Object.keys(BUILD), reports = await Promise.all(names.map(n => report(api, n))), cards = [];
  reports.forEach((r, i) => { if (r) try { cards.push(BUILD[names[i]](r)); } catch (e) { console.warn('Report ' + names[i] + ' has an unexpected shape.', e.message); } });
  if (!cards.length) return none();
  return h('div', {class: 'stack'}, h('div', {class: 'found-list'}, cards.map(c => h('article', {}, h('h3', {}, c.title), c.measured ? h('div', {}, source('synthetic')) : null,
    h('div', {class: 'found-nums'}, c.big.map(([n, who]) => h('p', {}, h('b', {class: 'big'}, n), h('span', {class: 'label'}, who)))), h('p', {class: 'small quiet'}, c.unit), h('p', {}, c.text), h('p', {class: 'small quiet'}, c.sure)))),
    h('p', {class: 'small quiet found-src'}, source('simulated'), ' Except where marked: averages of many runs with assumed machine speeds. A likely range is the middle 95 percent of the averages when those runs are resampled.'));
}
