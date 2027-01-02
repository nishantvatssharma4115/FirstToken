// Small SVG charts with one look. Each is drawn at its real pixel width, so 12 px text is still 12 px on a phone.
// Who a mark belongs to is said by a letter (the badge) and by position, never by colour alone: in this design blue means
// work, yellow means waiting and red means now or a broken promise, so colour is not free to mean "policy B".
// Every chart takes a `table`, which holds the same numbers for people who cannot see or point at the picture.
import {h} from './dom.mjs';
import {ms, int} from './format.mjs';

/* ---------- scales ---------- */

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v)), R = v => Math.round(v * 10) / 10, has = v => v !== null && v !== undefined;
export function ticks(min, max, count = 5) {
  if (!(max > min)) max = min + 1;
  const raw = (max - min) / count, p = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 2.5, 5, 10].map(m => m * p).find(s => s >= raw * .999), out = [];
  for (let v = Math.ceil(min / step - 1e-9) * step; v <= max + step * 1e-6; v += step) out.push(Math.abs(v) < step * 1e-6 ? 0 : Number(v.toPrecision(12)));
  return out;
}
const TIME_STEPS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1e3, 2e3, 5e3, 1e4, 15e3, 3e4, 6e4, 12e4, 3e5, 6e5, 12e5, 36e5];
export function timeTicks(min, max, count = 6) {
  const step = TIME_STEPS.find(s => s >= (max - min) / count) || TIME_STEPS.at(-1), out = [];
  for (let v = Math.ceil(min / step - 1e-9) * step; v <= max + 1e-6; v += step) out.push(v);
  return out;
}
// 0:07 and 1:20 on long axes, 0.5 s on short ones.
export const clock = (v, span = v) => span < 5000 ? (v / 1000).toFixed(1) + ' s' : `${Math.floor(v / 60000)}:${String(Math.floor(v % 60000 / 1000)).padStart(2, '0')}`;
export const shortMs = v => Math.abs(v) < 950 ? int(v) + ' ms' : (Math.abs(v) < 9950 ? (v / 1000).toFixed(1) : int(v / 1000)) + ' s';

/* ---------- frame ---------- */

// figure({draw: (width, api) => svg, table}). Redraws when its width changes. api.tip shows the detail of one mark.
export function figure({draw, table, cls = '', caption}) {
  const box = h('div', {class: 'fig-box'}), tip = h('div', {class: 'tip', hidden: true, 'aria-hidden': 'true'}), alt = h('div', {});
  const el = h('figure', {class: 'fig ' + cls}, h('div', {class: 'fig-stage'}, box, tip), caption ? h('figcaption', {class: 'small quiet'}, caption) : null, alt);
  let width = 0, fn = draw;
  const api = {
    tip(x, y, title, rows = []) {
      tip.replaceChildren(h('b', {}, title), ...rows.map(([v, k]) => h('span', {}, h('strong', {}, v), ' ', k)));
      tip.hidden = false;
      const w = tip.offsetWidth;
      tip.style.left = clamp(x + 14 + w > width ? x - 14 - w : x + 14, 0, Math.max(0, width - w)) + 'px';
      tip.style.top = Math.max(-8, y - tip.offsetHeight / 2) + 'px';
    },
    hide() { tip.hidden = true; },
  };
  const paint = () => { const w = Math.floor(box.clientWidth); if (!w || !fn) return; width = w; api.hide(); box.replaceChildren(fn(w, api)); };
  new ResizeObserver(() => { if (Math.abs(Math.floor(box.clientWidth) - width) >= 1) requestAnimationFrame(paint); }).observe(box);
  el.update = (nextDraw, nextTable) => { if (nextDraw) fn = nextDraw; if (nextTable) alt.replaceChildren(asTable(nextTable)); paint(); };
  if (table) alt.append(asTable(table));
  return el;
}
// {caption, head: ['Name', {t: 'Wait', n: true}], rows}. Built on first opening: a thousand rows cost nothing until asked for.
export function asTable({caption, head, rows, summary = 'Show these numbers as a table', limit = 400}) {
  const d = h('details', {class: 'alt'}, h('summary', {}, summary));
  d.addEventListener('toggle', () => {
    if (!d.open || d.children.length > 1) return;
    const cols = head.map(c => typeof c === 'string' ? {t: c} : c), all = typeof rows === 'function' ? rows() : rows;
    d.append(h('div', {class: 'table-scroll', tabindex: 0, role: 'region', 'aria-label': caption}, h('table', {class: 'tt alt-table'},
      h('caption', {}, caption + (all.length > limit ? `. First ${limit} of ${int(all.length)} rows, export for all of them.` : '')),
      h('thead', {}, h('tr', {}, cols.map(c => h('th', {scope: 'col', class: c.n ? 'n' : null}, c.t)))),
      h('tbody', {}, all.slice(0, limit).map(r => h('tr', {}, r.map((c, i) => h(i ? 'td' : 'th', {scope: i ? null : 'row', class: cols[i].n ? 'n' : null}, c))))))));
  });
  return d;
}
const svg = (w, ht, label, ...kids) => h('svg', {class: 'chart', width: w, height: ht, viewBox: `0 0 ${w} ${ht}`, role: 'img', 'aria-label': label}, ...kids);
const text = (x, y, s, props = {}) => h('text', {x: R(x), y: R(y), ...props}, s);
const line = (x1, y1, x2, y2, cls) => h('line', {x1: R(x1), y1: R(y1), x2: R(x2), y2: R(y2), class: cls});
const at = (e, node) => { const b = node.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top]; };

