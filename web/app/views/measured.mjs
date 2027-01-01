// Measured: the stored experiments with a real model. Every sentence that states a result is written by lib/measured.mjs from the numbers.
import {h, clear, segmented, source, announce} from '../lib/dom.mjs';
import {ms, int, dec, pct} from '../lib/format.mjs';
import {api, download} from '../lib/api.mjs';
import {figure, intervals, bands} from '../lib/charts.mjs';
import {pairFigure} from '../components/pairs.mjs';
import {fastest, fairest, gains, effect, machineLimit, chance, simulator, hardwareFindings, machineName, policiesCsv, exampleRows, labelOf, range, signedText, sure, sureFirst} from '../lib/measured.mjs';

const REPORTS = {hardware: 'real-hardware', lowPower: 'real-hardware-low-power', policies: 'real-policies', simulation: 'real-simulation'}, ok = Number.isFinite, low = s => s.charAt(0).toLowerCase() + s.slice(1);
const plural = (n, w) => `${int(n)} ${w}${n === 1 ? '' : 's'}`, para = (list, cls) => list.filter(Boolean).map(t => h('p', {class: cls || null}, t));
const grid = (caption, head, rows, cls = '') => h('div', {class: 'table-scroll', tabindex: 0, role: 'region', 'aria-label': caption}, h('table', {class: 'tt ' + cls}, h('caption', {}, caption), h('thead', {}, h('tr', {}, head.map(c => h('th', {scope: 'col', class: c.n ? 'n' : null}, c.t || c)))), h('tbody', {}, rows.map(r => h('tr', {}, r.map((c, i) => h(i ? 'td' : 'th', {scope: i ? null : 'row', class: head[i].n ? 'n' : null}, c)))))));

