// "Why did this take eight seconds?" One bar in true proportion, then every part in words with the source of its number.
import {h, clear, setText} from '../lib/dom.mjs';
import {ms, pct} from '../lib/format.mjs';
import {explainTime} from '../lib/requests.mjs';

const TONE = {wait: 'p-wait', read: 'p-read', write: 'p-write', close: 'p-close'};
export function breakdown({heading = 'h3'} = {}) {
  const title = h(heading, {}), lead = h('p', {class: 'why-lead'}), bar = h('div', {class: 'why-bar', 'aria-hidden': 'true'}), list = h('ul', {class: 'why-list'}), end = h('p', {class: 'small'});
  const el = h('section', {class: 'why'}, title, lead, bar, list, end); let shape = '', refs = [];
  return {el, update(job, now) {
    const x = explainTime(job, now), key = x.parts.map(p => p.id).join();
    if (key !== shape) { // the text of a part changes while it runs, its element does not
      shape = key; refs = x.parts.map(p => ({seg: h('i', {class: TONE[p.id]}), name: h('b', {}), time: h('b', {class: 'why-ms'}), note: h('p', {class: 'small quiet'})}));
      clear(bar).append(...refs.map(r => r.seg)); clear(list).append(...refs.map((r, i) => h('li', {}, h('p', {class: 'why-row'}, h('i', {class: TONE[x.parts[i].id], 'aria-hidden': 'true'}), r.name, r.time), r.note)));
    }
    setText(title, x.title); setText(lead, x.lead); setText(end, x.end); end.hidden = !x.end;
    x.parts.forEach((p, i) => { const r = refs[i]; r.seg.style.width = (100 * p.share).toFixed(2) + '%'; setText(r.name, p.name); setText(r.time, p.share ? `${ms(p.ms)}, ${pct(p.share)}` : ms(p.ms)); setText(r.note, p.note); });
  }};
}