// The letter that stands for a policy, in the page and inside charts, like the line sign on a railway map.
export const badge = (letter, base = false) => h('span', {class: 'bdg' + (base ? ' bdg-base' : ''), 'aria-hidden': 'true'}, letter);
const badgeMark = (x, y, letter, base, size = 18) => h('g', {class: 'bdg-mark' + (base ? ' bdg-base' : '')}, h('rect', {x: R(x - size / 2), y: R(y - size / 2), width: size, height: size}), text(x, y + 4.3, letter, {'text-anchor': 'middle'}));

/* ---------- request timeline ---------- */

const PHASES = [['p-wait', 'Waiting'], ['p-late', 'Waiting past the promised time'], ['p-read', 'Reading the prompt'], ['p-write', 'Writing the answer']];
export const phaseKey = () => h('ul', {class: 'key'}, PHASES.map(([c, t]) => h('li', {}, h('i', {class: c}), t)));

// Rows are {id, name, arrival, start, first, finish, ended, worker, input, output, state}. Milliseconds, null when it never happened.
const stopAt = r => r.finish ?? r.ended ?? r.first ?? r.start ?? r.arrival, leave = r => r.start ?? r.ended ?? r.finish ?? r.arrival;
function pack(items, from, to) { // lowest free row for each interval, so a bar keeps its row while the window moves
  const ends = [], place = new Map();
  for (const r of [...items].sort((a, b) => from(a) - from(b))) { let i = ends.findIndex(e => e <= from(r) + .01); if (i < 0) i = ends.length; ends[i] = to(r); place.set(r.id, i); }
  return {place, rows: ends.length};
}
export function layoutTimeline(rows, workers) {
  const waited = rows.filter(r => leave(r) - r.arrival > .5), lanes = [];
  for (let w = 0; w < workers; w++) lanes.push(pack(rows.filter(r => r.worker === w && has(r.start)), r => r.start, stopAt));
  return {wait: pack(waited, r => r.arrival, leave), waited, lanes};
}
const describe = (r, target) => [has(r.input) && [int(r.input), 'tokens in the prompt'], r.output && [int(r.output), 'tokens in the answer'], has(r.start) ? [ms(r.start - r.arrival), 'waiting'] : ['Never started', ''],
  has(r.first) && [ms(r.first - r.arrival), 'to first text' + (target ? r.first - r.arrival <= target ? ', on time' : ', late' : '')]].filter(Boolean);

