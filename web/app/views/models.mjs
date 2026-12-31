// Models: which predictor of answer length is in charge, why the others are not, and the research reports behind the scheduler.
import {h, clear, source} from '../lib/dom.mjs';
import {api} from '../lib/api.mjs';
import {dec, int, pct, when, ms} from '../lib/format.mjs';
import {figure, intervals, bands, frontier} from '../lib/charts.mjs';

const KINDS = {constant: 'Always predicts the same length', tree: 'A small decision tree', mlp: 'A small neural network', gbdt: 'Boosted decision trees', forest: 'Many decision trees together', quantile: 'Predicts a range, not one number'}, about = m => KINDS[m.kind] || String(m.kind || '').replace(/[-_]/g, ' ');
const STATUS = {champion: 'In charge', candidate: 'Waiting for a decision', rejected: 'Not promoted', retired: 'Replaced'}, EVENTS = {registered: 'Added', evaluated: 'Tested', promoted: 'Put in charge', rejected: 'Not promoted', rollback: 'Rolled back'};
const CHECKS = {mae: 'Prediction error', onTimePoints: 'Requests on time', longP95: 'Long prompts, slowest 1 in 20', ttftP99: 'First text, slowest 1 in 100', totalP95: 'Full answer, slowest 1 in 20'}, RESULT = {pass: 'Within the limit', fail: 'Over the limit', inconclusive: 'Cannot tell'};
const list = v => Array.isArray(v) ? v : [], num = Number.isFinite, sign = v => v > 0 ? '+' : v < 0 ? '−' : '', change = c => c && num(c.change) ? c.unit === 'points' ? `${sign(c.change)}${dec(Math.abs(c.change), 2)} points` : `${sign(c.change)}${dec(Math.abs(c.change) * 100)}%` : '–';

