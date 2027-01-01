// Turns the reports of the real-model experiments into findings. A title is always written from the numbers, never by hand, so it has
// to stay true when the result is not what anybody hoped for. Pure functions, no page access.
import {ms, int, dec, pct} from './format.mjs';

const ok = Number.isFinite, num = v => ok(v) ? v : null, low = s => s.charAt(0).toLowerCase() + s.slice(1), FIFO = 'fifo';
export const join = a => a.length > 1 ? a.slice(0, -1).join(', ') + ' and ' + a.at(-1) : a[0] || '';
const plural = (n, w) => `${int(n)} ${w}${n === 1 ? '' : 's'}`;
export const labelOf = (c, name) => c.policies?.[name]?.label || name;
const mid = (c, name) => low(labelOf(c, name)); // inside a sentence
const names = c => Object.keys(c.policies || {});
const sorted = (c, key, dir = 1) => names(c).filter(n => ok(c.policies[n][key])).sort((a, b) => dir * (c.policies[a][key] - c.policies[b][key]));

// What a 95% interval allows to say: 'less', 'more', 'none' (it crosses or touches zero) or 'untested' (there is no interval).
export function sure(v) {
  if (!v || !ok(v.low) || !ok(v.high)) return 'untested';
  return v.low > 0 ? 'more' : v.high < 0 ? 'less' : 'none';
}
const versus = (c, name, key) => c.versusFifo?.[name]?.[key];
// The time to the first word is the measure of the study. If its conclusion changes once the trials are left out in which the machine was much
// slower for one rule than for another, the protocol calls it undecided, whatever the interval over all trials says.
export const sureFirst = (c, name) => { const s = sure(versus(c, name, 'firstMeanMs')); return c.versusFifo?.[name]?.conclusion === 'undecided' && s !== 'untested' ? 'none' : s; };
const UNSURE = {none: 'no clear difference', untested: 'a difference that this run cannot test'};
export const range = (v, f = ms) => ok(v?.low) && ok(v?.high) ? `${signedText(v.low, f)} to ${signedText(v.high, f)}` : 'no interval';
export const signedText = (v, f = ms) => !ok(v) ? '–' : (v > 0 ? '+' : v < 0 ? '−' : '') + f(Math.abs(v));

/* ---------- the seven questions ---------- */

export function fastest(c) {
  const order = sorted(c, 'firstMeanMs'), [best, second] = order, p = c.policies, text = [];
  if (!best) return {title: 'No request showed a first word, so no rule can be called fastest', text};
  const mean = n => ms(p[n].firstMeanMs), base = p[FIFO] && ok(p[FIFO].firstMeanMs) ? FIFO : null, close = p[best].perTrialFirstMeanMs, other = second && p[second].perTrialFirstMeanMs;
  let title;
  if (order.length === 1) title = `Only ${mid(c, best)} was measured`;
  else if (!base) title = `${labelOf(c, best)} had the lowest average, but there is no arrival order to compare it with`;
  else if (best === base) { const slower = order.filter(n => n !== base && sureFirst(c, n) === 'more'); title = slower.length === order.length - 1 ? 'Arrival order was the fastest. Every other rule was clearly slower' : 'No rule was faster than arrival order'; }
  else { const v = versus(c, best, 'firstMeanMs'), s = sureFirst(c, best); title = s === 'less' ? `${labelOf(c, best)} was fastest: the first word came ${ms(Math.abs(v.difference))} sooner than in arrival order` : 'No rule was clearly faster than arrival order'; if (s !== 'less') text.push(`${labelOf(c, best)} had the lowest average, but there is ${UNSURE[s] || UNSURE.none} from arrival order.`); }
  text.push(`On average the first word came after ${mean(best)} with ${mid(c, best)}` + (base && best !== base ? `, and after ${mean(base)} in arrival order.` : second ? `, and after ${mean(second)} with ${mid(c, second)}, the next best.` : '.'));
  if (second && close?.length > 1 && close.length === other?.length) { const wins = close.filter((v, i) => v < other[i]).length; text.push(`It was ahead of the next best rule, ${mid(c, second)}, in ${wins} of ${close.length} trials.`); }
  const lost = names(c).filter(n => p[n].done < p[n].requests); if (lost.length) text.push(`Some requests did not finish: ${join(lost.map(n => `${int(p[n].requests - p[n].done)} of ${int(p[n].requests)} with ${mid(c, n)}`))}. A request without a first word is missing from the averages.`);
  return {title, text, best, order};
}

