// Live comparisons: the same burst is sent through the real queue once per rule, one rule after the other, and stored.
import {h, clear, source, announce} from '../lib/dom.mjs';
import {api, download} from '../lib/api.mjs';
import {ms, int, when} from '../lib/format.mjs';
import {figure, badge, trips, phaseKey} from '../lib/charts.mjs';
import {studySection} from '../components/prediction.mjs';

const LETTERS = 'ABCDEFGH', METRICS = [['firstTextMs', 'Time to first text'], ['waitMs', 'Time waiting'], ['totalMs', 'Time to the full answer']], metricName = m => METRICS.find(x => x[0] === m)?.[1] || m;
const list = v => Array.isArray(v) ? v : [], label = (exp, p) => exp.summary?.[p]?.label || exp.labels?.[p] || p;
// Per-request rows. Older records keep only the start order of each rule, so the page says so instead of guessing.
const jobsOf = exp => list(exp.jobs ?? exp.result?.jobs), median = a => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); return s.length ? s[Math.ceil(s.length / 2) - 1] : null; };

export default {mount(root, {arg, navigate}) {
  let alive = true, policies = [], running = false;
  const listBox = h('div', {}), detail = h('div', {class: 'exp-detail'}), formBox = h('div', {}), say = h('p', {class: 'small', role: 'status'});
  root.append(h('div', {class: 'wrap section'},
    h('div', {class: 'head'}, h('h2', {}, 'Experiments'), h('p', {class: 'lede'}, 'Send the same requests through the real queue once for every rule, then compare the clocks. Each run is stored, so you can open it again or repeat it.'), h('p', {}, h('button', {class: 'btn', type: 'button', onclick: () => { const s = root.querySelector('.pre'); s.scrollIntoView({block: 'start'}); s.querySelector('h2').focus({preventScroll: true}); }}, 'Go to the measured study: does predicting the work help?'))),
    h('div', {class: 'exp'}, h('div', {class: 'stack'}, formBox, say, h('h3', {}, 'Stored runs'), listBox), detail)), studySection());

  function form() {
    const usable = policies.filter(p => p.live !== false), chosen = new Set(usable.filter(p => ['fifo', 'short', 'simple'].includes(p.id)).map(p => p.id)); if (chosen.size < 2) usable.slice(0, 2).forEach(p => chosen.add(p.id));
    const seed = h('input', {type: 'number', min: '0', max: '4294967295', step: '1', value: '7', required: true}), count = h('input', {type: 'number', min: '2', max: '40', step: '1', value: '12', required: true}), metric = h('select', {}, METRICS.map(([v, t]) => h('option', {value: v}, t))), name = h('input', {type: 'text', maxlength: '80', placeholder: 'Optional'});
    const go = h('button', {class: 'btn btn-primary', type: 'submit'}, 'Run comparison');
    clear(formBox).append(h('form', {class: 'exp-form stack', onsubmit: async e => {
      e.preventDefault(); if (running) return; if (chosen.size < 2) { tell('Choose at least two rules to compare.', true); return; }
      running = true; go.disabled = true; go.textContent = 'Running'; tell('Running each rule in turn. This takes a few seconds.');
      try { const exp = await api.post('/v1/experiments', {policies: usable.map(p => p.id).filter(id => chosen.has(id)), seed: Number(seed.value), count: Number(count.value), metric: metric.value, ...(name.value.trim() ? {label: name.value.trim()} : {})}); if (!alive) return; tell('Finished and stored.'); announce('Comparison finished'); await loadList(); navigate('experiments/' + exp.id); show(exp); }
      catch (x) { if (alive) tell(x.message, true); } finally { running = false; go.disabled = false; go.textContent = 'Run comparison'; }
    }}, h('fieldset', {class: 'exp-rules'}, h('legend', {}, 'Rules to compare'), usable.map(p => h('label', {}, h('input', {type: 'checkbox', checked: chosen.has(p.id), onchange: e => { e.target.checked ? chosen.add(p.id) : chosen.delete(p.id); }}), p.label))),
      h('div', {class: 'exp-two'}, h('label', {class: 'field'}, h('span', {}, 'Requests'), count), h('label', {class: 'field'}, h('span', {}, 'Arrivals no.'), seed)), h('label', {class: 'field'}, h('span', {}, 'Judge by'), metric), h('label', {class: 'field'}, h('span', {}, 'Name'), name), go));
  }
  const tell = (t, bad) => { say.textContent = t; say.classList.toggle('exp-bad', Boolean(bad)); };

  async function loadList(first = false) {
    try {
      const {experiments} = await api.get('/v1/experiments'), all = list(experiments); if (!alive) return;
      clear(listBox).append(all.length ? h('ul', {class: 'exp-list'}, all.map(e => h('li', {}, h('a', {href: '#/experiments/' + e.id, 'aria-current': e.id === arg ? 'true' : null}, h('b', {}, e.label || `${list(e.policies).length} rules, ${int(list(e.burst).length || e.count)} requests`), h('span', {class: 'small quiet'}, `${when(e.savedAt || e.createdAt)}, arrivals no. ${e.seed ?? 'built in'}`)), source(e.mock === false ? 'real' : 'synthetic')))) : h('div', {class: 'empty'}, h('p', {}, 'Nothing stored yet. Choose the rules above and run the first comparison.')));
      if (first && !arg) all.length ? open(all[0].id) : idle();
    } catch (x) { if (alive) clear(listBox).append(trouble(x, start)); }
  }
  const idle = () => clear(detail).append(h('div', {class: 'empty'}, h('h3', {}, 'No run is open'), h('p', {}, 'Run a comparison and its results appear here, request by request.')));
  async function open(id) {
    clear(detail).append(h('div', {class: 'skeleton exp-sk'}));
    try { const e = await api.get('/v1/experiments/' + encodeURIComponent(id)); if (alive) show(e); }
    catch (x) { if (alive) clear(detail).append(x.status === 404 ? h('div', {class: 'empty'}, h('h3', {}, 'This run is not stored any more'), h('p', {}, 'It may have been deleted. Open another one from the list.')) : trouble(x, () => open(id))); }
  }

  function show(e) {
    const pols = list(e.policies), jobs = jobsOf(e), metric = e.metric || 'firstTextMs', note = h('p', {class: 'small', role: 'status'});
    const wins = pols.map(p => e.summary?.[p]?.wins ?? 0), top = Math.max(0, ...wins), who = pols.filter((_, i) => wins[i] === top), med = p => jobs.length ? median(jobs.map(j => j.results?.[p]?.[metric])) : metric === 'waitMs' ? e.summary?.[p]?.medianWaitMs : e.summary?.[p]?.medianFirstTextMs;
    const replay = h('button', {class: 'btn', type: 'button', onclick: async () => { replay.disabled = true; note.textContent = 'Sending the same requests again.'; try { const r = await api.post(`/v1/experiments/${encodeURIComponent(e.id)}/replay`), c = [r, r.comparison, r.replay].find(x => x && (x.orderMatches || x.deterministicMatch !== undefined || x.reproduced !== undefined)) || r, same = c.deterministicMatch ?? c.reproduced ?? (c.orderMatches ? Object.values(c.orderMatches).every(Boolean) : null); if (!alive) return;
      const off = c.orderMatches ? pols.filter(p => c.orderMatches[p] === false).map(p => label(e, p)) : [];
      note.textContent = same === true ? 'Repeated. Every rule started the requests in exactly the same order as before. The times differ a little, because they are measured.' : same === false ? `Repeated, but the order changed${off.length ? ' for ' + off.join(' and ') : ''}. Requests that arrive while a worker is freeing up can swap places.` : 'Repeated. The gateway did not say whether the order was the same.'; loadList(); } catch (x) { if (alive) note.textContent = x.message; } finally { replay.disabled = false; } }}, 'Repeat this run');
    const save = fmt => async () => { try { const t = await api.get(`/v1/experiments/${encodeURIComponent(e.id)}/export?format=${fmt}`); download(`firsttoken-${e.id}.${fmt}`, typeof t === 'string' ? t : JSON.stringify(t, null, 2), fmt === 'csv' ? 'text/csv' : 'application/json'); } catch (x) { note.textContent = x.message; } };
    const del = h('div', {class: 'row'}), ask = () => { const yes = h('button', {class: 'btn btn-danger', type: 'button', onclick: async () => { try { await api.del('/v1/experiments/' + encodeURIComponent(e.id)); if (!alive) return; announce('Deleted'); arg = null; navigate('experiments'); } catch (x) { note.textContent = x.message; } }}, 'Delete for good'); clear(del).append(h('span', {}, 'Delete this run? It cannot be brought back.'), yes, h('button', {class: 'btn', type: 'button', onclick: () => { calm(); del.firstChild.focus(); }}, 'Keep it')); yes.focus(); }, calm = () => clear(del).append(h('button', {class: 'btn btn-quiet', type: 'button', onclick: ask}, 'Delete')); calm();
    const timed = jobs.some(j => pols.some(p => Number.isFinite(j.results?.[p]?.totalMs))), end = Math.max(1, ...jobs.flatMap(j => pols.map(p => j.results?.[p]?.totalMs ?? 0)));
    const rows = p => jobs.map((j, i) => { const r = j.results?.[p] || {}, first = r.firstTextMs ?? null; return {id: i, name: j.label || String(i + 1), arrival: 0, input: j.inputTokens, start: r.waitMs ?? null, first, finish: r.totalMs ?? null, state: r.state}; });
    clear(detail).append(
      h('div', {class: 'row'}, h('h3', {class: 'exp-title'}, e.label || `${pols.length} rules, ${int(jobs.length || list(e.burst).length)} requests`), source(e.mock === false ? 'real' : 'synthetic')),
      h('p', {class: 'verdict'}, top ? `${who.map(p => label(e, p)).join(' and ')} ${who.length > 1 ? 'share' : 'had'} the best time for the most requests, ${top} of ${jobs.length || list(e.burst).length}.` : 'No rule came out ahead.'),
      h('p', {class: 'quiet'}, `Judged by ${metricName(metric).toLowerCase()}. ${when(e.savedAt || e.createdAt)}. A single small run shows what happened, not what usually happens.`),
      h('div', {class: 'exp-sum'}, pols.map((p, i) => h('div', {}, h('span', {class: 'who'}, badge(LETTERS[i], p === 'fifo'), h('b', {}, label(e, p))), h('span', {class: 'big'}, ms(med(p))), h('span', {class: 'small quiet'}, `median, best for ${int(wins[i])}, ${int(e.summary?.[p]?.done)} finished`)))),
      h('div', {class: 'row'}, replay, h('button', {class: 'btn', type: 'button', onclick: save('csv')}, 'Download CSV'), h('button', {class: 'btn', type: 'button', onclick: save('json')}, 'Download JSON'), del), note,
      timed ? h('section', {class: 'lab-block'}, h('h3', {}, 'The same requests under each rule'), h('p', {class: 'quiet'}, 'All requests arrive together at zero. One row is one request.'), phaseKey(), h('div', {class: 'multi'}, pols.map((p, i) => h('div', {}, h('h4', {}, badge(LETTERS[i], p === 'fifo'), label(e, p)), figure({draw: trips({rows: rows(p), to: end, label: 'Requests under ' + label(e, p)})}))))) : null,
      jobs.length ? h('section', {class: 'lab-block'}, h('h3', {}, 'Request by request'), h('div', {class: 'table-scroll', tabindex: 0, role: 'region', 'aria-label': 'Results for each request'}, h('table', {class: 'tt'}, h('caption', {}, `${metricName(metric)}. The best time in each row is bold.`), h('thead', {}, h('tr', {}, h('th', {scope: 'col'}, 'Request'), h('th', {scope: 'col', class: 'n'}, 'Prompt tokens'), pols.map((p, i) => h('th', {scope: 'col', class: 'n'}, h('span', {class: 'who exp-h'}, badge(LETTERS[i], p === 'fifo'), label(e, p)))))),
        h('tbody', {}, jobs.map((j, k) => h('tr', {}, h('th', {scope: 'row'}, j.label || k + 1), h('td', {class: 'n'}, int(j.inputTokens)), pols.map(p => { const r = j.results?.[p], v = r?.[metric]; return h('td', {class: 'n'}, r && r.state !== 'done' ? h('span', {class: 'exp-bad'}, r.state) : list(j.winners).includes(p) ? h('b', {}, ms(v)) : ms(v), r?.startOrder ? h('small', {class: 'quiet'}, ` started ${r.startOrder}`) : null); }))))))) : h('p', {class: 'note'}, 'This record keeps only the totals and the order in which requests started, not the time of each request. Repeat the run to see new times.'));
    for (const a of listBox.querySelectorAll('a')) a.getAttribute('href').endsWith('/' + e.id) ? a.setAttribute('aria-current', 'true') : a.removeAttribute('aria-current');
  }
  async function start() {
    clear(listBox).append(h('div', {class: 'skeleton exp-sk'})); if (!arg) idle();
    try { policies = list((await api.get('/v1/policies')).policies); if (!alive) return; form(); if (arg) open(arg).then(() => { if (alive && matchMedia('(max-width: 960px)').matches) detail.scrollIntoView({block: 'start'}); }); await loadList(true); }
    catch (x) { if (alive) { clear(formBox); clear(listBox).append(trouble(x, start)); clear(detail); } }
  }
  start();
  return () => { alive = false; };
}};
const trouble = (x, retry) => h('div', {class: 'empty'}, h('h3', {}, x.status === 0 || x.status === 404 ? 'The gateway is not answering' : 'That did not work'), h('p', {}, x.status === 0 || x.status === 404 ? 'Comparisons need the live queue. Start it in a terminal with "node serve.js", then try again. The policy lab works without it.' : x.message), h('div', {class: 'row'}, h('button', {class: 'btn', type: 'button', onclick: retry}, 'Try again'), h('a', {class: 'btn btn-quiet', href: '#/lab'}, 'Open the policy lab')));
