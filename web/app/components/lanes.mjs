// The centre of the page Worker fleet: every request is a row on one time axis, and each of its attempts carries the mark and the colour
// of the worker that had it. A lost attempt is broken off where its loss was noticed, and the next one starts further right.
import {h, clear, setText, reconcile} from '../lib/dom.mjs';
import {ms, int} from '../lib/format.mjs';
import {timeTicks} from '../lib/charts.mjs';
import {lanes, tripText, outcome, troubled, notRepeated, workerMark, workerTone, plural} from '../lib/fleet.mjs';
import {workerName} from '../lib/events.mjs';
import {jobName} from '../lib/requests.mjs';

export const mark = (id, more = '') => h('span', {class: 'fl-mark ' + more, dataset: {tone: id === null ? 'none' : workerTone(id)}, 'aria-hidden': 'true'}, id === null ? '?' : workerMark(id));
const tenth = v => ms(Math.max(0, Math.floor(v / 100) * 100));

export function laneFigure({onPick, onResize}) {
  const ticks = h('div', {class: 'pair-ticks'}), grid = h('div', {class: 'fl-grid', 'aria-hidden': 'true'}), rows = h('ol', {class: 'fl-rows', 'aria-label': 'Requests in the order they arrived'}), more = h('p', {class: 'small quiet', hidden: true});
  const el = h('div', {class: 'fl-fig'}, h('div', {class: 'fl-row fl-axis', 'aria-hidden': 'true'}, h('span', {}, 'Request'), ticks, h('span', {class: 'fl-end'}, 'State')), h('div', {class: 'fl-body'}, grid, rows), more);
  const refs = new WeakMap(); let axis = '', width = 0;
  const seen = new ResizeObserver(() => { const w = ticks.clientWidth; if (w !== width) { width = w; if (w) onResize?.(); } }); seen.observe(ticks);

  function make(r) {
    const c = {size: h('small', {}), strip: h('div', {class: 'fl-strip', 'aria-hidden': 'true'}), end: h('b', {}), time: h('small', {}), say: h('p', {class: 'small'})};
    const li = h('li', {class: 'fl-row'}, h('span', {class: 'fl-name'}, h('button', {type: 'button', class: 'lb-name', title: 'Show times, worker and output', onclick: () => onPick(r.rec.id)}, jobName(r.rec.id)), c.size), c.strip, h('span', {class: 'fl-end'}, c.end, c.time), c.say);
    refs.set(li, c); return li;
  }
  const piece = p => h('i', {}, p.worker === undefined ? null : mark(p.worker), h('em', {}));
  function paintAxis(from, span, gaps) {
    const key = [Math.round(span / 100), width, gaps.length ? Math.round(from / 100) : '', gaps.length, gaps.at(-1)?.to].join(); if (key === axis) return; axis = key;
    const marks = timeTicks(0, span, width < 420 ? 3 : 6), at = v => (100 * v / span).toFixed(2) + '%';
    clear(ticks).append(...marks.map(t => h('span', {class: t === 0 ? 'at-start' : t > span * .93 ? 'at-end' : '', style: {left: at(t)}}, t < 60000 ? `${+(t / 1000).toFixed(1)} s` : ms(t))));
    clear(grid).append(...marks.map(t => h('i', {style: {left: at(t)}})), ...gaps.map(g => h('b', {dataset: {kind: g.kind}, style: {left: at(g.from - from), width: at(Math.max(span / 200, g.to - g.from))}}, h('span', {}, g.kind === 'restart' ? 'coordinator started again' : 'no contact'))));
  }
  return {el, destroy: () => seen.disconnect(),
    // -> the number of rows that are drawn
    update(log, now, filter, times) {
      const v = lanes(log, now, filter), span = v.to - v.from || 1, at = t => (100 * (t - v.from) / span).toFixed(3) + '%';
      paintAxis(v.from, span, v.gaps);
      reconcile(rows, v.rows, r => r.rec.id, make, (li, {rec, parts}) => {
        const c = refs.get(li), last = rec.attempts.at(-1), bad = troubled(rec);
        setText(c.size, rec.size === null ? '' : int(rec.size)); li.dataset.state = rec.state;
        setText(c.end, outcome(rec)); setText(c.time, tenth((rec.end ?? now) - rec.arrived)); c.end.classList.toggle('late', rec.state === 'failed');
        // Problems are told in full under the row. An ordinary row says the same to a screen reader only.
        setText(c.say, `${rec.partial ? 'Part of this was not seen by this page. ' : ''}${tripText(rec, now, times)}`); c.say.className = bad ? 'fl-say small' : 'sr';
        reconcile(c.strip, parts, p => p.key, piece, (n, p) => {
          const px = (p.to - p.from) / span * width;
          n.className = 'fl-' + p.kind; if (p.worker !== undefined) n.dataset.tone = p.worker === null ? 'none' : workerTone(p.worker);
          p.cut ? n.dataset.cut = p.cut : delete n.dataset.cut;
          n.style.left = at(p.from); n.style.width = at(v.from + Math.max(span / 400, p.to - p.from));
          const m = n.firstChild; if (m?.classList?.contains('fl-mark')) { m.hidden = !p.fresh || px < 7; const t = p.worker === null ? '?' : workerMark(p.worker); setText(m, t); m.dataset.tone = n.dataset.tone; }
          setText(n.lastChild, {lost: 'lost', failed: 'failed', gone: 'ended'}[p.cut] ?? (p.cut ? '?' : ''));
        });
        li.classList.toggle('is-stopped', rec.state === 'failed' && notRepeated(rec.error)); li.classList.toggle('is-open', Boolean(last && last.to === null));
      });
      more.hidden = !v.more; setText(more, v.more ? `${plural(v.more, 'older request')} in this time ${v.more === 1 ? 'is' : 'are'} not drawn. Choose one under "Request" to see it.` : '');
      return v.rows.length;
    }};
}
// What the marks and shapes mean. The workers are named here, so the letters in the figure can stay short.
export function laneKey(ids) {
  return [h('li', {}, h('i', {class: 'fl-wait'}), 'waiting'), h('li', {}, h('i', {class: 'fl-run', dataset: {tone: 'none'}}), 'a worker has it, no text yet'), h('li', {}, h('i', {class: 'fl-write', dataset: {tone: 'none'}}), 'text is coming'), h('li', {}, h('i', {class: 'fl-run', dataset: {tone: 'none', cut: 'lost'}}), 'broken off: the attempt was lost'), ...ids.map(id => h('li', {}, mark(id), workerName(id)))];
}