export function fairest(c) {
  const p = c.policies, order = sorted(c, 'jain', -1), worst = sorted(c, 'worstMs'), text = [], w = worst[0];
  const wait = w && `The longest wait for a first word was shortest with ${mid(c, w)}: ${ms(p[w].worstMs)}${worst.length > 1 ? `, against ${ms(p[worst.at(-1)].worstMs)} with ${mid(c, worst.at(-1))}` : ''}.`;
  if (!order.length) return w ? {title: `${labelOf(c, w)} kept the longest wait shortest`, text: [wait, 'This report holds no measure of how evenly the delay was shared.'], best: w} : {title: 'This report does not say how fair the rules were', text};
  const [best, second] = order, against = best === FIFO ? second : p[FIFO] && FIFO, v = against && versus(c, best === FIFO ? second : best, 'jain'), s = best === FIFO ? {more: 'less', less: 'more'}[sure(v)] || sure(v) : sure(v);
  let title = !against ? `${labelOf(c, best)} shared the delay most evenly` : s === 'more' ? `${labelOf(c, best)} was the fairest, clearly more even than ${mid(c, against)}` : `${labelOf(c, best)} was the most even, but not clearly more than ${mid(c, against)}`;
  if (w && w !== best) title += `. The longest wait was shortest with ${mid(c, w)}`;
  text.push('Even means that everybody is slowed down by the same factor, compared with having the machine alone. 1 is perfectly even.', `${labelOf(c, best)} reached ${dec(p[best].jain, 2)}` + (order.length > 1 ? `, the lowest was ${dec(p[order.at(-1)].jain, 2)} with ${mid(c, order.at(-1))}.` : '.'));
  if (wait) text.push(wait + (w === best ? ' Both measures point to the same rule.' : ' So the answer depends on what you call fair.'));
  const most = sorted(c, 'maxPassed', -1)[0]; if (most && p[most].maxPassed > 0) text.push(`With ${mid(c, most)} one request was passed by ${plural(p[most].maxPassed, 'later request')}.`);
  return {title, text, best};
}

export function gains(c, name, longFrom = null) {
  const v = c.versusFifo?.[name]; if (!v) return {title: 'There is no arrival order to compare with', text: []};
  const size = (who, x) => ({less: `${who} got their first word ${ms(Math.abs(x?.difference))} sooner`, more: `${who} got their first word ${ms(Math.abs(x?.difference))} later`, none: `for ${low(who)} there was no clear difference`, untested: `for ${low(who)} there is too little data to tell`})[sure(x)];
  const s = size('Short prompts', v.shortFirstMeanMs), l = size('Long prompts', v.longFirstMeanMs), up = t => t.charAt(0).toUpperCase() + t.slice(1), same = ok(v.same) ? v.same : null;
  const title = v.better || v.worse ? `With ${mid(c, name)}, ${int(v.better)} requests got their first word sooner and ${int(v.worse)} later` : `With ${mid(c, name)}, nobody clearly gained and nobody lost`;
  return {title, text: [`Compared with arrival order, over all ${plural(c.trials, 'trial')}.` + (same ? ` For ${plural(same, 'request')} it made less than 50 ms of difference.` : ''), `On average ${low(s)}. ${up(l)}.${ok(longFrom) ? ` Long means ${int(longFrom)} tokens or more.` : ''}`]};
}