export default {mount(root) {
  import('/lib/scheduler/index.mjs').then(m => { for (const p of m.listPolicies()) RULES[p.id] = p.label; }, () => {}); // the scheduler's own names win
  let alive = true; const top = h('div', {}), reports = h('div', {});
  root.append(h('div', {class: 'wrap section'}, h('div', {class: 'head'}, h('h2', {}, 'Models'), h('p', {class: 'lede'}, 'Some rules need to guess how long an answer will be. A model makes that guess. A new one only takes over when it is shown to help the queue, not just to guess better.')), top), h('div', {class: 'wrap section'}, h('div', {class: 'head'}, h('h2', {}, 'Research reports'), h('p', {class: 'quiet'}, 'Longer studies, run offline and saved with their settings.')), reports));

  async function registry() {
    clear(top).append(h('div', {class: 'skeleton mod-sk'}));
    try {
      const r = await api.get('/v1/registry'); if (!alive) return;
      if (r.available === false || !list(r.models).length) return void clear(top).append(h('div', {class: 'empty'}, h('h3', {}, 'No model has been registered'), h('p', {}, 'The queue uses the same guess for every request until one is. Register the first model with "node mlops/cli.mjs", then reload this page.')));
      const champ = r.models.find(m => m.id === r.champion), others = r.models.filter(m => m !== champ), tests = others.map(m => ({m, s: m.evaluation?.scheduling || m.decision?.scheduling || {}})).filter(t => t.s.onTimePoints || t.s.mae);
      const helped = tests.filter(t => t.s.onTimePoints?.low > 0), sharper = tests.filter(t => t.s.mae?.high < 0), story = !tests.length ? 'No other model has been tested against it yet.' : helped.length ? `${helped.map(t => t.m.id).join(' and ')} got more requests answered on time in testing.` : sharper.length ? `${sharper.map(t => t.m.id).join(' and ')} guessed better, and still no more requests were answered on time. Better guesses did not mean better scheduling.` : 'None of the others was shown to guess better or to get more requests answered on time, so the simplest one keeps its place.';
      const chart = (title, key, scale, format, better, note) => { const rows = tests.filter(t => t.s[key]).map(({m, s}) => ({name: m.id, value: s[key].change * scale, low: s[key].low * scale, high: s[key].high * scale})); return rows.length ? h('div', {}, h('h4', {}, title), h('p', {class: 'small quiet'}, note), figure({draw: intervals({rows, format, better, zero: 'same', label: title}), table: {caption: title + ', change against ' + r.champion, head: ['Model', {t: 'Change', n: true}, {t: 'Low', n: true}, {t: 'High', n: true}], rows: rows.map(x => [x.name, format(x.value), format(x.low), format(x.high)])}})) : null; };
      clear(top).append(
        h('div', {class: 'mod-champ'}, h('div', {}, h('p', {class: 'label'}, 'In charge now'), h('p', {class: 'big'}, r.champion || 'None'), h('p', {class: 'quiet'}, champ ? about(champ) + '.' : 'No model is in charge.')),
          champ ? h('dl', {class: 'kv'}, h('dt', {}, 'Average miss'), h('dd', {}, num(champ.metrics?.valMae) ? dec(champ.metrics.valMae) + ' tokens' : 'not measured'), h('dt', {}, 'In charge since'), h('dd', {}, when(champ.decision?.at)), h('dt', {}, 'Before it'), h('dd', {}, r.previous || 'nothing')) : null),
        h('p', {class: 'verdict mod-story'}, story),
        tests.length ? h('section', {class: 'lab-block'}, h('div', {class: 'row'}, h('h3', {}, 'Guessing better against scheduling better'), source('simulated')), h('p', {class: 'quiet'}, `Each model against ${r.champion}, on the same recorded requests. A hollow dot means the line crosses "same", so the data cannot tell.`), h('div', {class: 'multi'},
          chart('Prediction error', 'mae', 100, v => `${sign(v)}${dec(Math.abs(v))}%`, 'down', 'Left is better.'), chart('Requests on time', 'onTimePoints', 1, v => `${sign(v)}${dec(Math.abs(v), 2)}`, 'up', 'Change in points. Right is better.'))) : null,
        h('section', {class: 'lab-block'}, h('h3', {}, 'Every model and its verdict'), r.models.map(m => card(m, m === champ))),
        h('section', {class: 'lab-block'}, h('h3', {}, 'What happened, newest first'), h('ol', {class: 'mod-events'}, [...list(r.events)].reverse().map(e => h('li', {}, h('span', {class: 'small quiet'}, when(e.at)), h('b', {}, `${EVENTS[e.type] || e.type}: ${e.model}`), h('span', {class: 'small'}, e.note || ''))))));
    } catch (x) { if (alive) clear(top).append(trouble(x, registry)); }
  }
  function card(m, champ) {
    const s = m.evaluation?.scheduling || m.decision?.scheduling || {}, checks = Object.entries(CHECKS).filter(([k]) => s[k]), reasons = list(m.decision?.reasons).length ? m.decision.reasons : list(m.evaluation?.reasons);
    return h('article', {class: 'mod-row'}, h('div', {}, h('h4', {}, m.id), h('p', {class: 'small quiet'}, about(m)), h('p', {class: 'mod-status' + (champ ? ' on' : '')}, STATUS[m.status] || m.status)),
      h('dl', {class: 'mod-nums'}, [['Average miss', num(m.metrics?.valMae) ? dec(m.metrics.valMae) + ' tokens' : '–'], ['Gets the order right', num(m.metrics?.valSpearman) ? dec(m.metrics.valSpearman, 2) : 'same guess for all'], ['Truth inside its range', num(m.metrics?.valCoverage80) ? pct(m.metrics.valCoverage80) + ', aim 80%' : '–']].map(([k, v]) => h('div', {}, h('dt', {class: 'label'}, k), h('dd', {}, v)))),
      h('div', {class: 'stack'}, h('ul', {class: 'mod-why'}, reasons.length ? reasons.map(t => h('li', {}, t)) : h('li', {class: 'quiet'}, 'No decision has been written down yet.')),
        checks.length ? h('details', {class: 'alt'}, h('summary', {}, 'Show every check'), h('table', {class: 'tt alt-table'}, h('thead', {}, h('tr', {}, ['Check', 'Change', 'Result'].map((t, i) => h('th', {scope: 'col', class: i === 1 ? 'n' : null}, t)))), h('tbody', {}, checks.map(([k, t]) => h('tr', {}, h('th', {scope: 'row'}, t), h('td', {class: 'n'}, change(s[k])), h('td', {class: s[k].result === 'fail' ? 'exp-bad' : null}, RESULT[s[k].result] || s[k].result)))))) : null));
  }

  async function research() {
    clear(reports).append(h('div', {class: 'skeleton mod-sk'}));
    try {
      const names = list((await api.get('/v1/research')).reports); if (!alive) return;
      if (!names.length) return void clear(reports).append(h('div', {class: 'empty'}, h('p', {}, 'No report has been saved yet. The scripts in the research folder write them.')));
      clear(reports).append(...names.map(n => { const body = h('div', {class: 'stack mod-report'}), d = h('details', {class: 'mod-rep'}, h('summary', {}, h('b', {}, title(n)), h('span', {class: 'small quiet'}, SAYS[n] || '')), body); let asked = false;
        const read = async () => { clear(body).append(h('div', {class: 'skeleton mod-sk'})); try { const r = await api.get('/v1/research/' + encodeURIComponent(n)); if (alive) clear(body).append(...report(n, r)); } catch (x) { if (alive) clear(body).append(trouble(x, read)); } };
        d.addEventListener('toggle', () => { if (d.open && !asked) { asked = true; read(); } }); if (n === names[0]) d.open = true; return d; }));
    } catch (x) { if (alive) clear(reports).append(trouble(x, research)); }
  }
  registry(); research();
  return () => { alive = false; };
}};