// Requests that wait are drawn above, workers below. A waiting bar turns red at the moment its promise is broken.
export function timeline({rows, layout, from, to, now = null, chosen = null, target = null, onPick, label}) {
  return (w, api) => {
    const narrow = w < 560, left = narrow ? 32 : 74, right = 6, top = 24, X = t => left + (t - from) / (to - from) * (w - left - right), C = t => clamp(X(t), left, w - right), g = [], hits = [];
    const deep = Math.max(1, layout.wait.rows), pitch = clamp(150 / deep, 3, 12), bar = pitch > 6 ? pitch - 2.5 : pitch - 1, waitTop = top + 6, waitBottom = waitTop + deep * pitch + 6;
    let bottom = waitBottom + 14; const tops = layout.lanes.map(l => { const n = Math.max(1, l.rows), p = n > 1 ? clamp(64 / n, 5, 12) : 22, t = bottom; bottom += n * p + (n > 1 ? 10 : 6); return {t, p, n}; });
    for (const t of timeTicks(from, to, narrow ? 4 : 8)) g.push(line(X(t), top, X(t), bottom, 'grid'), text(X(t), 14, clock(t, to), {'text-anchor': X(t) > w - 26 ? 'end' : X(t) < left + 14 ? 'start' : 'middle'}));
    g.push(text(0, waitTop + 9, narrow ? 'Wait' : 'Waiting', {class: 'lane'}), line(0, waitBottom + 5, w, waitBottom + 5, 'axis'));
    const add = (r, a, b, y, hh, cls) => { if (b < from || a > to) return; const x1 = C(a), x2 = C(b), wide = x2 - x1; g.push(h('rect', {x: R(x1), y: R(y), width: R(Math.max(1, wide > 4 ? wide - 1.5 : wide)), height: R(hh), class: cls})); hits.push({r, x1, x2, y1: y, y2: y + hh}); };
    const frame = (a, b, y, hh) => g.push(h('rect', {x: R(C(a) - 2), y: R(y - 2), width: R(Math.max(5, C(b) - C(a) + 3)), height: R(hh + 4), class: 'pick'}));
    for (const r of layout.waited) {
      const end = leave(r), y = waitTop + layout.wait.place.get(r.id) * pitch, due = target ? r.arrival + target : Infinity; if (end < from || r.arrival > to) continue;
      add(r, r.arrival, Math.min(end, due), y, bar, 'p-wait'); if (end > due) add(r, due, end, y, bar, 'p-late');
      if (r.id === chosen) frame(r.arrival, end, y, bar);
    }
    layout.lanes.forEach((lane, i) => {
      const {t, p, n} = tops[i]; g.push(text(0, t + (n > 1 ? 10 : 15), narrow ? 'W' + (i + 1) : 'Worker ' + (i + 1), {class: 'lane'}));
      for (const r of rows) {
        if (r.worker !== i || !has(r.start)) continue; const end = stopAt(r); if (end < from || r.start > to) continue;
        const y = t + lane.place.get(r.id) * p, hh = p - (n > 1 ? 1.5 : 2), mid = r.first ?? end, x1 = C(Math.max(mid, from)), name = String(r.name ?? r.id);
        add(r, r.start, mid, y, hh, 'p-read'); if (end > mid) add(r, mid, end, y, hh, 'p-write');
        if (n === 1 && C(end) - x1 > name.length * 7 + 10) g.push(text(x1 + 5, y + 14, name, {class: 'in'}));
        if (r.id === chosen) frame(r.start, end, y, hh);
      }
    });
    if (has(now) && now >= from && now <= to) g.push(line(X(now), top - 4, X(now), bottom, 'now'));
    const el = svg(w, bottom + 4, label || 'Timeline of waiting and work', g);
    const find = e => { const [px, py] = at(e, el); let best = null, d = 14; for (const k of hits) { const m = Math.hypot(Math.max(k.x1 - px, 0, px - k.x2), Math.max(k.y1 - py, 0, py - k.y2)); if (m < d) { d = m; best = k; } } return [best, px, py]; };
    el.addEventListener('pointermove', e => { const [k, px, py] = find(e); k ? api.tip(px, py, 'Request ' + (k.r.name ?? k.r.id), describe(k.r, target)) : api.hide(); el.classList.toggle('can-pick', Boolean(k && onPick)); });
    el.addEventListener('pointerleave', api.hide);
    if (onPick) el.addEventListener('click', e => { const [k] = find(e); if (k) onPick(k.r); });
    return el;
  };
}
export const timelineTable = (rows, target, caption = 'Every request in this timeline') => ({caption, head: ['Request', {t: 'Arrived', n: true}, {t: 'Prompt tokens', n: true}, {t: 'Answer tokens', n: true}, {t: 'Waited', n: true}, {t: 'First text after', n: true}, {t: 'Finished after', n: true}, {t: 'Worker', n: true}],
  rows: () => rows.map(r => [r.name ?? r.id, clock(r.arrival, 1e4), int(r.input), int(r.output), has(r.start) ? ms(r.start - r.arrival) : 'never started', has(r.first) ? ms(r.first - r.arrival) + (target && r.first - r.arrival > target ? ', late' : '') : '–', has(r.finish) ? ms(r.finish - r.arrival) : '–', Number.isInteger(r.worker) ? r.worker + 1 : '–'])});