export function effect(report, c) {
  const cs = report.conditions || [], p = c.policies, order = sorted(c, 'firstMeanMs'), best = order[0], worst = order.at(-1), text = [];
  if (order.length < 2) return {title: 'One rule alone cannot show how much the rule matters', text};
  const spread = p[worst].firstMeanMs - p[best].firstMeanMs, proven = order.filter(n => n !== FIFO && ['less', 'more'].includes(sureFirst(c, n))), cut = Math.max(0, ...proven.map(n => Math.abs(p[n].firstMeanMs - p[FIFO].firstMeanMs) / p[FIFO].firstMeanMs)); // only differences from arrival order that are clear
  const clear = cs.map(x => ({c: x, n: names(x).filter(n => ['less', 'more'].includes(sureFirst(x, n)))})), some = clear.filter(x => x.n.length);
  const title = !some.length ? 'The rule made no clear difference to the average' : some.some(x => x.c === c) ? `The rule changed the average time to a first word by up to ${pct(cut)}` : `The rule made no clear difference here, but it did ${some.length === 1 ? 'under ' + low(some[0].c.label) : `under ${some.length} other conditions`}`;
  text.push(`The best average was ${ms(p[best].firstMeanMs)} with ${mid(c, best)}, the worst ${ms(p[worst].firstMeanMs)} with ${mid(c, worst)}.`);
  const loads = cs.filter(x => ok(x.load) && ok(x.policies[FIFO]?.firstMeanMs)).sort((a, b) => a.load - b.load);
  if (loads.length > 1) { const a = loads[0], b = loads.at(-1), d = b.policies[FIFO].firstMeanMs - a.policies[FIFO].firstMeanMs; text.push(`For comparison: in arrival order, going from ${pct(a.load)} to ${pct(b.load)} load changed the average from ${ms(a.policies[FIFO].firstMeanMs)} to ${ms(b.policies[FIFO].firstMeanMs)}. ${Math.abs(d) > spread ? 'How busy it was mattered more than the rule.' : 'The rule mattered more than how busy it was.'}`); }
  return {title, text, loads: loads.length > 1 ? loads : null};
}

export function machineLimit(c, hardware) {
  const p = c.policies, took = names(c).map(n => p[n].tookMs).filter(ok), lo = Math.min(...took), hi = Math.max(...took), m = c.machine || {}, text = [], burst = c.pattern === 'burst' || !ok(c.load);
  const title = burst ? 'Yes. The requests came almost together, so they had to share one machine' : c.load >= 1 ? 'Yes. Work arrived faster than the machine could finish it' : c.load >= .85 ? 'Nearly. Work arrived almost as fast as the machine could finish it' : `Not all the time. Work arrived at ${pct(c.load)} of what the machine can finish`;
  if (!burst && c.load < 1) text.push('Waiting still happens below 100 percent, because requests do not arrive evenly.');
  if (ok(m.gpuPercent)) text.push(`The graphics processor was busy ${int(m.gpuPercent)}% of the time${ok(m.cpuCores) ? `, and the model used ${dec(m.cpuCores)} processor cores` : ''}.`);
  if (took.length > 1) text.push(hi / lo < 1.05 ? `Every rule needed about the same time for all the work, ${ms(lo) === ms(hi) ? 'about ' + ms(lo) : `${ms(lo)} to ${ms(hi)}`}. A rule changes the order, not the speed.` : `The rules needed between ${ms(lo)} and ${ms(hi)} for the same requests.`);
  const t = hardware?.together?.byLevel, a = t?.[0], b = t?.at(-1); if (a && b && a !== b && a.answerTokensPerSecond) text.push(`Measured apart from this: with ${b.inFlight} requests at once instead of ${a.inFlight}, the machine wrote ${dec(b.answerTokensPerSecond / a.answerTokensPerSecond)} times as many tokens per second.`);
  if (ok(m.memoryFreeMinPercent)) text.push(`At the tightest moment ${int(m.memoryFreeMinPercent)}% of the memory was free.`);
  return {title, text};
}

