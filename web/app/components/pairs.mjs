// The same requests on one time axis under two rules. Each request has two strips, the upper one for rule A, the lower one for rule B.
import {h} from '../lib/dom.mjs';
import {ms, int} from '../lib/format.mjs';
import {timeTicks, clock, badge, asTable} from '../lib/charts.mjs';
import {deltaText} from '../lib/requests.mjs';

const ok = Number.isFinite, KEY = [['p-wait', 'waiting'], ['p-read', 'reading the prompt'], ['p-write', 'writing the answer']];
// rows: [{name, size, a, b}], a and b: {at, wait, first, end, state} in ms. `at` counts from the start of the run, the others from `at`.
export function pairFigure({rows, a, b, caption, limit = 40}) {
  const domain = Math.max(1, ...rows.flatMap(r => [r.a, r.b]).filter(Boolean).map(s => (s.at || 0) + (s.end ?? s.first ?? s.wait ?? 0))), x = v => (100 * v / domain).toFixed(3) + '%', ticks = timeTicks(0, domain, 6);
  const strip = s => { // a part that never happened is not drawn
    const el = h('div', {class: 'pair-strip'}); if (!s) return el;
    const put = (cls, from, to) => { if (ok(from) && ok(to) && to > from) el.append(h('i', {class: cls, style: {left: x(s.at + from), width: x(to - from)}})); }, end = s.end ?? s.first ?? s.wait;
    put('p-wait', 0, s.wait ?? end); put('p-read', s.wait, s.first ?? end); put('p-write', s.first, end);
    return el;
  };
  const said = s => !s ? 'not sent' : ok(s.first) ? ms(s.first) : s.state === 'cancelled' ? 'cancelled' : s.state === 'refused' ? 'refused' : 'no word';
  const change = r => r.a && r.b && ok(r.a.first) && ok(r.b.first) ? r.b.first - r.a.first : null;
  const line = r => { const d = change(r); return h('li', {class: 'pair-row'}, h('span', {class: 'pair-name'}, h('span', {}, r.name), r.size ? h('small', {}, `${int(r.size)} tokens`) : null),
    h('span', {class: 'pair-ab', 'aria-hidden': 'true'}, h('span', {}, a.letter), h('span', {}, b.letter)), h('div', {class: 'pair-plot', 'aria-hidden': 'true'}, strip(r.a), strip(r.b)),
    h('span', {class: 'pair-times'}, h('span', {}, h('span', {class: 'sr'}, `First word with ${a.label}: `), said(r.a)), h('span', {}, h('span', {class: 'sr'}, `, with ${b.label}: `), said(r.b))),
    h('span', {class: 'pair-delta' + (d !== null && d >= 50 ? ' late' : d !== null && d <= -50 ? ' soon' : '')}, h('span', {class: 'sr'}, ', '), d === null ? '' : deltaText(d))); };
  const list = h('ol', {class: 'pair-list'}, rows.slice(0, limit).map(line)), more = rows.length > limit ? h('button', {type: 'button', class: 'btn', onclick: () => { list.append(...rows.slice(limit).map(line)); more.remove(); list.children[limit].tabIndex = -1; list.children[limit].focus(); }}, `Show all ${int(rows.length)} requests`) : null;
  const tick = (t, text) => h('span', {class: t > domain * .94 ? 'at-end' : t ? null : 'at-start', style: {left: x(t)}}, text);
  return h('figure', {class: 'pairs'}, h('p', {class: 'pair-legend'}, ...[a, b].map((r, i) => h('span', {class: 'pair-who'}, badge(r.letter, !i), h('span', {}, r.label))), ...KEY.map(([c, t]) => h('span', {class: 'pair-key'}, h('i', {class: c}), t))),
    h('div', {class: 'pair-row pair-head', 'aria-hidden': 'true'}, h('span', {}, 'Request'), h('span', {}), h('div', {class: 'pair-ticks'}, ticks.map(t => tick(t, clock(t, domain)))), h('span', {class: 'pair-times'}, 'First word'), h('span', {class: 'pair-delta'}, `${b.letter} against ${a.letter}`)),
    h('div', {class: 'pair-body'}, h('div', {class: 'pair-grid', 'aria-hidden': 'true'}, ticks.map(t => h('i', {style: {left: x(t)}}))), list), more, caption ? h('figcaption', {class: 'small quiet'}, caption) : null,
    asTable({caption: `The same requests with ${a.label} (${a.letter}) and with ${b.label} (${b.letter})`, head: ['Request', {t: 'Prompt tokens', n: true}, {t: 'Arrived', n: true}, ...[a, b].flatMap(r => [{t: r.letter + ' waited', n: true}, {t: r.letter + ' first word', n: true}, {t: r.letter + ' finished', n: true}]), {t: 'First word, ' + b.letter + ' against ' + a.letter, n: true}],
      rows: () => rows.map(r => [r.name, int(r.size), clock((r.a || r.b).at, 1e4), ...[r.a, r.b].flatMap(s => [ms(s?.wait), said(s), ms(s?.end)]), change(r) === null ? '–' : deltaText(change(r))])}));
}