// One row per request, in arrival order. For small runs, where each request can be followed by eye.
export function trips({rows, to, target = null, label, rowHeight = 18}) {
  return (w, api) => {
    const left = 34, right = 6, top = 22, X = t => left + clamp(t / to, 0, 1) * (w - left - right), g = [], bottom = top + rows.length * rowHeight + 2;
    for (const t of timeTicks(0, to, w < 420 ? 3 : 6)) g.push(line(X(t), top - 4, X(t), bottom, 'grid'), text(X(t), 12, clock(t, to), {'text-anchor': X(t) > w - 24 ? 'end' : t ? 'middle' : 'start'}));
    rows.forEach((r, i) => {
      const y = top + i * rowHeight + 2, hh = rowHeight - 5, add = (a, b, cls) => { if (b > a) g.push(h('rect', {x: R(X(a)), y, width: R(Math.max(1, X(b) - X(a) - 1)), height: hh, class: cls})); };
      const due = target ? r.arrival + target : Infinity, end = stopAt(r), mid = r.first ?? end;
      g.push(text(0, y + hh - 2, r.name ?? r.id, {class: 'lane'}));
      add(r.arrival, Math.min(leave(r), due), 'p-wait'); if (leave(r) > due) add(due, leave(r), 'p-late');
      if (has(r.start)) { add(r.start, mid, 'p-read'); add(mid, end, 'p-write'); }
      if (r.state && !['done', 'running', 'streaming', 'queued'].includes(r.state)) g.push(text(Math.min(X(end) + 5, w - 60), y + hh - 2, r.state, {class: 'bad'}));
    });
    const el = svg(w, bottom, label || 'One row per request', g);
    el.addEventListener('pointermove', e => { const [px, py] = at(e, el), r = rows[Math.floor((py - top) / rowHeight)]; r ? api.tip(px, py, 'Request ' + (r.name ?? r.id), describe(r, target)) : api.hide(); });
    el.addEventListener('pointerleave', api.hide);
    return el;
  };
}

// How many were waiting at each moment: the overview above the timeline.
export function depthStrip({points, to, window: win, now, height = 62, label}) {
  return (w, api) => {
    const top = 20, max = Math.max(1, ...points.map(p => p.n)), X = t => t / to * w, Y = n => height - n / max * (height - top), d = [`M0 ${height}`];
    let last = 0; for (const p of points) { d.push(`L${R(X(p.t))} ${R(Y(last))}L${R(X(p.t))} ${R(Y(p.n))}`); last = p.n; }
    const peak = points.reduce((a, b) => b.n > a.n ? b : a, {t: 0, n: 0});
    const el = svg(w, height + 1, label || `Number of requests waiting over time, ${peak.n} at most`, win ? h('rect', {x: R(X(win[0])), y: 0, width: R(Math.max(2, X(win[1]) - X(win[0]))), height, class: 'win'}) : null,
      h('path', {d: d.join('') + `L${w} ${R(Y(last))}L${w} ${height}Z`, class: 'depth'}), line(0, height + .5, w, height + .5, 'axis'), text(clamp(X(peak.t), 60, w - 60), 10, `${int(peak.n)} waiting at most`, {'text-anchor': 'middle'}), has(now) ? line(X(now), 0, X(now), height, 'now') : null);
    el.addEventListener('pointermove', e => { const [x, y] = at(e, el), t = x / w * to; let n = 0; for (const p of points) { if (p.t > t) break; n = p.n; } api.tip(x, y, clock(t, to), [[int(n), 'waiting']]); });
    el.addEventListener('pointerleave', api.hide);
    return el;
  };
}

/* ---------- who gained, who paid ---------- */

