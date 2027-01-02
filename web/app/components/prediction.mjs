// The study of predicted work: the decision (Models) and the evidence (Experiments). Everything here was measured with the real model, except where a badge says otherwise.
import {h, clear, source, segmented} from '../lib/dom.mjs';
import {api, download} from '../lib/api.mjs';
import {dec, int, ms, pct, when} from '../lib/format.mjs';
import {figure, intervals, changes, scatter} from '../lib/charts.mjs';
import {RULE, GATE, RESULT, effect, decision, winners, within, toCsv, percent} from '../lib/prediction.mjs';

const table = (caption, head, rows) => h('div', {class: 'table-scroll', tabindex: 0, role: 'region', 'aria-label': caption}, h('table', {class: 'tt'}, h('caption', {}, caption), h('thead', {}, h('tr', {}, head.map(c => h('th', {scope: 'col', class: c.n ? 'n' : null}, c.t || c)))),
  h('tbody', {}, rows.map(r => h('tr', {}, r.map((c, i) => h(i ? 'td' : 'th', {scope: i ? null : 'row', class: head[i].n ? 'n' : null}, c)))))));
const n = t => ({t, n: true}), seconds = v => `${v > 0 ? '+' : v < 0 ? '−' : ''}${dec(Math.abs(v), 1)} s`;
const gone = x => x.status === 404 ? 'This study has not been run on this copy of the project.' : x.message;

/* ---------- Models: who decides, and why ---------- */
export function decisionSection() {
  const box = h('div', {}), root = h('section', {class: 'wrap section pre'}, h('div', {class: 'head'}, h('h2', {}, 'A model that reads the prompt'), h('p', {class: 'lede'}, 'The models above know the history of earlier requests. This one reads the request itself and guesses how much work it is. It is off unless somebody names it at the start.')), box);
  (async () => {
    box.append(h('div', {class: 'skeleton mod-sk'}));
    try {
      const p = await api.get('/v1/prediction'), models = p.registry?.models ?? [], candidate = models.find(m => m.id !== 'prompt-constant-v1'), d = decision(candidate, p.registry?.champion), checks = candidate?.evaluation?.checks ?? [], live = p.live;
      clear(box).append(
        h('div', {class: 'mod-champ'}, h('div', {}, h('p', {class: 'label'}, candidate ? candidate.id : 'Candidate'), h('p', {class: 'big'}, d.word), h('p', {class: 'quiet pre-why'}, d.text)),
          h('dl', {class: 'kv'}, h('dt', {}, 'In charge now'), h('dd', {}, p.registry?.champion === 'prompt-constant-v1' ? 'no prediction' : p.registry?.champion ?? 'nothing'), h('dt', {}, 'Used by this gateway'), h('dd', {}, p.estimator ? p.estimator.source === 'registry' ? p.estimator.id : 'fallback: ' + p.estimator.reason : 'switched off'),
            live ? [h('dt', {}, 'Predictions so far'), h('dd', {}, `${int(live.predictions)}, ${int(Object.values(live.fallbacks).reduce((a, b) => a + b, 0))} by fallback`), h('dt', {}, 'Paused'), h('dd', {}, live.pausedBecause ? 'yes: ' + live.pausedBecause.replace('_', ' ') : 'no')] : null)),
        checks.length ? h('div', {class: 'lab-block'}, h('h3', {}, 'The gates, written down before the first answer existed'), h('ul', {class: 'pre-gates'}, checks.map(c => h('li', {dataset: {r: c.result}}, h('b', {}, GATE[c.id] ?? c.id), h('span', {class: 'pre-res'}, RESULT[c.result] ?? c.result), h('span', {class: 'small'}, c.sentence), h('span', {class: 'small quiet'}, c.source)))), h('p', {class: 'small quiet'}, 'Not shown means that the data cannot tell. It counts as no.')) : null,
        h('p', {}, h('a', {href: '#/experiments'}, 'See the measured evidence under Experiments'), '.'),
        models.length ? h('details', {class: 'alt'}, h('summary', {}, 'What happened to these models, newest first'), h('ol', {class: 'mod-events'}, [...(p.registry.events ?? [])].reverse().map(e => h('li', {}, h('span', {class: 'small quiet'}, when(e.at)), h('b', {}, `${e.type}: ${e.model}`), h('span', {class: 'small'}, e.note || ''))))) : null);
    } catch (x) { clear(box).append(h('p', {class: 'quiet'}, gone(x))); }
  })();
  return root;
}