export function chance(c) {
  const rules = names(c).filter(n => n !== FIFO && versus(c, n, 'firstMeanMs')), by = k => rules.filter(n => sureFirst(c, n) === k), f = by('less'), s = by('more'), n = by('none'), small = n.filter(x => c.versusFifo[x].verdict === 'no difference that matters'), u = by('untested'), of = a => join(a.map(x => mid(c, x)));
  if (!rules.length) return {title: 'There is nothing to compare', text: []};
  if (u.length === rules.length) return {title: 'One trial cannot tell a real difference from chance', text: ['The runs have to be repeated before anything can be said about chance.'], rules};
  const up = t => t.charAt(0).toUpperCase() + t.slice(1), were = a => a.length > 1 ? 'were' : 'was', parts = [f.length && `${of(f)} ${were(f)} faster than arrival order by more than chance`, s.length && `${of(s)} ${were(s)} slower by more than chance`].filter(Boolean);
  const title = parts.length ? up(parts.join(', and ')) : 'No. For no rule is the difference larger than chance';
  return {title, rules, text: [n.length ? `${up(of(n))}: no clear difference, because the interval includes zero.` : '', small.length ? `For ${of(small)} the whole interval is within 10 percent of the average, so any difference is too small to matter.` : '', `Every rule got the same prompts at the same moments, in ${plural(c.trials, 'trial')}. The lines are 95% intervals over the trials.${c.trials < 5 ? ' That is few, so the intervals are wide.' : ''}`, rules.length > 2 ? 'Only shortest prompt against arrival order, under the two heavier loads, was named as a test before the runs. The other lines describe what happened, and with this many a clear difference can now and then appear by luck.' : ''].filter(Boolean)};
}

export function simulator(sim) {
  const cs = (sim?.conditions || []).filter(c => c.rankMeasured?.length && c.rankSimulated?.length); if (!cs.length) return null;
  const all = cs.filter(c => c.rankMeasured.join() === c.rankSimulated.join()).length, win = cs.filter(c => c.rankMeasured[0] === c.rankSimulated[0]).length, n = cs.length, inAll = n === 1 ? '' : ` in all ${n} conditions`;
  const title = all === n ? `Yes. It put the rules in the measured order${inAll}` : win === n ? `Mostly. It named the right winner${inAll}, but not the right order of the others` : win ? `Only in part. It named the right winner in ${win} of ${n} conditions` : `No. It named the wrong winner${inAll}`;
  const pairs = cs.flatMap(c => Object.values(c.policies || {})).filter(p => ok(p.measuredFirstMs) && ok(p.simulatedFirstMs)), avg = f => pairs.reduce((s, p) => s + f(p), 0) / pairs.length, bias = pairs.length ? avg(p => p.simulatedFirstMs - p.measuredFirstMs) : null, real = pairs.length ? avg(p => p.measuredFirstMs) : null, e = num(sim.errors?.meanAbsoluteMs), text = [];
  if (e !== null) text.push(`For a single request its time to a first word was off by ${ms(e)} on average.`);
  if (ok(sim.errors?.sameOrderShare)) text.push(`${pct(sim.errors.sameOrderShare)} of the requests were served in the same place as in reality.`);
  if (bias !== null) text.push(Math.abs(bias) < real * .02 ? 'Over all rules together its averages were neither too fast nor too slow.' : `Its averages were ${ms(Math.abs(bias))} too ${bias < 0 ? 'short' : 'long'}, where the measured average is ${ms(real)}.`);
  const k = sim.criterion; if (k) text.push(`${k.met ? 'It passed' : 'It failed'} the test that was set before measuring: every average within 15 percent, and the right order wherever the difference is clear. Its worst average was ${int(Math.abs(k.largestErrorPercent.percent))}% off, and ${int(k.clearPairsInTheRightOrder)} of ${int(k.clearPairs)} clear differences had the right direction.`);
  if (sim.note) text.push(sim.note);
  return {title, text};
}

/* ---------- the machine by itself ---------- */