// Every request once, sorted from the biggest gain to the biggest loss against the baseline. delta < 0 means sooner.
export function changes({items, span, label}) {
  const all = [...items].sort((a, b) => a.delta - b.delta), n = all.length, gained = all.filter(d => d.delta < -1).length, paid = all.filter(d => d.delta > 1).length;
  return (w, api) => {
    const [lo, hi] = span || [Math.min(-1, all[0]?.delta ?? -1), Math.max(1, all.at(-1)?.delta ?? 1)], left = 46, top = 22, ht = 168, k = ht / (hi - lo), Y = d => top + (d - lo) * k, zero = Y(0), X = i => left + i / Math.max(1, n) * (w - left), g = [];
    for (const t of ticks(lo / 1000, hi / 1000, 4)) { const y = Y(t * 1000); if (Math.abs(y - zero) > 9) g.push(line(left, y, w, y, 'grid'), text(left - 6, y + 4, `${t < 0 ? '−' : '+'}${Math.abs(t)} s`, {'text-anchor': 'end'})); }
    // up is sooner: a gain rises above the line, a cost hangs below it
    const area = (a, b, cls) => { if (b <= a) return; const d = [`M${R(X(a))} ${R(zero)}`]; for (let i = a; i < b; i++) { const y = R(Y(all[i].delta)); d.push(`L${R(X(i))} ${y}L${R(X(i + 1))} ${y}`); } g.push(h('path', {d: d.join('') + `L${R(X(b))} ${R(zero)}Z`, class: cls})); };
    area(0, gained, 'gain'); area(n - paid, n, 'loss');
    g.push(line(left, zero, w, zero, 'axis'), text(left - 6, zero + 4, 'same', {'text-anchor': 'end'}));
    if (gained) g.push(text(left, 12, `${int(gained)} sooner`, {class: 'strong'}));
    if (paid) g.push(text(w, 12, `${int(paid)} later`, {class: 'strong', 'text-anchor': 'end'}));
    const rug = top + ht + 14; let longs = 0;
    all.forEach((d, i) => { if (d.long) { longs++; g.push(line(X(i + .5), rug, X(i + .5), rug + 9, 'rug')); } });
    if (longs) g.push(text(left - 6, rug + 9, 'long', {'text-anchor': 'end'}));
    const el = svg(w, longs ? rug + 12 : rug, label || `${gained} requests got their first text sooner and ${paid} later`, g), cur = h('line', {class: 'cross', y1: top, y2: top + ht}); el.append(cur);
    const off = () => { cur.classList.remove('on'); api.hide(); };
    el.addEventListener('pointermove', e => { const [px, py] = at(e, el), i = Math.floor((px - left) / (w - left) * n), d = all[i]; if (!d) return off(); cur.setAttribute('x1', X(i + .5)); cur.setAttribute('x2', X(i + .5)); cur.classList.add('on'); api.tip(px, py, 'Request ' + d.id, [[shortMs(Math.abs(d.delta)), d.delta < -1 ? 'sooner' : d.delta > 1 ? 'later' : 'difference'], [int(d.input), 'tokens in the prompt']]); });
    el.addEventListener('pointerleave', off);
    return el;
  };
}

/* ---------- lines with uncertainty bands ---------- */

