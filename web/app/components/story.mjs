// The overview figure. One short, invented list of requests is served under three rules, and every strip on screen is
// computed in this page by the same scheduler and simulator the research uses. Nothing here is hand-placed.
import {h, setText, segmented, reducedMotion, announce} from '../lib/dom.mjs';
import {int} from '../lib/format.mjs';

// [arrives at ms, tokens to read, tokens to write, what was asked]. Chosen so that the effect is easy to see.
const LIST = [
  [0, 3000, 59, 'Explain a long error'], [200, 24000, 83, 'Summarise a contract'], [600, 180, 30, 'Translate a sentence'],
  [900, 60, 25, 'Fix a typo'], [1100, 140, 32, 'Name a new cat'], [1550, 2900, 52, 'Review a function'],
  [2050, 190, 23, 'Write a caption'], [2200, 160, 23, 'Find a synonym'], [2750, 230, 37, 'Suggest a title'],
  [3150, 2600, 48, 'Tidy meeting notes'], [3600, 40, 29, 'Define a word'], [3950, 100, 40, 'Convert some units'],
  [4350, 100, 32, 'Check a spelling'], [4750, 150, 39, 'Answer a greeting'],
];
const HUGE = LIST.reduce((m, r, i) => r[1] > LIST[m][1] ? i : m, 0), GOAL = 1000, N = LIST.length;
const REQUESTS = LIST.map(([arrival, input, output], i) => ({id: 'r' + i, arrival, input, output, predicted: output, priority: 1, tenant: 'default', weight: 1}));
const SERVER = {model: 'slot', inputRate: 12000, outputRate: 100, target: GOAL};
const sec = v => (v / 1000).toFixed(v < 9950 ? 2 : 1) + ' s';
const times = n => n === 1 ? 'once' : n === 2 ? 'twice' : n + ' times';