export function hardwareFindings(h) {
  const out = [], add = (question, title, text) => out.push({question, title, text}), rate = v => `${int(v)} tokens per second`;
  const r = h.reading?.fit, w = h.writing?.bySize?.filter(x => ok(x.tokensPerSecond));
  if (ok(r?.tokensPerSecond) || w?.length) { const slow = w && Math.min(...w.map(x => x.tokensPerSecond)), fast = w && Math.max(...w.map(x => x.tokensPerSecond)), ratio = w?.length && ok(r?.tokensPerSecond) ? r.tokensPerSecond / fast : null;
    add('How fast is it?', [r && ok(r.tokensPerSecond) && `It reads ${rate(r.tokensPerSecond)}`, w?.length && `${r ? '' : 'It '}writes ${Math.round(slow) === Math.round(fast) ? rate(fast) : `${int(slow)} to ${rate(fast)}`}`].filter(Boolean).join(' and '), [ratio ? `Writing one token takes as long as reading about ${int(ratio)}. ${ratio > 1.5 ? 'So the length of the answer matters more than the length of the prompt, token for token.' : ''}`.trim() : '', ok(r?.overheadMs) ? `Every request also costs about ${ms(Math.max(0, r.overheadMs))} before reading starts.` : ''].filter(Boolean)); }
  const t = h.together?.byLevel; if (t?.length > 1) { const a = t[0], b = t.at(-1), g = b.answerTokensPerSecond / a.answerTokensPerSecond, d = b.gapPerTokenMs / a.gapPerTokenMs;
    add('Does it help to run several at once?', g > 1.1 ? `${b.inFlight} at once wrote ${dec(g)} times as much per second as ${a.inFlight === 1 ? 'one' : int(a.inFlight)} at a time` : `No. ${b.inFlight} at once wrote no more per second than ${a.inFlight === 1 ? 'one' : int(a.inFlight)} at a time`, [`From ${dec(a.answerTokensPerSecond)} to ${dec(b.answerTokensPerSecond)} tokens per second. ${ok(d) ? `Each single answer then came ${d > 1.05 ? `${dec(d)} times slower` : 'no slower'}.` : ''}`.trim(), ok(b.gpuPercent) ? `The graphics processor was ${int(b.gpuPercent)}% busy.` : ''].filter(Boolean)); }
  const q = h.hiddenQueue; if (q) add('Is there a second queue behind ours?', q.deferred > 0 ? 'Yes. The model server lets requests wait too, where no rule of ours applies' : q.deferred === 0 ? 'None was seen in this test' : 'The model server did not say', [`${q.note ? q.note[0].toUpperCase() + q.note.slice(1) + ': ' : ''}${ok(q.processing) ? `${int(q.processing)} were served and ${int(q.deferred)} waited inside it. ` : ''}The first words came after ${join((q.firstTextMs || []).map(v => ms(v)))}.`, q.deferred > 0 ? 'That is why the gateway never sends it more requests than it can serve at once.' : ''].filter(Boolean));
  const c = h.prefixCache; if (c?.on?.length > 1 && c.off?.length > 1) { const on = c.on.at(-1), off = c.off.at(-1), g = off.firstTextMs / on.firstTextMs; add('Does it remember a prompt it has just read?', on.fromCache > 0 && g > 1.1 ? `Yes, if allowed. The same prompt again then answers ${g >= 10 ? int(g) : dec(g)} times sooner` : 'It brought no clear gain in this test', [`The first word came after ${ms(on.firstTextMs)} with memory and ${ms(off.firstTextMs)} without.`, 'It is switched off in the experiments, so that a request costs the same whatever ran before it.']); }
  const s = h.steady, sr = s?.writeRatePerRequest?.filter(ok); if (sr?.length > 1) { const ch = sr.at(-1) / sr[0] - 1; add('Does it slow down when it works for long?', Math.abs(ch) < .05 ? `It was as fast at the end of ${int(s.seconds)} seconds as at the start` : `It wrote ${pct(Math.abs(ch))} ${ch < 0 ? 'slower' : 'faster'} at the end of ${int(s.seconds)} seconds than at the start`, [`Tokens written per second for each request, in ${int(sr.length)} equal parts of the time: ${join(sr.map(v => dec(v)))}.`, `${plural(s.requests, 'request')} without a pause, one run. ${Math.max(...sr) / Math.min(...sr) > 1.1 ? 'The speed also went up and down on the way, so one run cannot say what a longer one would do.' : ''}`.trim()]); }
  const l = h.coldStart?.runs?.filter(x => ok(x.loadMs)); if (l?.length) { const by = k => { const a = l.map(x => x[k]).filter(ok).sort((x, y) => x - y); return a[a.length >> 1]; }; add('How long does a start take?', `The model is ready after ${ms(by('loadMs'))}`, [`The first request then took ${ms(by('firstRequestMs'))} to its first word, the second ${ms(by('secondRequestMs'))}. Middle value of ${plural(l.length, 'start')}.`, h.coldStart.note || ''].filter(Boolean)); }
  return out;
}