// series: [{name, letter, tone: 'base'|'focus'|'one'|'two', points: [{x, y, low, high}]}]
export function bands({series, x, y, height = 260, label, mark}) {
  return (w, api) => {
    const lettered = series.every(s => s.letter), left = 46, right = lettered ? 32 : clamp(Math.max(...series.map(s => s.name.length)) * 6.4 + 32, 56, w * .46), top = 14, bottom = height - (x.label ? 42 : 24), ok = s => s.points.filter(q => Number.isFinite(q.y)), tone = s => ' t-' + (s.tone || 'one');
    const xs = [...new Set(series.flatMap(s => s.points.map(p => p.x)))].sort((a, b) => a - b), ys = series.flatMap(s => s.points.flatMap(p => [p.y, p.low ?? p.y, p.high ?? p.y])).filter(Number.isFinite), lo = y.min ?? Math.min(...ys), hi = y.max ?? Math.max(...ys), g = [], ends = [];
    const X = v => left + (xs.length > 1 ? (v - xs[0]) / (xs.at(-1) - xs[0]) : .5) * (w - left - right), Y = v => bottom - (v - lo) / ((hi - lo) || 1) * (bottom - top);
    for (const t of ticks(lo, hi, 4)) g.push(line(left, Y(t), w - right, Y(t), 'grid'), text(left - 8, Y(t) + 4, y.format(t), {'text-anchor': 'end'}));
    for (const t of x.ticks || (w < 480 && xs.length > 5 ? xs.filter((_, i) => i % 2 === 0) : xs)) g.push(text(X(t), bottom + 17, x.format(t), {'text-anchor': 'middle'}));
    if (x.label) g.push(text(left, height - 5, x.label, {class: 'axis-label'}));
    if (mark && mark.x >= xs[0] && mark.x <= xs.at(-1)) g.push(line(X(mark.x), top, X(mark.x), bottom, 'ref'), text(X(mark.x) + 5, top + 6, mark.label));
    for (const s of series) {
      const p = ok(s); if (!p.length) continue;
      if (p.some(q => has(q.low))) g.push(h('path', {d: 'M' + p.map(q => `${R(X(q.x))} ${R(Y(q.high))}`).join('L') + 'L' + [...p].reverse().map(q => `${R(X(q.x))} ${R(Y(q.low))}`).join('L') + 'Z', class: 'band' + tone(s)}));
      ends.push({s, y: Y(p.at(-1).y), at: Y(p.at(-1).y), x: X(p.at(-1).x)});
    }
    for (const s of series) { const p = ok(s); if (!p.length) continue; g.push(h('path', {d: 'M' + p.map(q => `${R(X(q.x))} ${R(Y(q.y))}`).join('L'), class: 'ln' + tone(s)})); if (p.length < 12) for (const q of p) g.push(h('circle', {cx: R(X(q.x)), cy: R(Y(q.y)), r: 3, class: 'pt' + tone(s)})); }
    // names sit at the line ends and are pushed apart when lines meet, with a thin leader back to their own line
    const gap = lettered ? 20 : 15; ends.sort((a, b) => a.y - b.y); for (let i = 1; i < ends.length; i++) ends[i].y = Math.max(ends[i].y, ends[i - 1].y + gap);
    if (ends.length && ends.at(-1).y > bottom) { ends.at(-1).y = bottom; for (let i = ends.length - 2; i >= 0; i--) ends[i].y = Math.min(ends[i].y, ends[i + 1].y - gap); }
    for (const e of ends) g.push(line(e.x + 5, e.at, w - right + 7, e.y, 'lead'), lettered ? badgeMark(w - right + 19, e.y, e.s.letter, e.s.tone === 'base') : h('g', {}, line(w - right + 9, e.y, w - right + 23, e.y, 'ln' + tone(e.s)), text(w - right + 28, e.y + 4, e.s.name)));
    const el = svg(w, height, label || y.label, g), cur = h('line', {class: 'cross', y1: top, y2: bottom}); el.append(cur);
    el.addEventListener('pointermove', e => { const [px, py] = at(e, el), v = xs.reduce((a, b) => Math.abs(X(b) - px) < Math.abs(X(a) - px) ? b : a, xs[0]); cur.setAttribute('x1', X(v)); cur.setAttribute('x2', X(v)); cur.classList.add('on'); api.tip(X(v), py, x.format(v) + (x.unit ? ' ' + x.unit : ''), series.map(s => { const p = s.points.find(q => q.x === v); return p && Number.isFinite(p.y) && [y.format(p.y), (s.letter ? s.letter + ' ' : '') + s.name]; }).filter(Boolean)); });
    el.addEventListener('pointerleave', () => { cur.classList.remove('on'); api.hide(); });
    return el;
  };
}

/* ---------- dot with interval ---------- */