/* ---------- reports ---------- */
const title = n => ({'real-hardware': 'How fast the real model is here', 'real-hardware-low-power': 'The real model in Low Power Mode', 'real-policies': 'The rules on a real model', 'real-simulation': 'Did the simulator predict the real model', capacity: 'How many workers are enough', 'sim-vs-measured': 'Can the simulator be trusted', 'drop-late': 'Saying no early under overload', batching: 'Serving several requests together', 'load-sweep': 'When the order starts to matter', 'fairness-frontier': 'What an extra on-time request costs', 'overload-and-faults': 'Overload, crashes and cancellations', 'policy-matrix': 'Where each rule wins', 'prediction-value': 'How good a guess has to be'})[n] || n.replace(/[-_]/g, ' ').replace(/^./, c => c.toUpperCase());
const SAYS = {'real-hardware': 'One local model on one machine, without the gateway.', 'real-hardware-low-power': 'The same measurement while macOS saves the battery.', 'real-policies': 'The same real prompts under every rule.', 'real-simulation': 'Calculated first words against measured ones.', capacity: 'Workers needed to reach a goal, for each rule.', 'sim-vs-measured': 'The same runs, calculated and then measured.', 'drop-late': 'Refusing requests that are already too late, on the real queue.', batching: 'Does one at a time tell the same story as batching?', 'load-sweep': 'On-time requests as the system gets busier.', 'fairness-frontier': 'More people served on time, longer waits for long prompts.', 'overload-and-faults': 'What refusing, retrying and cancelling do to each rule.', 'policy-matrix': 'Twelve rules on seven kinds of traffic.', 'prediction-value': 'Sorting by predicted work against sorting by prompt length.'};
const RULES = {fifo: 'Arrival order', short: 'Shortest prompt', simple: 'Prompt, capped', sjf: 'Predicted, uncapped', guarded: 'Predicted, capped', srpt: 'Shortest remaining work', aging: 'Size with waiting credit', priority: 'Priority classes', edf: 'Earliest deadline', wfq: 'Fair share by customer', robust: 'Careful with uncertain guesses', adaptive: 'Adaptive', poisson: 'Steady traffic', mix: 'Long and short mix', bursty: 'Bursts', inverse: 'Misleading prompt length', tenants: 'Several customers', deadlines: 'Deadlines', overload: 'Overload', cap: 'limit', credit: 'waiting credit'}, rule = k => k.replace(/^\w+/, w => RULES[w] || w).replace(/ cap (\d+)/, ', limit $1').replace(', capped, limit', ', limit');
function report(name, r) {
  if (/^real-(hardware|policies|simulation)$/.test(name)) return [h('div', {}, source('real')), h('p', {}, 'These results have a page of their own: ', h('a', {href: '#/measured'}, 'Measured'), '.')];
  const badge = source(/measured/.test(r.kind || '') ? 'synthetic' : /real/.test(r.kind || '') ? 'real' : 'simulated'), out = [h('div', {}, badge)];
  if (r.windows && r.goals) {
    const w = r.windows.validation || Object.values(r.windows).at(-1), y = p => p.onTimeRate ?? p.onTime ?? p.rate ?? p.on, keys = Object.keys(w.curves).filter(k => ['fifo', 'short', 'simple cap 32'].includes(k)), max = Math.max(...keys.flatMap(k => w.curves[k].map(y))), scale = max > 1.5 ? 1 : 100;
    out.push(h('p', {}, `Share of requests answered on time as workers are added, on ${int(w.requests)} recorded requests that were kept aside for checking.`), figure({draw: bands({series: keys.map(k => ({name: rule(k), tone: k === 'fifo' ? 'base' : k === 'short' ? 'focus' : 'one', points: w.curves[k].filter(p => p.workers <= 16).map(p => ({x: p.workers, y: y(p) * scale}))})), x: {label: 'Workers', unit: 'workers', format: int, ticks: [2, 4, 6, 8, 10, 12, 14, 16]}, y: {label: 'Requests on time', format: v => int(v) + '%', min: 0, max: 100}})}),
      grid('Workers needed to reach each goal', ['Rule', ...r.goals.map(g => ({t: pct(g) + ' on time', n: true}))], Object.entries(w.needed).map(([k, v]) => [rule(k), ...r.goals.map(g => v[g] === null || v[g] === undefined ? 'not reached' : int(v[g]))])));
  } else if (list(r.summary).length && r.summary[0].measuredMeanTtft !== undefined) {
    out.push(h('p', {}, r.ranking?.measured === r.ranking?.simulated ? 'The simulator put the rules in the same order as the measurements did.' : 'The simulator and the measurements disagree about which rule is best.'), grid('Average time to first text', ['Rule', {t: 'Calculated', n: true}, {t: 'Measured', n: true}, {t: 'Off by', n: true}], r.summary.map(s => [rule(s.policy), ms(s.calibratedMeanTtft), ms(s.measuredMeanTtft), ms(s.calibratedAbsError)])));
  } else if (r.name === 'drop-late') {
    const c = r.config, p = v => int(v) + '%';
    out.push(h('p', {}, `${int(c.JOBS)} requests in each of ${int(c.SEEDS.length)} runs, with a quarter more work than ${int(c.WORKERS)} workers can do. Everybody wants a first word within ${ms(c.DEADLINE)}. A refused request gets no answer and counts as not on time.`),
      grid('Requests on time', ['Rule', 'Too late', {t: 'On time', n: true}, {t: 'Lowest to highest run', n: true}, {t: 'Simulated', n: true}, {t: 'Big ones on time', n: true}, {t: 'Refused', n: true}],
        r.summary.map(s => [rule(s.policy), s.dropLate ? 'refused' : 'served anyway', p(s.onTime), `${int(s.lowest)} to ${p(s.highest)}`, p(s.simulatedOnTime), p(s.onTimeBig), p(s.refused)])));
  } else if (r.question && r.results) out.push(...study(name, r));
  else {
    const say = [r.question, r.answer, r.finding, r.conclusion, ...list(r.findings), ...list(r.notes)].filter(t => typeof t === 'string'), flat = Object.entries(r).find(([, v]) => list(v).length && v.every(x => x && typeof x === 'object' && !Array.isArray(x)));
    out.push(...say.map(t => h('p', {}, t))); if (flat) { const cols = Object.keys(flat[1][0]).filter(k => typeof flat[1][0][k] !== 'object').slice(0, 7); out.push(grid(flat[0], cols.map((c, i) => ({t: c.replace(/([A-Z])/g, ' $1').toLowerCase(), n: i > 0 && num(flat[1][0][c])})), flat[1].slice(0, 40).map(x => cols.map(c => num(x[c]) ? Number.isInteger(x[c]) ? int(x[c]) : dec(x[c], 2) : String(x[c] ?? '–'))))); }
    if (!say.length && !flat) out.push(h('p', {class: 'quiet'}, 'This report has no summary that this page can draw. The full file is in research/results.'));
  }
  return out;
}
// The studies in research/ share one shape: results[condition][rule].mean[metric] = {estimate, low, high}.
function study(name, r) {
  const mean = (x, k) => x?.mean?.[k], out = [h('p', {class: 'mod-q'}, r.question), h('p', {class: 'small quiet'}, `${int(r.runs)} simulated runs over ${list(r.seeds).length} sets of arrivals. Shaded bands and lines are 95% intervals.`)], groups = [...new Set(Object.keys(r.results).map(k => k.split('@')[0]))];
  const each = draw => out.push(h('div', {class: 'multi'}, groups.map(g => h('div', {}, h('h4', {}, rule(g)), draw(g)))));
  if (name === 'load-sweep') { const tones = {fifo: 'base', short: 'one', sjf: 'focus', guarded: 'two'}; each(g => figure({draw: bands({series: Object.entries(tones).map(([p, tone]) => ({name: rule(p), tone, points: Object.keys(r.results).filter(k => k.startsWith(g + '@')).map(k => { const m = mean(r.results[k][p], 'onTimePct'); return {x: Number(k.split('@')[1]) * 100, y: m?.estimate, low: m?.low, high: m?.high}; })})), x: {label: 'Load, 100% means arrivals match capacity', unit: 'load', format: v => int(v) + '%'}, y: {label: 'Requests on time', format: v => int(v) + '%', min: 0, max: 100}})})); }
  else if (name === 'fairness-frontier') for (const g of Object.keys(r.results)) out.push(h('h4', {}, rule(g.split('@')[0])), figure({draw: frontier({points: Object.entries(r.results[g]).filter(([k]) => !/^cap (0|1|2|1000)$/.test(k)).map(([k, v]) => ({name: rule(k), base: k === 'fifo', x: mean(v, 'longTtftP95')?.estimate / 1000, y: mean(v, 'onTimePct')?.estimate})), x: {label: 'Long prompts, slowest 1 in 20, seconds', short: 'long prompts, slowest 1 in 20', format: v => dec(v) + ' s'}, y: {label: 'Requests on time', short: 'on time', format: v => dec(v) + '%'}}), table: {caption: 'Every setting', head: ['Setting', {t: 'On time', n: true}, {t: 'Long prompts, slowest 1 in 20', n: true}], rows: Object.entries(r.results[g]).map(([k, v]) => [rule(k), dec(mean(v, 'onTimePct')?.estimate) + '%', ms(mean(v, 'longTtftP95')?.estimate)])}}));
  else if (r.curve) out.push(h('p', {class: 'small quiet'}, 'Change in points of on-time requests when sorting by predicted work instead of prompt length. The guesses get worse from top to bottom.'), h('div', {class: 'multi'}, Object.entries(r.curve).map(([g, rows]) => h('div', {}, h('h4', {}, ({code: 'Code requests', chat: 'Chat requests', inverse: 'Misleading prompt length'})[g] || g), figure({draw: intervals({rows: rows.map(x => ({name: x.level, value: x.sjfVsShort?.onTimePct?.estimate, low: x.sjfVsShort?.onTimePct?.low, high: x.sjfVsShort?.onTimePct?.high})), format: v => `${sign(v)}${dec(Math.abs(v))}`, better: 'up', zero: 'same'})})))));
  else {
    const conds = Object.keys(r.results), rules = [...new Set(conds.flatMap(c => Object.keys(r.results[c])))].filter(p => mean(r.results[conds[0]][p], 'onTimePct')), flip = rules.length > conds.length, v = (c, p) => mean(r.results[c]?.[p], 'onTimePct')?.estimate, best = c => Math.max(...rules.map(p => v(c, p)).filter(num)), nice = c => rule(c.replace('|', ', ').replace('batch-kv48k', 'batched').replace('batch-kv-unlimited', 'batched, unlimited memory').replace(/\bslot\b/, 'one at a time')).replace(/^./, x => x.toUpperCase()), cell = (c, p) => num(v(c, p)) ? v(c, p) >= best(c) - .05 ? h('b', {}, dec(v(c, p)) + '%') : dec(v(c, p)) + '%' : '–', [rowsBy, colsBy] = flip ? [rules, conds] : [conds, rules];
    out.push(grid('Requests on time. The best rule for each kind of traffic is bold.', [flip ? 'Rule' : 'Conditions', ...colsBy.map(c => ({t: flip ? nice(c) : rule(c), n: true}))], rowsBy.map(a => [flip ? rule(a) : nice(a), ...colsBy.map(b => flip ? cell(b, a) : cell(a, b))])));
  }
  return out;
}
const grid = (caption, head, rows) => h('div', {class: 'table-scroll', tabindex: 0, role: 'region', 'aria-label': caption}, h('table', {class: 'tt'}, h('caption', {}, caption), h('thead', {}, h('tr', {}, head.map(c => h('th', {scope: 'col', class: c.n ? 'n' : null}, c.t || c)))), h('tbody', {}, rows.map(r => h('tr', {}, r.map((c, i) => h(i ? 'td' : 'th', {scope: i ? null : 'row', class: head[i].n ? 'n' : null}, c)))))));
const trouble = (x, retry) => h('div', {class: 'empty'}, h('h3', {}, x.status === 0 || x.status === 404 ? 'The gateway is not answering' : 'That did not work'), h('p', {}, x.status === 0 || x.status === 404 ? 'Start it in a terminal with "node serve.js", then try again.' : x.message), h('button', {class: 'btn', type: 'button', onclick: retry}, 'Try again'));