/* ---------- names and downloads ---------- */

export function machineName(e) {
  if (!e) return {machine: 'machine not recorded', model: 'model not recorded', rest: ''};
  return {machine: [e.chip, e.memoryGB && `${e.memoryGB} GB of memory`, e.macos && `macOS ${e.macos}`].filter(Boolean).join(', ') || 'machine not recorded', model: e.model?.name ? [e.model.name, e.model.quantization].filter(Boolean).join(' ') : 'model not recorded',
    rest: [e.runtime && [e.runtime, e.runtimeVersion].filter(Boolean).join(' '), e.power && (({mains: 'on mains power', battery: 'on battery'})[e.power] ?? 'partly on mains power, partly on battery'), e.lowPowerMode === true && 'low power mode on', e.date].filter(Boolean).join(', ')};
}
const CSV_METRICS = ['requests', 'done', 'firstMeanMs', 'firstMedianMs', 'firstP90Ms', 'worstMs', 'onTimeRate', 'longFirstMeanMs', 'shortFirstMeanMs', 'totalMeanMs', 'maxPassed', 'jain', 'slowdownMean', 'answerTokens', 'tookMs'], CSV_AGAINST = ['firstMeanMs', 'longFirstMeanMs', 'shortFirstMeanMs', 'onTimeRate'];
export function policiesCsv(report) {
  const cell = v => { const s = v === null || v === undefined ? '' : String(v); return /[",\r\n]/.test(s) || /^[=+@\t]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s; };
  const head = ['condition', 'conditionLabel', 'load', 'trials', 'policy', 'policyLabel', ...CSV_METRICS, ...CSV_AGAINST.flatMap(k => ['difference', 'low', 'high'].map(x => `versusFifo_${k}_${x}`)), 'versusFifo_sooner', 'versusFifo_later'];
  const rows = (report.conditions || []).flatMap(c => names(c).map(n => { const p = c.policies[n], v = c.versusFifo?.[n]; return [c.id, c.label, c.load, c.trials, n, p.label, ...CSV_METRICS.map(k => p[k]), ...CSV_AGAINST.flatMap(k => ['difference', 'low', 'high'].map(x => v?.[k]?.[x])), v?.better, v?.worse]; }));
  return [head, ...rows].map(r => r.map(cell).join(',')).join('\r\n') + '\r\n';
}
// The example trial as rows for the two rules a reader picks. Both runs hold the same requests in the same order.
export function exampleRows(c, a, b) {
  const [x, y] = [c.example?.runs?.[a], c.example?.runs?.[b]]; if (!x?.length || !y?.length) return [];
  const twin = new Map(y.map(r => [r.id, r])), seen = {};
  return x.map(r => { const k = String(r.category || 'request').replaceAll('_', ' '), n = seen[k] = (seen[k] || 0) + 1; return {name: k.charAt(0).toUpperCase() + k.slice(1) + (n > 1 ? ' ' + n : ''), size: r.promptTokens, a: r, b: twin.get(r.id) || null}; });
}