// rows: [{name, letter, base, value, low, high}]. better: 'up' | 'down'. An interval that crosses zero is hollow: the data cannot tell.
export function intervals({rows, format, better = 'up', label, zero = 'no change'}) {
  return (w, api) => {
    const narrow = w < 520, left = narrow ? 0 : clamp(w * .34, 140, 250), step = narrow ? 50 : 36, top = 24, bottom = top + rows.length * step, vals = rows.flatMap(r => [r.low, r.high, r.value]).filter(Number.isFinite), lo = Math.min(0, ...vals), hi = Math.max(0, ...vals), pad = (hi - lo) * .16 || 1, g = [];
    const X = v => left + 8 + (v - lo + pad) / (hi - lo + 2 * pad) * (w - left - 16);
    for (const t of ticks(lo - pad, hi + pad, narrow ? 3 : 5)) if (Math.abs(X(t) - X(0)) > 60 && X(t) > left + 18 && X(t) < w - 18) g.push(line(X(t), top - 6, X(t), bottom, 'grid'), text(X(t), 12, format(t), {'text-anchor': 'middle'}));
    g.push(line(X(0), top - 6, X(0), bottom, 'axis'), text(clamp(X(0), left + 32, w - 32), 12, zero, {'text-anchor': 'middle'}));
    rows.forEach((r, i) => {
      const y = top + i * step + (narrow ? 34 : step / 2), ly = narrow ? y - 16 : y + 4, cls = !(r.low > 0 || r.high < 0) ? 'dot-open' : (better === 'up') === (r.value > 0) ? 'dot-good' : 'dot-bad';
      if (i) g.push(line(0, top + i * step, w, top + i * step, 'grid'));
      if (r.letter) g.push(badgeMark(9, ly - 4, r.letter, r.base));
      g.push(text(r.letter ? 26 : 0, ly, r.name, {class: 'strong over'}));
      if (!Number.isFinite(r.value)) return void g.push(text(left + 8, y + 4, r.missing || 'not measured'));
      const said = format(r.value), end = X(r.high) + 10;
      g.push(line(X(r.low), y, X(r.high), y, 'whisk ' + cls), h('circle', {cx: R(X(r.value)), cy: y, r: 5.5, class: cls}), end + said.length * 7 < w ? text(end, y + 4, said, {class: 'over'}) : text(X(r.low) - 10, y + 4, said, {'text-anchor': 'end', class: 'over'}));
    });
    const el = svg(w, bottom + 2, label || 'Change with its uncertainty', g);
    el.addEventListener('pointermove', e => { const [px, py] = at(e, el), r = rows[Math.floor((py - top) / step)]; r && Number.isFinite(r.value) ? api.tip(px, py, r.name, [[format(r.value), 'estimate'], [`${format(r.low)} to ${format(r.high)}`, '95% interval']]) : api.hide(); });
    el.addEventListener('pointerleave', api.hide);
    return el;
  };
}

/* ---------- frontier: what one goal costs in another ---------- */

// points: [{name, letter, base, x, y}]. Lower x and higher y are better. The line joins the points that nobody beats on both.
export function frontier({points, x, y, height = 280, label}) {
  return (w, api) => {
    const all = points.filter(p => Number.isFinite(p.x) && Number.isFinite(p.y)); if (!all.length) return svg(w, 30, 'Nothing to plot', text(0, 18, 'Nothing to plot.'));
    const grow = v => { const a = Math.min(...v), b = Math.max(...v), p = (b - a) * .14 || Math.abs(b) * .1 || 1; return [a - p, b + p]; }, [x0, x1] = grow(all.map(p => p.x)), [y0, y1] = grow(all.map(p => p.y)), left = 46, right = 12, top = 28, bottom = height - 42, g = [], placed = [];
    const X = v => left + (v - x0) / (x1 - x0) * (w - left - right), Y = v => bottom - (v - y0) / (y1 - y0) * (bottom - top), beats = (a, b) => a.y >= b.y && a.x <= b.x && (a.x !== b.x || a.y !== b.y);
    for (const t of ticks(y0, y1, 4)) g.push(line(left, Y(t), w - right, Y(t), 'grid'), text(left - 8, Y(t) + 4, y.format(t), {'text-anchor': 'end'}));
    for (const t of ticks(x0, x1, w < 480 ? 3 : 5)) if (t >= 0 || x0 < 0) g.push(text(clamp(X(t), left + 12, w - 22), bottom + 17, x.format(t), {'text-anchor': 'middle'}));
    g.push(line(left, bottom, w - right, bottom, 'axis'), text(left, height - 5, x.label, {class: 'axis-label'}), text(0, 12, y.label, {class: 'axis-label'}));
    const edge = all.filter(p => !all.some(q => beats(q, p))).sort((a, b) => a.x - b.x);
    if (edge.length > 1) g.push(h('path', {d: 'M' + edge.map((p, i) => i ? `H${R(X(p.x))}V${R(Y(p.y))}` : `${R(X(p.x))} ${R(Y(p.y))}`).join(''), class: 'edge'}));
    for (const p of all) {
      const px = X(p.x), py = Y(p.y), wide = p.name.length * 6.6, room = w - right - px > wide + 20, bx = room ? px + 6 : px - 6 - wide, ty = py + (p.letter ? 23 : 18);
      g.push(p.letter ? badgeMark(px, py, p.letter, p.base) : h('circle', {cx: R(px), cy: R(py), r: 5, class: p.base ? 'dot-open' : 'dot-plain'}));
      if ((w >= 480 || !p.letter) && !placed.some(q => Math.abs(q.y - ty) < 14 && q.a < bx + wide && bx < q.a + q.wide)) { placed.push({a: bx, wide, y: ty}); g.push(text(room ? px + 6 : px - 6, ty, p.name, {'text-anchor': room ? 'start' : 'end'})); }
    }
    const el = svg(w, height, label || `${y.label} against ${x.label}`, g);
    el.addEventListener('pointermove', e => { const [px, py] = at(e, el); let best = null, d = 40; for (const p of all) { const m = Math.hypot(X(p.x) - px, Y(p.y) - py); if (m < d) { d = m; best = p; } } best ? api.tip(X(best.x), Y(best.y), best.name, [[y.format(best.y), y.short || y.label], [x.format(best.x), x.short || x.label]]) : api.hide(); });
    el.addEventListener('pointerleave', api.hide);
    return el;
  };
}