/* ---------- Experiments: the evidence ---------- */
export function studySection() {
  const box = h('div', {}), root = h('section', {class: 'wrap section pre'}, h('div', {class: 'head'}, h('h2', {tabindex: '-1'}, 'Does predicting the work help?'), h('p', {class: 'lede'}, 'A model reads each prompt and guesses how long the answer will be. First: is the guess good? Then: do people get their first text sooner?')), box);
  (async () => {
    box.append(h('div', {class: 'skeleton mod-sk'}));
    const parts = []; let have = [];
    try {
      have = (await api.get('/v1/research')).reports ?? []; const get = async name => have.includes(name) ? api.get('/v1/research/' + name) : null;
      const guess = await get('length-prediction'), r = await get('length-value'); if (guess) parts.push(quality(guess));
      if (r) parts.push(h('div', {class: 'lab-block'}, h('h3', {class: 'pre-big'}, 'Do people get their first text sooner?'), h('p', {}, 'The same prompts were sent to the real model at the same moments under four rules.'), study(r)));
      else if (guess) parts.push(h('div', {class: 'lab-block'}, h('h3', {class: 'pre-big'}, 'Do people get their first text sooner?'), h('p', {}, 'The trials with the real model are not complete. Nothing is shown from them until every planned trial is there, because looking early and stopping at a good moment would mislead.'), expected(guess.simulated)));
      clear(box).append(...(parts.length ? parts : [h('p', {class: 'quiet'}, gone({status: 404}))]));
    } catch (x) { clear(box).append(h('p', {class: 'quiet'}, x.message)); }
    if (have.includes('fleet-real')) try { box.append(processes(await api.get('/v1/research/fleet-real'))); } catch (x) { box.append(h('p', {class: 'quiet'}, x.message)); }
  })();
  return root;
}
const LIMITS = {equal: 'The same limit for everybody', app: 'A limit set by the app', lot: 'A limit drawn by lot'};
function quality(r) {
  const q = r.requests, near = q.filter(x => Math.max(x.predicted, x.written) <= 2 * Math.min(x.predicted, x.written)).length, P1 = r.gates.P1, view = h('div', {});
  const paint = k => { const l = r.limits[k]; clear(view).append(h('p', {class: 'small quiet'}, `Ordering by prompt length alone is right for ${dec(100 * l.byPromptLength, 1)}% of the pairs. Right of the line is better than that. Hollow: the data cannot tell.`),
    figure({draw: intervals({rows: l.models.map(m => ({name: m.name, value: 100 * m.above, low: 100 * m.ci[0], high: 100 * m.ci[1]})), format: v => `${v > 0 ? '+' : v < 0 ? '−' : ''}${dec(Math.abs(v), 1)}`, better: 'up', zero: 'same', label: 'Points above ordering by prompt length'}),
      table: {caption: `Pairs of requests put in the right order. ${LIMITS[k]}`, head: ['What the guess uses', n('Right order'), n('Above prompt length, points'), n('Lowest'), n('Highest')], rows: l.models.map(m => [m.name, dec(100 * m.pairOrder, 1) + '%', dec(100 * m.above, 1), dec(100 * m.ci[0], 1), dec(100 * m.ci[1], 1)])}})); };
  paint('equal');
  return h('div', {}, h('div', {class: 'row'}, source('real'), h('span', {class: 'small quiet'}, `${int(r.prompts)} prompts of ${int(r.families)} kinds that the model had never seen`), h('button', {class: 'btn', type: 'button', onclick: () => download('firsttoken-predictions.json', JSON.stringify(r, null, 1), 'application/json')}, 'Download as JSON')),
    h('h3', {class: 'pre-big'}, 'Is the guess good?'), h('p', {class: 'verdict'}, P1.passed ? 'Yes, it orders the work better than the prompt length does.' : 'A little, perhaps. Not enough to be sure.'),
    h('p', {class: 'quiet'}, `It puts ${dec(100 * r.limits.equal.models[0].pairOrder, 1)}% of the pairs in the right order, prompt length ${dec(100 * r.limits.equal.byPromptLength, 1)}%. The difference is ${dec(100 * P1.value, 1)} points, and the 95% interval goes from ${dec(100 * P1.ci[0], 1).replace('-', '−')} to ${dec(100 * P1.ci[1], 1)}.`),
    h('div', {class: 'lab-block'}, h('h4', {}, 'Guessed and written'), h('p', {class: 'small quiet'}, `One dot is one prompt. On the line the guess was exact. ${near} of ${q.length} (${pct(near / q.length)}) were within a factor of two. ${r.cutAt1024} answers were cut at 1,024 tokens, so their true length is unknown.`),
      figure({draw: scatter({points: q.map(x => ({name: `${x.id}, ${x.family}`, x: x.predicted, y: x.written, long: x.input >= 400})), x: {label: 'Guessed tokens', format: int}, y: {label: 'Written tokens', format: int}}), table: {caption: 'Guessed and written tokens, worst guesses first', head: ['Prompt', 'Kind of request', n('Guessed'), n('80% range'), n('Written')], rows: () => [...q].sort((a, b) => Math.abs(Math.log(b.predicted / b.written)) - Math.abs(Math.log(a.predicted / a.written))).map(x => [x.id, x.family, int(x.predicted), `${int(x.low)} to ${int(x.high)}`, int(x.written) + (x.cut ? ' or more' : '')])}})),
    h('div', {class: 'lab-block'}, h('h4', {}, 'Where does a good guess come from?'), h('p', {}, 'When an app sets a fitting limit for each kind of answer, that limit alone did better than the model that reads the words. Here the author of the prompts wrote the limits. Real ones may fit less well.'), segmented(Object.entries(LIMITS).map(([value, label]) => ({value, label})), 'equal', paint, 'Answer limit'), view),
    h('p', {class: 'small quiet'}, r.caution));
}
function expected(f) {
  const t = {fifo: RULE.fifo, short: RULE.short, capped: RULE.capped, predicted: RULE.predicted, 'answer limit as the guess': 'The answer limit as the guess, limit 3', 'perfect guess': 'A perfect guess, limit 3'}, p = x => x ? `${percent(x.percent / 100)} (${percent(x.low / 100)} to ${percent(x.high / 100)})` : '–';
  return h('div', {}, h('div', {class: 'row'}, source('simulated'), h('span', {class: 'small quiet'}, 'What the simulator expects. It missed its own criterion of 15% before, so it decides nothing.')),
    ...[['equal', LIMITS.equal], ['app', LIMITS.app]].map(([k, title]) => table(`${title}. Mean time to first text`, ['Rule', n('First text'), n('Long prompts'), n('Longest wait'), n('Against the same rule without a guess')], Object.entries(f.conditions[k]).map(([rule, v]) => [t[rule], ms(v.firstMs), ms(v.longFirstMs), ms(v.worstMs), p(v.firstAgainstCapped)]))));
}
function study(r) {
  const view = h('div', {}), names = {equal: 'Same answer limit for all', app: 'Limit set by the app'}, out = h('div', {});
  const paint = id => { clear(view).append(condition(r, r.conditions.find(c => c.id === id))); };
  const save = kind => () => kind === 'csv' ? download('firsttoken-predicted-work.csv', toCsv(r), 'text/csv') : download('firsttoken-predicted-work.json', JSON.stringify(r, null, 1), 'application/json');
  out.append(h('div', {class: 'row'}, source('real'), h('span', {class: 'small quiet'}, `${int(r.requests)} answers in ${int(r.runs)} runs, ${r.environment.date}, ${r.environment.chip}. Power: ${Object.keys(r.runsByPower).join(' and ')}.`)),
    h('div', {class: 'row pre-tools'}, r.conditions.length > 1 ? segmented(r.conditions.map(c => ({value: c.id, label: names[c.id] ?? c.label})), r.conditions[0].id, paint, 'Answer limit') : null, h('button', {class: 'btn', type: 'button', onclick: save('csv')}, 'Download trials as CSV'), h('button', {class: 'btn', type: 'button', onclick: save('json')}, 'Download everything as JSON')), view,
    h('div', {class: 'lab-block'}, h('h3', {}, 'What this does not show'), h('ul', {class: 'pre-limits'}, h('li', {}, 'One comparison was planned to decide: first text for everybody, predicted work against the same rule without it, with the same answer limit for all. Every other line is additional. With so many lines, some look clear by chance.'), h('li', {}, r.caution), h('li', {}, `${r.conditions[0].trials} trials are few. A small effect would be missed.`), h('li', {}, 'A percentage is the difference divided by the mean of the other rule, and that mean is taken as exact.'), r.problems.map(t => h('li', {}, t)), r.uneven.length ? h('li', {}, `In ${r.uneven.length} ${r.uneven.length === 1 ? 'trial' : 'trials'} the machine wrote more than 25% slower for one rule than for another.`) : null)));
  paint(r.conditions[0].id); return out;
}
function condition(r, c) {
  const main = c.against['predicted against capped'], rows = [['predicted against capped', 'Predicted, against the same rule without it'], ['predicted against fifo', 'Predicted, against arrival order'], ['capped against fifo', 'Without prediction, against arrival order']].map(([k, name]) => ({name, k}));
  const draw = (key, title, note) => h('div', {}, h('h4', {}, title), h('p', {class: 'small quiet'}, note), figure({draw: intervals({rows: rows.map(x => ({name: x.name, value: c.against[x.k][key].difference / 1000, low: c.against[x.k][key].low / 1000, high: c.against[x.k][key].high / 1000})), format: seconds, better: 'down', zero: 'same', label: title}),
    table: {caption: `${title}, mean difference and 95% interval over ${c.trials} trials`, head: ['Comparison', n('Difference'), n('Lowest'), n('Highest'), n('Share')], rows: rows.map(x => { const v = c.against[x.k][key]; return [x.name, seconds(v.difference / 1000), seconds(v.low / 1000), seconds(v.high / 1000), percent(v.share)]; })}}));
  const pairs = h('div', {}), show = b => { const items = winners(c, 'predicted', b), sooner = items.filter(x => x.delta < -250).length, later = items.filter(x => x.delta > 250).length; clear(pairs).append(h('p', {class: 'small quiet'}, `Each request once. ${sooner} of ${items.length} got their first text at least a quarter of a second sooner than under “${RULE[b]}”, and ${later} got it later. Up is sooner.`),
    figure({draw: changes({items}), table: {caption: 'Every request', head: ['Prompt', n('Trial'), n('Prompt tokens'), n('Predicted'), n('Written'), n('Change')], rows: () => [...items].sort((x, y) => x.delta - y.delta).map(x => [x.id, x.trial + 1, int(x.input), int(x.predicted), int(x.served), seconds(x.delta / 1000)])}})); };
  show('capped'); const q = c.requests, near = within(q);
  return h('div', {}, h('p', {class: 'verdict'}, `Predicted work against the same rule without it: ${effect(main.firstMeanMs)}.`),
    h('p', {class: 'quiet'}, `${c.trials} trials with ${c.requestsPerRun} requests each. ${c.pattern === 'burst' ? 'Everybody asks at once.' : `Demand is ${dec(c.load, 1)} times what the machine can do.`}`),
    table('Time to first visible text, mean over trials', ['Rule', n('Everybody'), n('Long prompts'), n('Short prompts'), n('Long answers'), n('Longest wait'), n('All finished after'), n('Finished')], Object.entries(c.rules).map(([k, v]) => [RULE[k] ?? v.label, ms(v.firstMeanMs), ms(v.longFirstMeanMs), ms(v.shortFirstMeanMs), ms(v.longAnswerFirstMeanMs), ms(v.worstMs), ms(v.tookMs), `${v.done} of ${v.requests}`])),
    h('div', {class: 'lab-block'}, h('h3', {}, 'How sure is that?'), h('div', {class: 'multi'}, draw('firstMeanMs', 'First text, everybody', 'Left is sooner. Hollow: the data cannot tell.'), draw('longFirstMeanMs', 'First text, long prompts', 'Prompts of 400 tokens or more.'), draw('worstMs', 'Longest wait in a run', 'The one person who waited most.'))),
    h('div', {class: 'lab-block'}, h('h3', {}, 'Who gained, who paid'), segmented([{value: 'capped', label: 'Against the same rule without it'}, {value: 'fifo', label: 'Against arrival order'}], 'capped', show, 'Compare with'), pairs),
    h('div', {class: 'lab-block'}, h('h3', {}, 'Predicted and written'), h('p', {class: 'quiet'}, `One dot is one request. On the line the guess was exact. ${near} of ${q.length} guesses (${pct(near / q.length)}) were within a factor of two.`),
      figure({draw: scatter({points: q.map(x => ({name: x.id, x: x.predicted, y: x.served, long: x.input >= 400})), x: {label: 'Predicted tokens', format: int}, y: {label: 'Written tokens', format: int}}), table: {caption: 'Predicted and written tokens', head: ['Prompt', n('Predicted'), n('Written')], rows: () => q.map(x => [x.id, int(x.predicted), int(x.served)])}})),
    h('details', {class: 'alt'}, h('summary', {}, 'Every trial'), table('Mean time to first text in each trial', ['Trial', 'Order of the rules', ...Object.keys(c.rules).map(k => n(RULE[k] ?? k)), 'Power'], c.perTrial.map(t => [String(t.trial + 1) + (t.uneven ? ' (uneven)' : ''), t.order.map(k => ({fifo: 'A', short: 'S', capped: 'L', predicted: 'P'})[k] ?? k).join(' '), ...Object.keys(c.rules).map(k => ms(t.rules[k].firstMeanMs)), t.power])), h('p', {class: 'small quiet'}, 'A arrival order, S shortest prompt, L shortest prompt with limit, P predicted work.')));
}
function processes(r) {
  const names = {alone: 'Gateway alone, 4 places', one: 'One worker process, 4 places', two: 'Two worker processes, 2 places each'};
  return h('div', {class: 'lab-block'}, h('h3', {}, 'What does a worker process cost?'), h('div', {class: 'row'}, source('real'), h('span', {class: 'small quiet'}, `${int(r.requests)} answers in ${r.trials} trials`)), h('p', {}, 'One model server with four places in every setup. Nobody has more hardware, so this shows the price of coordination and no scaling.'),
    table('Mean over trials', ['Setup', n('First text'), n('Longest wait'), n('All finished after'), n('Own processor time per request'), n('Own memory')], Object.entries(r.setups).map(([k, v]) => [names[k], ms(v.firstMs), ms(v.worstMs), ms(v.finishAllMs), ms(v.ownCpuMsPerRequest), `${int(v.ownMemoryMB)} MB`])),
    h('ul', {class: 'pre-limits'}, Object.entries(r.comparisons).map(([k, v]) => h('li', {}, `${k[0].toUpperCase()}${k.slice(1)}: first text ${percent(v.firstMs.percent / 100)}, ${v.firstMs.verdict}. Everything finished ${percent(v.finishAllMs.percent / 100)}, ${v.finishAllMs.verdict}.`))));
}