export default {mount(root) {
  let alive = true, chosen = null, pair = null; const machine = h('div', {}), results = h('div', {}, h('div', {class: 'wrap section'}, h('div', {class: 'skeleton meas-wait'}))), hardware = h('div', {});
  root.append(h('section', {class: 'wrap live-head'}, h('div', {}, h('h1', {}, 'Measured'), source('real')), h('p', {class: 'lede'}, 'Stored measurements of a real language model answering real prompts. These are the clocks, not a simulation. They hold for this model on this machine.')), machine, results, hardware);

  async function read(id) { try { const r = await api.get('/v1/research/' + id); return r && typeof r === 'object' ? {report: r} : {broken: true}; } catch (e) { return e.status === 404 ? {missing: true} : {error: e}; } }
  async function load() {
    const [hw, lp, pol, sim] = await Promise.all([read(REPORTS.hardware), read(REPORTS.lowPower), read(REPORTS.policies), read(REPORTS.simulation)]); if (!alive) return;
    const offline = [hw, lp, pol, sim].find(x => x.error); clear(machine); clear(results); clear(hardware);
    if (offline) { results.append(h('div', {class: 'wrap section'}, h('div', {class: 'empty'}, h('h2', {}, 'The results could not be read'), h('p', {}, offline.error.message), h('button', {type: 'button', class: 'btn', onclick: load}, 'Try again')))); return; }
    const env = pol.report?.environment || hw.report?.environment || lp.report?.environment; if (env) { const m = machineName(env); machine.append(h('div', {class: 'wrap'}, h('dl', {class: 'real-facts'}, [['Model', m.model], ['Machine', m.machine], ['Measured with', m.rest || 'not recorded']].map(([k, v]) => h('div', {}, h('dt', {class: 'label'}, k), h('dd', {}, v)))))); }
    safely(results, () => pol.report?.conditions?.length ? comparison(pol.report, sim, hw.report) : results.append(h('section', {class: 'wrap section'}, h('p', {class: 'lede'}, pol.report ? 'The comparison of the rules holds no finished trial yet.' : 'The comparison of the rules has not been stored yet. It appears here when that experiment is done.'))));
    // The two are kept apart: they differ in the power setting, so one is not a repeat of the other.
    const alone = (r, title, say) => h('section', {class: 'wrap section'}, h('div', {class: 'head'}, h('h2', {}, title), h('div', {}, source('real')), h('p', {class: 'quiet'}, say)), machineRows(r));
    safely(hardware, () => { hardware.append(hw.report ? alone(hw.report, 'The machine by itself', 'Measured directly at the model server, without the queue in front of it.') : h('section', {class: 'wrap section'}, h('p', {class: 'lede'}, 'The speed of the machine by itself, at normal power, has not been stored yet.')));
      if (lp.report) hardware.append(alone(lp.report, 'The machine in Low Power Mode', 'Measured directly at the model server while macOS held the machine back to save the battery. Do not compare it with the rules above unless they ran in the same mode.')); });
  }
  // A report with an unexpected shape must not take the rest of the page with it.
  function safely(box, fn) { try { fn(); } catch (e) { console.error(e); clear(box).append(h('div', {class: 'wrap section'}, h('p', {}, 'This report has a shape that the page does not know, so it cannot be drawn. The full file is in research/results.'))); } }

  function comparison(report, sim, hw) {
    const cs = report.conditions, box = h('div', {}); chosen = cs.find(c => c.id === chosen?.id) || cs.reduce((a, b) => (b.load ?? 0) > (a.load ?? 0) ? b : a);
    const draw = c => { chosen = c; pair = null; safely(box, () => clear(box).append(...questions(report, c, sim, hw))); };
    results.append(h('div', {class: 'wrap meas-pick'}, h('p', {class: 'label'}, cs.length > 1 ? 'How busy it was' : 'Condition'), cs.length > 1 ? segmented(cs.map(c => ({value: c.id, label: c.label})), chosen.id, id => { draw(cs.find(c => c.id === id)); announce(fastest(chosen).title); }, 'How busy it was') : h('p', {}, h('b', {}, chosen.label))), box);
    draw(chosen);
  }

  // One question, its answer as a title, the reasons, and the numbers behind them.
  const ask = (question, {title, text = []}, evidence, {wide = false, after = null} = {}) => h('section', {class: 'wrap section meas-q' + (wide ? ' is-wide' : '')}, h('div', {class: 'stack'}, h('p', {class: 'meas-ask'}, question), h('h2', {}, title), ...para(text), after), evidence ? h('div', {class: 'meas-ev'}, evidence) : null);

  function questions(report, c, sim, hw) {
    const p = c.policies, first = fastest(c), names = first.order || Object.keys(p), rival = names.find(n => n !== 'fifo') || names[0], all = Object.keys(p), max = Math.max(...names.map(n => p[n].firstMeanMs)), against = n => c.versusFifo?.[n]?.firstMeanMs;
    const said = n => n === 'fifo' ? 'the reference' : ({less: 'clearly faster', more: 'clearly slower', none: 'no clear difference', untested: 'not tested'})[sureFirst(c, n)];
    const setup = h('p', {class: 'small quiet'}, `${plural(c.trials, 'trial')} of ${plural(c.requestsPerRun, 'request')}, ${plural(report.workers ?? 1, 'request')} at the model at the same time. `, source('real'));
    const bars = h('ul', {class: 'meas-bars', 'aria-label': 'Average time to the first word, fastest rule first'}, names.map(n => h('li', {}, h('span', {}, h('b', {}, labelOf(c, n)), h('small', {}, said(n))), h('div', {'aria-hidden': 'true'}, h('i', {class: n === first.best ? 'is-best' : null, style: {width: (100 * p[n].firstMeanMs / max).toFixed(1) + '%'}})), h('b', {class: 'n'}, ms(p[n].firstMeanMs)))));
    const fair = grid('How evenly the delay was shared', ['Rule', {t: 'Evenness, 1 is best', n: true}, {t: 'Longest wait, average of the trials', n: true}, {t: 'Passed by at most', n: true}], [...all].sort((a, b) => (p[b].jain ?? 0) - (p[a].jain ?? 0)).map(n => [labelOf(c, n), ok(p[n].jain) ? dec(p[n].jain, 2) : '–', ms(p[n].worstMs), int(p[n].maxPassed)]));
    const eff = effect(report, c), hwTable = hw?.together?.byLevel?.length > 1 ? grid('The machine with more requests at once, measured apart from the queue', ['At once', {t: 'Tokens written per second', n: true}, {t: 'First word after', n: true}, {t: 'Graphics processor', n: true}], hw.together.byLevel.map(x => [int(x.inFlight), dec(x.answerTokensPerSecond), ms(x.firstTextMs), ok(x.gpuPercent) ? int(x.gpuPercent) + '%' : '–'])) : null;
    const luck = chance(c), s = sim.report && simulator(sim.report), sc = sim.report?.conditions?.find(x => x.id === c.id);
    return [
      ask('Which rule was fastest?', first, [bars, h('p', {class: 'small quiet'}, 'Average time until the first word. Shorter is better.')], {after: setup}),
      ask('Which rule was fairest?', fairest(c), fair),
      ask('Who gained and who lost?', gains(c, rival, report.longPromptTokens), example(report, c, rival), {wide: true}),
      ask('How much did the rule matter?', eff, eff.loads ? loadChart(eff.loads, all, first.best) : byCondition(report.conditions)),
      ask('Was the machine the limit?', machineLimit(c, hw), hwTable),
      ask('Is the difference larger than chance?', luck, luck.rules?.length ? chanceChart(c, luck.rules, report) : null),
      ask('Did the simulator get it right?', s || {title: sim.report ? 'The stored simulation cannot be compared' : 'The simulation of these runs has not been stored yet'}, sc ? simTable(sc) : null),
      everything(report, c, all)];
  }
  function example(report, c, rival) {
    const runs = Object.keys(c.example?.runs || {}); if (runs.length < 2) return h('p', {class: 'quiet'}, 'This report holds no example run.');
    pair ||= {a: runs.includes('fifo') ? 'fifo' : runs[0], b: runs.includes(rival) && rival !== 'fifo' ? rival : runs.find(n => n !== 'fifo')}; const box = h('div', {});
    const draw = () => { const l = n => labelOf(c, n); clear(box).append(pairFigure({rows: exampleRows(c, pair.a, pair.b), a: {letter: 'A', label: l(pair.a)}, b: {letter: 'B', label: pair.a === pair.b ? l(pair.b) + ', the same run' : l(pair.b)}, caption: `Trial ${int((c.example.trial ?? 0) + 1)} of ${int(c.trials)}${c.example.note ? `, ${c.example.note}` : ''}. The same prompts arrived at the same moments under both rules.`})); };
    const pick = (k, label) => h('label', {class: 'field'}, h('span', {}, label), h('select', {onchange: e => { pair[k] = e.target.value; draw(); announce(`${labelOf(c, pair.a)} and ${labelOf(c, pair.b)}`); }}, runs.map(n => h('option', {value: n, selected: n === pair[k]}, labelOf(c, n))))); draw();
    return h('div', {class: 'stack'}, h('div', {class: 'row'}, pick('a', 'Rule A, upper strips'), pick('b', 'Rule B, lower strips')), box);
  }
  const anyLabel = (cs, n) => labelOf(cs.find(x => x.policies[n]) || cs[0], n); // a condition may have run only some of the rules
  const secs = v => dec(v / 1000) + ' s', loadHead = x => ok(x.load) ? `${pct(x.load)} load` : x.label;
  function loadChart(loads, all, best) {
    const rules = all.filter(n => loads.some(x => ok(x.policies[n]?.firstMeanMs))), tone = n => n === 'fifo' ? 'base' : n === best ? 'focus' : 'one';
    return figure({draw: bands({series: rules.map(n => ({name: anyLabel(loads, n), tone: tone(n), points: loads.map(x => ({x: x.load * 100, y: x.policies[n]?.firstMeanMs}))})), x: {label: 'Load, 100% means as much work as the machine can finish', unit: 'load', format: v => int(v) + '%'}, y: {label: 'Average time to the first word', format: secs, min: 0}, label: 'Average time to the first word under each rule as it gets busier'}), caption: 'Average time to the first word as it gets busier. Lower is better.',
      table: {caption: 'Average time to the first word', head: ['Rule', ...loads.map(x => ({t: loadHead(x), n: true}))], rows: rules.map(n => [anyLabel(loads, n), ...loads.map(x => ms(x.policies[n]?.firstMeanMs))])}});
  }
  const byCondition = cs => cs.length < 2 ? null : grid('Average time to the first word', ['Rule', ...cs.map(x => ({t: x.label, n: true}))], [...new Set(cs.flatMap(x => Object.keys(x.policies)))].map(n => [anyLabel(cs, n), ...cs.map(x => ms(x.policies[n]?.firstMeanMs))]));
  function chanceChart(c, rules, report) {
    const VIEWS = [['firstMeanMs', 'All prompts', 'down'], ['longFirstMeanMs', 'Long prompts', 'down'], ['shortFirstMeanMs', 'Short prompts', 'down'], ['onTimeRate', 'On time', 'up']].filter(([k]) => rules.some(n => ok(c.versusFifo[n]?.[k]?.low))); if (!VIEWS.length) return null;
    const box = h('div', {}), draw = key => {
      const [, name, better] = VIEWS.find(v => v[0] === key), rate = key === 'onTimeRate', k = rate ? 100 : .001, f = v => `${v > 0 ? '+' : v < 0 ? '−' : ''}${rate ? dec(Math.abs(v)) + ' points' : dec(Math.abs(v), Math.abs(v) < 1 ? 2 : 1) + ' s'}`, g = rate ? v => signedText(v, x => dec(100 * x) + ' points') : v => signedText(v), of = n => c.versusFifo[n]?.[key], shown = rules.filter(n => ok(of(n)?.low)); // k turns ms into seconds and shares into points
      clear(box).append(figure({draw: intervals({rows: shown.map(n => ({name: labelOf(c, n), value: of(n).difference * k, low: of(n).low * k, high: of(n).high * k})), format: f, better, zero: 'arrival order', label: `${name}: change against arrival order with 95% intervals`}),
        caption: rate ? `Requests with a first word within ${ms(report.goalMs)}, against arrival order. Right is better. A hollow dot means no clear difference.` : 'Time to the first word against arrival order. Left is sooner. A hollow dot means no clear difference.',
        table: {caption: `${name}, against arrival order`, head: ['Rule', {t: 'Difference', n: true}, {t: '95% interval', n: true}, 'What it says'], rows: shown.map(n => [labelOf(c, n), g(of(n).difference), `${g(of(n).low)} to ${g(of(n).high)}`, ({less: rate ? 'clearly fewer' : 'clearly sooner', more: rate ? 'clearly more' : 'clearly later', none: 'no clear difference'})[key === 'firstMeanMs' ? sureFirst(c, n) : sure(of(n))]])}}));
    }; draw(VIEWS[0][0]);
    return h('div', {class: 'stack'}, VIEWS.length > 1 ? h('div', {}, segmented(VIEWS.map(([value, label]) => ({value, label})), VIEWS[0][0], draw, 'Which requests')) : null, box);
  }
  function simTable(sc) {
    const place = (rank, n) => { const i = (rank || []).indexOf(n); return i < 0 ? '–' : int(i + 1); }, order = sc.rankMeasured?.length ? sc.rankMeasured : Object.keys(sc.policies || {}), name = n => labelOf({policies: chosen.policies}, n);
    return h('div', {class: 'stack'}, h('div', {class: 'row'}, source('real'), source('simulated')), grid('Average time to the first word, measured and calculated', ['Rule', {t: 'Measured', n: true}, {t: 'Simulated', n: true}, {t: 'Off by', n: true}, {t: 'Place, measured', n: true}, {t: 'Place, simulated', n: true}], order.filter(n => sc.policies?.[n]).map(n => { const x = sc.policies[n]; return [name(n), ms(x.measuredFirstMs), ms(x.simulatedFirstMs), signedText(x.simulatedFirstMs - x.measuredFirstMs), place(sc.rankMeasured, n), place(sc.rankSimulated, n)]; })));
  }
  function everything(report, c, all) {
    const p = c.policies, pace = Object.values(report.drift?.byPolicy || {}).filter(ok), a = report.sameAnswers, bad = report.problems || [], save = (kind, text, type) => download(`firsttoken-real-policies.${kind}`, text, type);
    return h('section', {class: 'wrap section'}, h('div', {class: 'head'}, h('h2', {}, 'All the numbers'), h('p', {class: 'quiet'}, `${c.label}. ${plural(c.trials, 'trial')} of ${plural(c.requestsPerRun, 'request')} for every rule.`)),
      grid('Every rule. Times are averages over the trials', ['Rule', {t: 'Finished', n: true}, {t: 'First word', n: true}, {t: 'Middle', n: true}, {t: 'Slowest 1 in 10', n: true}, {t: 'Long prompts', n: true}, {t: 'Short prompts', n: true}, {t: 'Whole answer', n: true}, {t: `On time, ${ms(report.goalMs)}`, n: true}, {t: 'Against arrival order', n: true}],
        all.map(n => [labelOf(c, n), `${int(p[n].done)} of ${int(p[n].requests)}`, ms(p[n].firstMeanMs), ms(p[n].firstMedianMs), ms(p[n].firstP90Ms), ms(p[n].longFirstMeanMs), ms(p[n].shortFirstMeanMs), ms(p[n].totalMeanMs), pct(p[n].onTimeRate), n === 'fifo' ? 'the reference' : range(c.versusFifo?.[n]?.firstMeanMs)]), 'meas-all'),
      h('div', {class: 'stack meas-foot'}, ok(a?.share) ? h('p', {class: 'small quiet'}, `${pct(a.share)} of the answers were identical to the ones under arrival order. ${a.note || ''}`) : null, (u => u ? h('p', {class: 'small quiet'}, u.length ? `In ${plural(u.length, 'trial')} of all conditions the machine wrote more than 25 percent slower for one rule than for another. A conclusion that changes without them counts as not clear.` : 'In no trial did the machine write more than 25 percent slower for one rule than for another.') : null)(report.sensitivity?.uneven), pace.length > 1 ? h('p', {class: 'small quiet'}, `A written token took ${ms(Math.min(...pace))} to ${ms(Math.max(...pace))}, depending on the rule. Pauses while other prompts are read count too, so small differences are expected.`) : null, bad.length ? h('div', {class: 'note', dataset: {kind: 'wait'}}, h('p', {}, h('b', {}, `The check of these runs found ${plural(bad.length, 'problem')}.`)), h('p', {class: 'small'}, bad.slice(0, 5).map(t => String(t).replace(/\.$/, '') + '.').join(' ') + (bad.length > 5 ? ' The rest is in the JSON file.' : ''))) : null,
        h('div', {class: 'row'}, h('button', {type: 'button', class: 'btn', onclick: () => save('json', JSON.stringify(report, null, 1), 'application/json')}, 'Download JSON'), h('button', {type: 'button', class: 'btn', onclick: () => save('csv', policiesCsv(report), 'text/csv')}, 'Download CSV'), h('p', {class: 'small quiet'}, 'The files hold every condition. The JSON file also holds the example runs.'))));
  }
  const machineRows = report => { const list = hardwareFindings(report); return list.length ? h('div', {class: 'truth meas-hw'}, list.map(f => h('div', {class: 'meas-row'}, h('p', {class: 'meas-ask'}, f.question), h('h3', {}, f.title), h('div', {class: 'small quiet'}, para(f.text))))) : h('p', {}, 'The report is there, but holds no finished part yet.'); };
  load();
  return () => { alive = false; };
}};