/* ---------- guessed against true ---------- */

// points: [{name, x, y, long}], both axes logarithmic with the same scale, so that the diagonal is "exactly right".
export function scatter({points, x, y, height = 340, label}) {
  return (w, api) => {
    const all = points.filter(p => p.x > 0 && p.y > 0); if (!all.length) return svg(w, 30, 'Nothing to plot', text(0, 18, 'Nothing to plot.'));
    const lo = Math.min(...all.flatMap(p => [p.x, p.y])) * .8, hi = Math.max(...all.flatMap(p => [p.x, p.y])) * 1.25, left = 46, right = 12, top = 28, bottom = height - 42, k = Math.log(hi / lo), g = [];
    const X = v => left + Math.log(v / lo) / k * (w - left - right), Y = v => bottom - Math.log(v / lo) / k * (bottom - top);
    for (const t of [1, 3, 10, 30, 100, 300, 1000, 3000]) if (t >= lo && t <= hi) g.push(line(left, Y(t), w - right, Y(t), 'grid'), text(left - 8, Y(t) + 4, y.format(t), {'text-anchor': 'end'}), text(X(t), bottom + 17, x.format(t), {'text-anchor': 'middle'}));
    g.push(line(left, bottom, w - right, bottom, 'axis'), line(X(lo), Y(lo), X(hi), Y(hi), 'ref'), text(left, height - 5, x.label, {class: 'axis-label'}), text(0, 12, y.label, {class: 'axis-label'}));
    for (const p of all) g.push(h('circle', {cx: R(X(p.x)), cy: R(Y(p.y)), r: 4, class: p.long ? 'dot-open' : 'dot-plain'}));
    g.push(h('circle', {cx: R(w - right - 196), cy: 9, r: 4, class: 'dot-plain'}), text(w - right - 187, 13, 'short prompt'), h('circle', {cx: R(w - right - 86), cy: 9, r: 4, class: 'dot-open'}), text(w - right - 77, 13, 'long prompt'));
    const el = svg(w, height, label || `${y.label} against ${x.label}`, g);
    el.addEventListener('pointermove', e => { const [px, py] = at(e, el); let best = null, d = 24; for (const p of all) { const m = Math.hypot(X(p.x) - px, Y(p.y) - py); if (m < d) { d = m; best = p; } } best ? api.tip(X(best.x), Y(best.y), best.name, [[x.format(best.x), 'predicted'], [y.format(best.y), 'written']]) : api.hide(); });
    el.addEventListener('pointerleave', api.hide);
    return el;
  };
}