export function storyFigure(simulate) {
  const s = {rule: 'fifo', workers: 1, cap: 3, t: 0, playing: false};
  const cache = new Map();
  const overtakes = (rows, t) => rows.filter((r, i) => i > HUGE && r.start < rows[HUGE].start && r.start <= t).length;
  function run(rule = s.rule, workers = s.workers, cap = s.cap) {
    const key = [rule, workers, rule === 'simple' ? cap : ''].join();
    if (!cache.has(key)) {
      const {results} = simulate({requests: REQUESTS, policy: {id: rule, params: rule === 'simple' ? {cap} : {}}, server: {...SERVER, workers}, seed: 1});
      const byId = new Map(results.map(r => [r.id, r])), rows = REQUESTS.map(q => byId.get(q.id));
      if (rows.some(r => !r || !Number.isFinite(r.first))) throw new Error('The simulator did not serve every request.');
      cache.set(key, {rows, end: Math.max(...rows.map(r => r.finish)), onTime: rows.filter(r => r.first - r.arrival <= GOAL).length,
        longest: Math.max(...rows.map(r => r.first - r.arrival)), passed: overtakes(rows, Infinity)});
    }
    return cache.get(key);
  }
  const domain = Math.ceil(Math.max(...['fifo', 'short', 'simple'].map(r => run(r, 1).end)) / 500) * 500;
  const x = v => (100 * v / domain).toFixed(3) + '%';

  // ---- the three rules ----
  const RULES = [
    {id: 'fifo', title: 'Arrival order', text: r => s.workers === 1
      ? `First come, first served. The contract got here second and keeps the only worker busy for ${sec(r.rows[HUGE].finish - r.rows[HUGE].start)}. Everyone behind it waits, even for a one word answer.`
      : 'First come, first served. The contract ties up one worker, and the other one serves everybody else.'},
    {id: 'short', title: 'Shortest first', text: r => r.passed
      ? `The smallest waiting request goes next. Almost everybody gets a quick answer, but newer requests pass the contract ${times(r.passed)}. On a busy day it might never get its turn.`
      : 'The smallest waiting request goes next. With two workers the contract starts at once, so nobody passes it and the rule hardly matters.'},
    {id: 'simple', title: 'Shortest first, with a limit', text: r => r.passed
      ? `The smallest goes next, until somebody has been passed ${times(s.cap)}. Then it is their turn, whatever their size. Fewer quick answers, but nobody is forgotten.`
      : s.workers === 2 ? 'With two workers nobody passes the contract, so the limit is never reached.' : 'With a limit of 0 nobody may be passed. This is arrival order again.'},
  ];
  const steps = h('ol', {class: 'story-steps', 'aria-label': 'Choose the rule'});
  const capOut = h('output', {class: 'story-cap-n'}, s.cap);
  const bump = d => h('button', {type: 'button', class: 'btn', 'aria-label': d < 0 ? 'Lower the limit' : 'Raise the limit', onclick: () => setCap(s.cap + d)}, d < 0 ? '−' : '+');
  const less = bump(-1), more = bump(1);
  const capBox = h('div', {class: 'story-cap', role: 'group', 'aria-label': 'Limit'}, h('span', {}, 'Limit'), less, capOut, more);
  for (const [i, r] of RULES.entries()) {
    r.score = h('span', {class: 'story-score'}); r.body = h('p', {class: 'story-text'});
    r.btn = h('button', {type: 'button', onclick: () => setRule(r.id)}, h('span', {class: 'story-n', 'aria-hidden': 'true'}, i + 1), h('span', {class: 'story-title'}, r.title), r.score);
    r.li = h('li', {}, r.btn, h('div', {class: 'story-body'}, r.body, r.id === 'simple' && capBox)); steps.append(r.li);
  }
  const workers = segmented([{value: 1, label: 'One worker'}, {value: 2, label: 'Two workers'}], 1, v => { s.workers = v; change(); }, 'Number of workers');

  // ---- the numbers ----
  const big = label => { const n = h('b', {class: 'big'}), unit = h('span', {class: 'story-unit'}); return {n, unit, el: h('div', {class: 'story-num'}, h('p', {}, n, unit), h('p', {class: 'label'}, label))}; };
  const onTime = big('saw a first word within one second'), longest = big('was the longest wait for a first word'), passed = big('newer requests went ahead of the contract');
  setText(onTime.unit, ' of ' + N);

  // ---- the strips ----
  const rows = LIST.map(([, input, , name], i) => {
    const w = h('i', {class: 'p-wait'}), r = h('i', {class: 'p-read'}), o = h('i', {class: 'p-write'}), num = h('span', {class: 'fig-num', 'aria-hidden': 'true'}), sr = h('span', {class: 'sr'});
    return {w, r, o, num, sr, li: h('li', {class: 'fig-row' + (i === HUGE ? ' is-huge' : '')}, h('span', {class: 'fig-name'}, h('span', {}, name), h('small', {}, int(input))), h('div', {class: 'fig-strip', 'aria-hidden': 'true'}, w, r, o), num, sr)};
  });
  const lanes = [1, 2].map(n => {
    const doing = h('small', {}), plot = h('div', {class: 'fig-strip', 'aria-hidden': 'true'});
    const blocks = LIST.map(() => { const r = h('i', {class: 'p-read'}), o = h('i', {class: 'p-write'}); plot.append(r, o); return {r, o}; });
    return {doing, blocks, el: h('div', {class: 'fig-row fig-lane'}, h('span', {class: 'fig-name'}, h('b', {}, 'Worker ' + n), doing), plot, h('span', {}))};
  });
  const range = h('input', {type: 'range', class: 'fig-range', min: '0', max: String(domain), step: '10', value: '0', 'aria-label': 'Time', oninput: e => { stop(); seek(+e.target.value); }});
  const play = h('button', {type: 'button', class: 'btn btn-primary story-play', onclick: () => s.playing ? stop() : start()}, 'Play');
  const ticks = h('div', {class: 'fig-ticks', 'aria-hidden': 'true'}), grid = h('div', {class: 'fig-grid'});
  for (let v = 0; v <= domain; v += 1000) { ticks.append(h('span', {style: {left: x(v)}}, v / 1000 + (v ? '' : ' s'))); grid.append(h('i', {style: {left: x(v)}})); }
  const veil = h('div', {class: 'fig-veil'}), flag = h('span', {class: 'fig-flag'}), now = h('div', {class: 'fig-now'}, flag);
  const over = h('div', {class: 'fig-over', 'aria-hidden': 'true'}, veil, now);
  const body = h('div', {class: 'fig-body'}, grid, h('div', {}, lanes.map(l => l.el)), h('ol', {class: 'fig-list', 'aria-label': 'The requests, in the order they arrived'}, rows.map(r => r.li)), over);
  const key = (cls, text) => h('span', {class: 'key'}, h('i', {class: cls}), text);
  const figure = h('figure', {class: 'fig'},
    h('div', {class: 'fig-row fig-axis'}, play, h('div', {class: 'fig-scrub'}, ticks, range), h('span', {class: 'fig-num-head'}, 'First word after')), body,
    h('figcaption', {class: 'fig-key'}, key('p-wait', 'waiting'), key('p-read', 'reading the prompt'), key('p-write', 'writing the answer'),
      h('span', {class: 'quiet'}, 'Sizes are in tokens, the pieces of words a model reads. 100 tokens are about 75 words.')));

  // Dragging anywhere on the strips moves the line too.
  const plotTime = e => { const b = over.getBoundingClientRect(); return domain * (e.clientX - b.left) / b.width; };
  let dragging = false;
  body.addEventListener('pointerdown', e => { const b = over.getBoundingClientRect(); if (e.button || e.clientX < b.left - 4 || e.clientX > b.right + 4) return; dragging = true; body.setPointerCapture(e.pointerId); stop(); seek(plotTime(e)); });
  body.addEventListener('pointermove', e => { if (dragging) seek(plotTime(e)); });
  for (const t of ['pointerup', 'pointercancel']) body.addEventListener(t, () => { dragging = false; });

  // ---- drawing ----
  const place = (el, a, b) => { el.style.left = x(a); el.style.width = x(Math.max(0, b - a)); };
  function layout() {
    const r = run();
    rows.forEach((row, i) => {
      const q = r.rows[i], wait = q.first - q.arrival; place(row.w, q.arrival, q.start); place(row.r, q.start, q.first); place(row.o, q.first, q.finish);
      setText(row.sr, `${int(LIST[i][1])} tokens. Arrived at ${sec(q.arrival)}. First word after ${sec(wait)}${wait > GOAL ? ', later than one second' : ''}.`);
    });
    lanes.forEach((lane, n) => { lane.el.hidden = n >= s.workers; lane.blocks.forEach((b, i) => { const q = r.rows[i], mine = (q.worker ?? 0) === n; b.r.hidden = b.o.hidden = !mine; if (mine) { place(b.r, q.start, q.first); place(b.o, q.first, q.finish); } }); });
    for (const rule of RULES) {
      const mine = run(rule.id), on = rule.id === s.rule;
      rule.li.classList.toggle('on', on); rule.btn.setAttribute('aria-pressed', String(on));
      setText(rule.score, `${mine.onTime} of ${N} in time, longest wait ${sec(mine.longest)}`); setText(rule.body, rule.text(mine));
    }
    setText(capOut, s.cap); less.disabled = s.cap <= 0; more.disabled = s.cap >= N - 2;
  }
  function seek(t) { s.t = Math.max(0, Math.min(domain, t)); paint(); }
  function paint() {
    const r = run(), t = s.t;
    veil.style.left = now.style.left = x(t); setText(flag, (t / 1000).toFixed(1)); flag.dataset.side = t > domain * .93 ? 'left' : '';
    if (Math.abs(+range.value - t) > 5) range.value = String(t);
    range.setAttribute('aria-valuetext', (t / 1000).toFixed(1) + ' seconds');
    let good = 0, worst = 0;
    rows.forEach((row, i) => {
      const q = r.rows[i], here = t >= q.arrival, spoke = t >= q.first, wait = Math.min(t, q.first) - q.arrival;
      row.li.dataset.state = !here ? 'later' : !spoke ? 'waiting' : 'done';
      setText(row.num, here ? sec(wait) : ''); row.num.classList.toggle('late', here && wait > GOAL);
      if (spoke && wait <= GOAL) good++;
      if (here) worst = Math.max(worst, wait);
    });
    lanes.forEach((lane, n) => { const i = r.rows.findIndex(q => (q.worker ?? 0) === n && t >= q.start && t < q.finish); setText(lane.doing, i < 0 ? 'free' : t < r.rows[i].first ? 'reading' : 'writing'); });
    setText(onTime.n, good); setText(longest.n, (worst / 1000).toFixed(1)); setText(longest.unit, ' s'); longest.n.classList.toggle('late', worst > GOAL);
    setText(passed.n, overtakes(r.rows, t));
    setText(play, s.playing ? 'Pause' : t >= r.end ? 'Play again' : 'Play');
  }
  function change() {
    layout(); if (!s.playing && s.t > 0) s.t = Math.max(s.t, run().end); paint();
    const r = run(); announce(`${RULES.find(q => q.id === s.rule).title}. ${r.onTime} of ${N} saw a first word within one second. The longest wait was ${sec(r.longest)}.`);
  }
  const setRule = id => { s.rule = id; change(); };
  const setCap = n => { s.cap = Math.max(0, Math.min(N - 2, n)); change(); };

  // ---- playback, in real time: one second on screen is one second for the people waiting ----
  let raf = 0, last = 0;
  function frame(at) { const dt = Math.max(0, Math.min(100, at - last)), end = run().end; last = at; if (s.t + dt >= end) { s.t = Math.max(s.t, end); s.playing = false; paint(); return; } s.t += dt; paint(); raf = requestAnimationFrame(frame); }
  function start() { if (s.t >= run().end) s.t = 0; s.playing = true; last = performance.now(); paint(); cancelAnimationFrame(raf); raf = requestAnimationFrame(frame); }
  function stop() { if (!s.playing) return; s.playing = false; cancelAnimationFrame(raf); paint(); }

  layout(); if (reducedMotion()) s.t = run().end; paint();
  const el = h('div', {class: 'story'}, h('div', {class: 'story-side'}, steps, workers), h('div', {class: 'story-main'}, h('div', {class: 'story-nums'}, onTime.el, longest.el, passed.el), figure));
  // Play once when the figure is first seen, so that nobody has to guess that it moves.
  const seen = new IntersectionObserver(es => { if (es.some(e => e.isIntersecting)) { seen.disconnect(); if (!reducedMotion() && s.t === 0) start(); } }, {threshold: .3});
  seen.observe(body);
  return {el, destroy() { stop(); seen.disconnect(); }};
}
