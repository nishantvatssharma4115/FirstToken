// Policy lab. Everything here is calculated in the page by the real scheduler and the simulator. No gateway is needed.
import {h, clear, segmented, source, announce} from '../lib/dom.mjs';
import {download} from '../lib/api.mjs';
import {ms, int, pct, dec} from '../lib/format.mjs';
import {createSim} from '../lib/sim-client.mjs';
import {figure, badge, changes, intervals, frontier, timeline, timelineTable, layoutTimeline, depthStrip, phaseKey, shortMs, clock} from '../lib/charts.mjs';

const LETTERS = 'ABCD', REPEATS = 16, LONG = 4096;
const saved = {kind: null, seed: 7, count: 400, load: 1, workers: 4, server: 'slot', policies: [{id: 'fifo', params: {}}, {id: 'sjf', params: {}}, {id: 'guarded', params: {}}]};
const num = v => Number.isFinite(v), points = v => `${v > 0 ? '+' : v < 0 ? '−' : ''}${dec(Math.abs(v) * 100)}`, secs = v => `${v > 0 ? '+' : v < 0 ? '−' : ''}${shortMs(Math.abs(v))}`;

export default {mount(root, {}) {
  const sim = createSim(); let spec = structuredClone(saved), info = null, last = null, luck = null, shown = 1, alive = true, timer, dead = false;
  const rail = h('div', {class: 'lab-rail'}), out = h('div', {class: 'lab-out', 'aria-busy': 'true'}), status = h('p', {class: 'small quiet', role: 'status'}, 'Loading the scheduler and the simulator.');
  root.append(h('div', {class: 'wrap section'},
    h('div', {class: 'head'}, h('div', {class: 'row'}, h('h2', {}, 'Policy lab'), source('simulated')), h('p', {class: 'lede'}, 'Every rule below serves exactly the same requests. Change the conditions, then see who gets an answer sooner and who pays for it.')),
    h('div', {class: 'lab'}, h('details', {class: 'lab-panel', open: matchMedia('(min-width: 961px)').matches}, h('summary', {}, 'Conditions and rules'), rail), h('div', {}, status, out))));
  skeleton(out);

  const later = (delay = 220) => { clearTimeout(timer); timer = setTimeout(go, delay); };
  async function go() {
    if (dead) return; Object.assign(saved, structuredClone(spec)); luck = null; out.setAttribute('aria-busy', 'true'); status.textContent = 'Calculating.';
    const mine = structuredClone(spec);
    try {
      const r = await sim.run(mine, (d, t) => { status.textContent = `Calculating rule ${Math.min(d + 1, t)} of ${t}.`; });
      if (!r || !alive) return; last = r; shown = Math.min(shown, r.policies.length - 1); paint(); out.removeAttribute('aria-busy');
      status.textContent = `${int(spec.count)} requests arriving at ${dec(r.rate, r.rate < 10 ? 2 : 1)} per second.`; announce(out.querySelector('.verdict')?.textContent || 'Result ready');
      const l = await sim.repeat(mine, REPEATS, (d, t) => { const n = out.querySelector('#luck-state'); if (n) n.textContent = `Repeating with other arrivals: ${d} of ${t}.`; });
      if (l && alive && last === r) { luck = l; paintLuck(); }
    } catch (e) { if (alive) { out.removeAttribute('aria-busy'); status.textContent = ''; clear(out).append(problem('This combination could not be calculated', e.message, 'Try again', go)); } }
  }

  /* ---------- controls ---------- */
  function controls() {
    const why = h('p', {class: 'small quiet'}), field = (label, el, hint) => h('label', {class: 'field'}, h('span', {}, label), el, hint), set = (k, v) => { spec[k] = v; later(); };
    const pick = h('select', {onchange: e => { set('kind', e.target.value); describe(); }}, info.workloads.map(w => h('option', {value: w.id, selected: w.id === spec.kind}, w.label))), describe = () => { why.textContent = info.workloads.find(w => w.id === spec.kind)?.summary || ''; };
    const loadText = h('b', {}), loadHint = h('p', {class: 'small quiet'}), showLoad = () => { loadText.textContent = pct(spec.load); loadHint.textContent = spec.load < .75 ? 'Plenty of room. The order hardly matters.' : spec.load < 1 ? 'Busy. Queues form after every burst.' : spec.load === 1 ? 'Requests arrive exactly as fast as they can be served.' : 'More arrives than can be served, so the queue keeps growing.'; };
    const range = h('input', {type: 'range', min: '0.5', max: '1.5', step: '0.05', value: String(spec.load), 'aria-label': 'Load, compared with what the workers can serve', oninput: e => { set('load', Number(e.target.value)); showLoad(); }});
    const seed = h('input', {type: 'number', min: '1', max: '999999', step: '1', value: String(spec.seed), onchange: e => { const v = Math.round(Number(e.target.value)); if (v >= 1) set('seed', v); else e.target.value = spec.seed; }});
    describe(); showLoad();
    clear(rail).append(
      h('div', {class: 'stack'}, field('Requests', pick, why), h('div', {class: 'field'}, h('span', {}, 'Load ', loadText), range, loadHint),
        h('div', {class: 'field'}, h('span', {}, 'Workers'), segmented([1, 2, 4, 8].map(n => ({value: n, label: String(n)})), spec.workers, v => set('workers', Number(v)), 'Number of workers')),
        h('div', {class: 'field'}, h('span', {}, 'Each worker serves'), segmented([{value: 'slot', label: 'One at a time'}, {value: 'batch', label: 'Up to 8 together'}], spec.server, v => { set('server', v); paintSpeeds(); }, 'How a worker serves requests'), speeds),
        h('div', {class: 'lab-two'}, field('How many', h('select', {onchange: e => set('count', Number(e.target.value))}, [100, 200, 400, 1000].map(n => h('option', {value: String(n), selected: n === spec.count}, int(n))))), field('Arrivals no.', seed))),
      h('fieldset', {class: 'lab-rules'}, h('legend', {}, 'Rules to compare'), h('p', {class: 'small quiet'}, 'Arrival order always runs. Choose one to three others.'), ruleList));
    paintSpeeds(); paintRules();
  }
  const speeds = h('p', {class: 'small quiet'}), paintSpeeds = () => { speeds.textContent = spec.server === 'slot' ? 'Assumed speed: reads 12,000 tokens and writes 100 tokens per second.' : 'Assumed speed: reads 12,000 tokens per second and writes one token for everyone in the group every 8 ms, plus 0.5 ms per request.'; };
  const ruleList = h('div', {class: 'rule-list'});
  function paintRules() {
    const full = spec.policies.length >= 4;
    clear(ruleList).append(...info.policies.map(p => {
      const i = spec.policies.findIndex(q => q.id === p.id), on = i >= 0, base = p.id === 'fifo', id = 'rule-' + p.id;
      const box = h('input', {type: 'checkbox', id, checked: on, disabled: base || (!on && full), 'aria-describedby': id + '-d', onchange: e => {
        if (e.target.checked) spec.policies.push({id: p.id, params: {}}); else if (spec.policies.length > 2) spec.policies.splice(spec.policies.findIndex(q => q.id === p.id), 1); else { e.target.checked = true; return announce('Keep at least one rule besides arrival order'); }
        paintRules(); document.getElementById(id)?.focus(); later(); }});
      const params = on ? Object.entries(p.params || {}).map(([k, d]) => h('label', {class: 'field'}, h('span', {}, d.label || k), h('input', {type: 'number', min: String(d.min), max: String(d.max), step: String(d.step ?? 'any'), value: String(spec.policies[i].params[k] ?? d.default), onchange: e => { const v = Number(e.target.value); if (e.target.value === '' || !num(v) || v < d.min || v > d.max) { e.target.setAttribute('aria-invalid', 'true'); return announce(`${d.label || k} must be between ${d.min} and ${d.max}`); } e.target.removeAttribute('aria-invalid'); spec.policies[i].params[k] = v; later(); }}))) : null;
      return h('div', {class: 'rule' + (on ? ' on' : '')}, h('label', {for: id}, box, on ? badge(LETTERS[i], base) : h('span', {class: 'bdg bdg-off', 'aria-hidden': 'true'}), h('b', {}, p.label)), h('p', {class: 'small quiet', id: id + '-d'}, p.summary, p.requires?.preemption ? ' Simulation only: a real worker here cannot pause a running request.' : ''), params);
    }));
  }

  /* ---------- result ---------- */
  const labelOf = p => info.policies.find(q => q.id === p.id)?.label || p.id;
  function paint() {
    const [base, ...rest] = last.policies, m0 = base.metrics, best = rest.reduce((a, b) => b.metrics.onTimeRate > a.metrics.onTimeRate ? b : a), wins = best.metrics.onTimeRate - m0.onTimeRate, L = p => LETTERS[last.policies.indexOf(p)];
    const longWorse = num(best.metrics.longTtftP95) && num(m0.longTtftP95) ? best.metrics.longTtftP95 - m0.longTtftP95 : null;
    const verdict = wins > .004 ? `${labelOf(best)} answers ${pct(best.metrics.onTimeRate)} of requests on time. Arrival order manages ${pct(m0.onTimeRate)}.` : wins < -.004 ? `Arrival order wins here, with ${pct(m0.onTimeRate)} of requests on time.` : `The order makes no real difference here: about ${pct(m0.onTimeRate)} on time either way.`;
    const paid = longWorse === null ? 'There are no long prompts in this set, so nobody large had to pay.' : longWorse > 50 ? `Long prompts pay for it. The slowest 1 in 20 of them wait ${shortMs(longWorse)} longer for their first text.` : longWorse < -50 ? `Long prompts gain as well. The slowest 1 in 20 of them get their first text ${shortMs(-longWorse)} sooner.` : 'Long prompts wait about as long as before.';
    const deltas = p => p.results.map((r, i) => ({r, b: base.results[i]})).filter(({r, b}) => num(r.ttft) && num(b?.ttft)).map(({r, b}) => ({id: r.id, delta: r.ttft - b.ttft, input: r.input, long: r.input >= LONG})), sets = rest.map(deltas), all = sets.flat().map(d => d.delta), span = [Math.min(-1, ...all), Math.max(1, ...all)];
    const chartsFor = rest.map((p, i) => h('div', {}, h('h4', {}, badge(L(p)), labelOf(p)), figure({draw: changes({items: sets[i], span}), table: {caption: `Change in time to first text, ${labelOf(p)} against arrival order`, head: ['Request', {t: 'Prompt tokens', n: true}, {t: 'Change', n: true}], rows: () => [...sets[i]].sort((a, b) => a.delta - b.delta).map(d => [d.id, int(d.input), secs(d.delta)])}})));
    clear(out).append(
      h('div', {class: 'verdict-box'}, h('h3', {class: 'verdict'}, verdict), h('p', {class: 'lede'}, wins < -.004 ? '' : paid)), table(base, rest),
      block('Who gains and who pays', 'Each request once, from the biggest gain on the left to the biggest cost on the right. Above the line its first text came sooner than in arrival order, below the line later. Ticks marked "long" are prompts of 4,096 tokens or more.', h('div', {class: 'multi'}, chartsFor)),
      block('Is it luck?', null, h('p', {id: 'luck-state', class: 'small quiet', role: 'status'}, 'Repeating with other arrivals.'), h('div', {id: 'luck'})),
      rest.some(p => num(p.metrics.longTtftP95)) && num(m0.longTtftP95) ? block('The trade', 'Up is better for everyone, left is better for long prompts. The line joins the rules that no other rule beats on both.', figure({draw: frontier({points: last.policies.map((p, i) => ({name: labelOf(p), letter: LETTERS[i], base: !i, x: p.metrics.longTtftP95 / 1000, y: p.metrics.onTimeRate * 100})), x: {label: 'Long prompts, slowest 1 in 20, seconds', short: 'long prompts, slowest 1 in 20', format: v => dec(v) + ' s'}, y: {label: 'Requests on time', short: 'on time', format: v => dec(v) + '%'}})})) : null,
      block('Follow the requests', `Waiting on top, work below. A waiting bar turns red once the promised ${ms(last.server.target)} has passed.`, lines()), exports());
  }
  function table(base, rest) {
    const m0 = base.metrics, deadlines = num(m0.deadlineRate) && last.policies[0].results.some(r => num(r.deadline)), several = new Set(last.policies[0].results.map(r => r.tenant)).size > 1;
    const cols = [['On time', m => pct(m.onTimeRate, 1), m => m.onTimeRate, d => `${dec(Math.abs(d) * 100)} points ${d > 0 ? 'more' : 'fewer'}`, 1, .0005], ['First text, slowest 1 in 20', m => ms(m.ttft?.p95), m => m.ttft?.p95, when, -1, 1], ['Long prompts, slowest 1 in 20', m => num(m.longTtftP95) ? ms(m.longTtftP95) : 'none', m => m.longTtftP95, when, -1, 1],
      deadlines && ['Deadlines kept', m => pct(m.deadlineRate, 1), m => m.deadlineRate, d => `${dec(Math.abs(d) * 100)} points ${d > 0 ? 'more' : 'fewer'}`, 1, .0005], several ? ['Fairness between customers', m => dec(m.jain, 2), m => m.jain, d => `${dec(Math.abs(d), 2)} ${d > 0 ? 'fairer' : 'less fair'}`, 1, .005] : ['Slowdown, slowest 1 in 20', m => num(m.slowdown?.p95) ? dec(m.slowdown.p95) + ' times' : '–', m => m.slowdown?.p95, d => `${dec(Math.abs(d))} times ${d > 0 ? 'more' : 'less'}`, -1, .05], ['Longest wait', m => ms(m.maxWait), m => m.maxWait, d => `${shortMs(Math.abs(d))} ${d > 0 ? 'longer' : 'shorter'}`, -1, 1], ['Overtaken at most', m => int(m.maxPassed), m => m.maxPassed, null]].filter(Boolean);
    return h('div', {}, h('table', {class: 'tt lab-table'}, h('caption', {}, 'On time means the first text arrived within ' + ms(last.server.target) + (several ? '. Fairness is 1.00 when every customer is served equally fast for the size of their requests.' : '. Slowdown is how many times longer a request took than it would have on an idle worker.')), h('thead', {}, h('tr', {}, h('th', {scope: 'col'}, 'Rule'), cols.map(c => h('th', {scope: 'col', class: 'n'}, c[0])))),
      h('tbody', {}, last.policies.map((p, i) => h('tr', {}, h('th', {scope: 'row'}, h('span', {class: 'who'}, badge(LETTERS[i], !i), h('span', {}, labelOf(p), i ? h('small', {}, settings(p)) : h('small', {}, 'everyone is compared with this')))),
        cols.map(([name, show, get, say, dir, eps]) => { const v = get(p.metrics), d = i && say && num(v) && num(get(m0)) ? v - get(m0) : null; return h('td', {class: 'n', dataset: {label: name}}, h('b', {}, show(p.metrics)), d === null ? null : Math.abs(d) < eps ? h('small', {}, 'the same') : h('small', {class: d * dir < 0 ? 'worse' : null}, say(d))); }))))));
  }
  const when = d => `${shortMs(Math.abs(d))} ${d > 0 ? 'later' : 'sooner'}`;
  const settings = p => { const def = info.policies.find(q => q.id === p.id)?.params || {}, k = Object.keys(def); return k.length ? k.map(n => `${k.length > 1 ? n + ' ' : 'limit '}${p.params[n] ?? def[n].default}`).join(', ') : 'no settings'; };
  function paintLuck() {
    const box = out.querySelector('#luck'), rest = last.policies.slice(1), rows = (key, scale) => rest.map((p, i) => { const v = luck.policies[i][key]; return {name: labelOf(p), letter: LETTERS[i + 1], value: v ? v.estimate * scale : NaN, low: v ? v.low * scale : NaN, high: v ? v.high * scale : NaN, missing: 'no long prompts'}; });
    out.querySelector('#luck-state').textContent = `The same conditions with ${luck.times} other sets of arrivals. The dot is the average change against arrival order, the line its 95% interval. A hollow dot means the data cannot tell.`;
    const one = (title, key, scale, format, better) => { const r = rows(key, scale); return h('div', {}, h('h4', {}, title), figure({draw: intervals({rows: r, format, better, zero: 'same'}), table: {caption: title + ', change against arrival order', head: ['Rule', {t: 'Change', n: true}, {t: 'Low', n: true}, {t: 'High', n: true}], rows: r.map(x => [x.name, ...(num(x.value) ? [x.value, x.low, x.high].map(format) : ['–', '–', '–'])])}})); };
    clear(box).append(h('div', {class: 'multi'}, one('Points more or fewer on time', 'onTime', 100, v => (v > 0 ? '+' : v < 0 ? '−' : '') + dec(Math.abs(v)), 'up'), one('Long prompts, slowest 1 in 20', 'longTail', 1, secs, 'down')));
  }
  function lines() {
    const rowsOf = i => last.policies[i].results.map(r => ({...r, ended: r.finish ?? null})), end = Math.max(...last.policies.flatMap(p => p.results.map(r => r.finish ?? r.arrival))), width = Math.min(end, Math.max(4000, end * 45 / last.policies[0].results.length));
    let rows, layout, from = 0; const strip = figure({draw: null}), chart = figure({draw: null}), label = h('output', {class: 'small quiet'});
    const slide = h('input', {type: 'range', min: '0', max: String(Math.max(1, Math.round(end - width))), step: String(Math.max(1, Math.round(width / 8))), value: '0', 'aria-label': 'Move through the run', oninput: e => { from = Number(e.target.value); draw(); }});
    const depth = () => { const ev = rows.flatMap(r => { const l = r.start ?? r.finish; return num(l) && l > r.arrival ? [[r.arrival, 1], [l, -1]] : []; }).sort((a, b) => a[0] - b[0] || a[1] - b[1]); let n = 0; return ev.map(([t, d]) => ({t, n: n += d})); };
    const draw = () => { strip.update(depthStrip({points: d, to: end, window: [from, from + width]})); chart.update(timeline({rows, layout, from, to: from + width, target: last.server.target})); label.textContent = `Showing ${clock(from, 1e4)} to ${clock(from + width, 1e4)} of ${clock(end, 1e4)}`; };
    let d; const choose = (i, jump) => { shown = i; rows = rowsOf(i); layout = layoutTimeline(rows, last.server.workers); d = depth(); if (jump) { const peak = d.reduce((a, b) => b.n > a.n ? b : a, {t: 0, n: 0}); from = Math.max(0, Math.min(end - width, peak.t - width * .7)); slide.value = String(from); } chart.update(null, timelineTable(rows, last.server.target, `Every request under ${labelOf(last.policies[i])}`)); draw(); };
    const box = h('div', {class: 'stack'}, h('div', {class: 'row'}, segmented(last.policies.map((p, i) => ({value: i, label: `${LETTERS[i]}  ${labelOf(p)}`})), shown, v => choose(Number(v)), 'Rule to follow'), phaseKey()), h('div', {class: 'scrub'}, strip, slide, label), chart);
    choose(shown, true); return box;
  }
  function exports() {
    const stem = () => `firsttoken-lab-${spec.kind}-${spec.seed}`, keys = ['id', 'state', 'arrival', 'input', 'output', 'start', 'first', 'finish', 'wait', 'ttft', 'total', 'passed', 'worker', 'tenant', 'priority', 'deadline', 'metDeadline'], cell = v => v === null || v === undefined ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replaceAll('"', '""')}"` : String(v);
    return h('div', {class: 'row lab-export'}, h('button', {class: 'btn', type: 'button', onclick: () => download(stem() + '.csv', [['source', 'policy', 'params', ...keys].join(','), ...last.policies.flatMap(p => p.results.map(r => ['simulated', p.id, JSON.stringify(p.params), ...keys.map(k => r[k])].map(cell).join(',')))].join('\n') + '\n', 'text/csv')}, 'Download CSV'),
      h('button', {class: 'btn', type: 'button', onclick: () => download(stem() + '.json', JSON.stringify({source: 'simulated', createdAt: new Date().toISOString(), conditions: last.spec, server: last.server, requestsPerSecond: last.rate, policies: last.policies, repeated: luck}, null, 1))}, 'Download JSON'), h('p', {class: 'small quiet'}, 'Both files say that the numbers are simulated. The same conditions and arrivals number give the same result again.'));
  }

  async function start() {
    try {
      info = await sim.catalog(); if (!alive) return;
      const ids = new Set(info.policies.map(p => p.id)); spec.policies = spec.policies.filter(p => ids.has(p.id)); if (spec.policies.length < 2) spec.policies.push({id: info.policies.find(p => p.id !== 'fifo').id, params: {}});
      if (!info.workloads.some(w => w.id === spec.kind)) spec.kind = (info.workloads.find(w => /^mix/.test(w.id)) || info.workloads[0])?.id;
      controls(); go();
    } catch (e) { if (!alive) return; status.textContent = ''; clear(rail).append(h('p', {class: 'small quiet'}, 'The controls appear when the simulator has loaded.')); out.removeAttribute('aria-busy'); clear(out).append(problem('The simulator could not load', `The page needs /lib/sim/index.mjs and /lib/scheduler/index.mjs from the server. ${e.message}`, 'Try again', () => { skeleton(clear(out)); start(); })); }
  }
  start();
  return () => { alive = false; dead = true; clearTimeout(timer); sim.close(); };
}};
const block = (title, intro, ...kids) => h('section', {class: 'lab-block'}, h('h3', {}, title), intro ? h('p', {class: 'quiet'}, intro) : null, ...kids);
const skeleton = el => el.append(h('div', {class: 'stack', 'aria-hidden': 'true'}, h('div', {class: 'skeleton lab-sk1'}), h('div', {class: 'skeleton lab-sk2'})));
const problem = (title, detail, action, fn) => h('div', {class: 'empty'}, h('h3', {}, title), h('p', {}, detail), h('button', {class: 'btn', type: 'button', onclick: fn}, action));
