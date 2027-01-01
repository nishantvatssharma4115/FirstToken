// Worker fleet: which worker process has which request, why that one, and what became of the requests of a process that was lost.
import {h, clear, setText, reconcile, segmented, announce, source} from '../lib/dom.mjs';
import {ms, int} from '../lib/format.mjs';
import {api} from '../lib/api.mjs';
import {live, onState, onEvent, onConn, refresh} from '../lib/live.mjs';
import {fleet, onFleet, refreshFleet, knownNow} from '../lib/fleet-live.mjs';
import {capacity, capacityText, groups, stateText as workerState, speedText, contactText, jobsOf, waitingGroups, STRATEGIES, strategyName, ROUTING_LIMIT, isConnected, plural} from '../lib/fleet.mjs';
import {workerName} from '../lib/events.mjs';
import {openInspector, jobName, stateText} from '../components/inspector.mjs';
import {laneFigure, laneKey, mark} from '../components/lanes.mjs';
import {fleetLog} from '../components/fleet-log.mjs';

const SPANS = [{value: '30000', label: 'Last 30 s'}, {value: '120000', label: 'Last 2 min'}, {value: 'all', label: 'Everything kept'}];
const START = 'node fleet/launcher.mjs', command = text => h('p', {class: 'real-cmd', tabindex: '0', role: 'region', 'aria-label': 'Command'}, h('code', {}, text));
const kept = {worker: '', id: '', trouble: false, span: '30000'}; // the filters stay while the visitor looks at another page

export default {mount(root, {arg}) {
  let drawn = false, insp = null, frame = 0, mode = null, sending = false, strategies = '';
  const off = [], now = () => knownNow(); if (arg) kept.id = arg;

  /* ---------- skeleton, built once ---------- */
  const tag = h('span', {}), lede = h('p', {class: 'lede'}, 'Asking the coordinator who works for it.'), banner = h('div', {class: 'note live-banner', dataset: {kind: 'bad'}, role: 'alert', hidden: true}), recovery = h('div', {class: 'note fl-recovery', hidden: true}), body = h('div', {'aria-busy': 'true'}, h('div', {class: 'wrap'}, h('div', {class: 'skeleton fl-skeleton'})));
  root.append(h('section', {class: 'wrap live-head'}, h('div', {}, h('h1', {}, 'Worker fleet'), tag), lede), h('div', {class: 'wrap stack'}, banner, recovery), body);

  // what can happen now
  const can = h('p', {class: 'lb-next'}), room = h('p', {class: 'lb-why'}), nFree = h('b', {class: 'big'}, '–'), nWait = h('b', {class: 'big'}, '–'), nBusy = h('b', {class: 'big'}, '–'), why = h('ul', {class: 'fl-why'});
  const board = h('section', {class: 'board live-board fl-board', 'aria-label': 'The fleet now'}, h('div', {class: 'wrap'}, h('div', {class: 'lb-top fl-top'}, h('div', {class: 'lb-say'}, h('p', {class: 'label'}, 'Worker processes that can take work now'), can, room),
    ...[[nFree, 'free places'], [nWait, 'waiting'], [nBusy, 'being served']].map(([n, t]) => h('div', {class: 'lb-count'}, h('p', {}, n), h('p', {class: 'label'}, t)))), why));

  // requests on one axis
  const figure = laneFigure({onPick: inspect, onResize: render}), key = h('ul', {class: 'key'}), byWorker = h('select', {onchange: e => { kept.worker = e.target.value; render(); }}), byJob = h('select', {onchange: e => { kept.id = e.target.value; render(); }});
  const only = h('input', {type: 'checkbox', checked: kept.trouble, onchange: e => { kept.trouble = e.target.checked; render(); }}), every = h('button', {type: 'button', class: 'btn btn-quiet', onclick: () => { Object.assign(kept, {worker: '', id: '', trouble: false}); only.checked = false; render(); byWorker.focus(); }}, 'Show all again');
  const burstMsg = h('p', {class: 'small live-msg', role: 'alert'}), burstBtn = () => h('button', {type: 'button', class: 'btn', dataset: {burst: ''}, onclick: burst}, 'Send ten requests');
  const quiet = h('div', {class: 'empty'}), quietText = h('p', {}), quietMore = h('p', {class: 'quiet'}), quietBtn = burstBtn(); quiet.append(h('h3', {}, 'No request to show'), quietText, quietMore, quietBtn);
  const requests = h('section', {class: 'wrap section'}, h('div', {class: 'head'}, h('h2', {}, 'Requests on their way'), h('p', {class: 'quiet'}, 'Each row is one request. Its bars carry the number of the worker that had it. If a worker is lost, its bar breaks off, and another bar shows who took over. If there is no other bar, the line below says why.')),
    h('div', {class: 'fl-tools'}, h('label', {class: 'field'}, h('span', {}, 'Worker'), byWorker), h('label', {class: 'field'}, h('span', {}, 'Request'), byJob), segmented(SPANS, kept.span, v => { kept.span = v; render(); }, 'Time shown'), h('label', {class: 'fail-only'}, only, 'Only with problems'), every), key, figure.el, quiet, h('div', {class: 'row fl-foot'}, burstBtn(), h('p', {class: 'small quiet'}, 'Ten made up requests. This empties the queue first.')), burstMsg);

  // processes
  const families = h('div', {class: 'fl-groups'}), nobody = h('div', {class: 'empty', hidden: true}, h('h3', {}, 'No worker process is connected'), h('p', {}, 'The coordinator is running and takes requests, but nobody can work on them. They wait until the queue is full.'), h('p', {}, 'Start a synthetic worker in another terminal, in the project folder:'), command('node fleet/worker.mjs --kind synthetic --id w1 --places 2'), h('p', {class: 'quiet'}, 'It connects by itself and appears here. Stop and start it as often as you like.'));
  const processes = h('section', {class: 'wrap section'}, h('div', {class: 'head'}, h('h2', {}, 'Worker processes'), h('p', {class: 'quiet'}, 'All of them run on this one computer. Several processes are not several computers or graphics cards. They show how work is shared out and rescued, not how a system gets faster.')), nobody, families);

  // story and routing
  const story = fleetLog({cls: 'fl-log'}), storyNote = h('p', {class: 'small quiet'}), routes = h('div', {}), routeWhat = h('p', {}), routeMsg = h('p', {class: 'small live-msg', role: 'alert'});
  const below = h('section', {class: 'wrap section fl-two'}, h('div', {class: 'stack'}, h('h2', {}, 'What happened'), storyNote, story.el), h('div', {class: 'stack'}, h('h2', {}, 'Who gets the next request'), h('p', {class: 'quiet'}, 'The rule of the queue picks the request. This setting picks the process.'), routes, routeWhat, h('p', {class: 'note small'}, ROUTING_LIMIT), routeMsg, h('p', {class: 'small'}, h('a', {href: '#/live'}, 'Change the rule of the queue'), ' or ', h('a', {href: '#/failures/fleet'}, 'break something on purpose'), '.')));
  const full = [board, requests, processes, below];
  const single = () => h('section', {class: 'wrap section real-mock'}, h('div', {class: 'stack'}, h('h2', {}, 'Everything runs in one process now'), h('p', {}, 'The queue and its workers live in the same program. That is the normal mode, and nothing is wrong. There are no separate worker processes, so none of them can be shown or lost.'),
    h('p', {}, 'To see several worker processes, stop the gateway and start this in the project folder:'), command(START), h('p', {class: 'quiet'}, 'It starts a coordinator and three synthetic workers on this computer. They compute nothing and only wait, so no model is needed. Ctrl-C stops all of them.')),
  h('div', {class: 'stack'}, h('h3', {}, 'What you can see then'), h('ul', {class: 'fl-list'}, h('li', {}, 'Which process has which request, and why it was chosen.'), h('li', {}, 'What happens to a request when its process dies.'), h('li', {}, 'Why some requests are started again and others are not.')), h('p', {class: 'small'}, 'Without the demonstration workers, ', h('code', {}, 'node serve.js --fleet'), ' starts the coordinator alone.')));

  /* ---------- actions ---------- */
  function inspect(id) { insp?.close(); insp = openInspector({api, id, onCancel: cancel, onClose: () => { insp = null; }}); }
  async function cancel(id) { try { await api.del('/v1/jobs/' + encodeURIComponent(id)); announce(jobName(id) + ' was cancelled.'); } catch (e) { announce(e.status === 409 ? jobName(id) + ' had already finished.' : e.message); } refresh(); }
  async function burst() {
    if (sending) return; sending = true; setText(burstMsg, ''); gate();
    try { await api.post('/v1/demo/burst', {scenario: 'mixed'}); Object.assign(kept, {id: ''}); announce('Ten requests joined the queue.'); } catch (e) { setText(burstMsg, e.message); } finally { sending = false; gate(); refresh(); refreshFleet(); }
  }
  async function route(strategy) {
    setText(routeMsg, '');
    try { await api.post('/v1/fleet/routing', {strategy}); announce(`New requests are now given out by: ${strategyName(strategy)}.`); } catch (e) { setText(routeMsg, `The setting was not changed. ${e.message}`); }
    await refreshFleet(); routes.firstChild?.setValue?.(fleet.state?.routing);
  }
  const gate = () => { for (const b of root.querySelectorAll('[data-burst]')) b.disabled = sending || live.conn !== 'open'; };

  /* ---------- drawing ---------- */
  const refs = new WeakMap(), pick = (id, label) => h('button', {type: 'button', class: 'lb-name', onclick: () => inspect(id)}, label);
  function makeWorker(w) {
    const c = {mark: mark(w.workerId, 'fl-big'), state: h('b', {}), places: h('span', {class: 'fl-places', role: 'img'}), jobs: h('ul', {class: 'fl-jobs'}), idle: h('span', {class: 'quiet small'}), kind: h('small', {class: 'quiet'}), facts: {}};
    const fact = (k, label) => h('div', {}, h('dt', {class: 'label'}, label), c.facts[k] = h('dd', {}));
    const li = h('li', {class: 'fl-worker'}, c.mark, h('div', {class: 'fl-who'}, h('button', {type: 'button', class: 'lb-name', title: 'Show only this worker above', onclick: () => { kept.worker = kept.worker === w.workerId ? '' : w.workerId; render(); requests.scrollIntoView({block: 'nearest'}); announce(kept.worker ? `Only requests of ${workerName(w.workerId)}.` : 'All workers.'); }}, workerName(w.workerId)), c.kind),
      h('div', {class: 'fl-now'}, c.state, c.places, c.jobs, c.idle), h('dl', {class: 'fl-facts'}, fact('done', 'Done'), fact('failed', 'Failed'), fact('lost', 'Lost'), fact('contact', 'Last contact'), fact('speed', 'Speed'), fact('models', 'Models')));
    refs.set(li, c); return li;
  }
  function fillWorker(li, w) {
    const c = refs.get(li), jobs = jobsOf(w, fleet.state), held = Math.max(jobs.length, w.active || 0), age = w.lastContactMs;
    li.dataset.state = w.state; setText(c.state, workerState(w)); setText(c.kind, `${w.kind === 'synthetic' ? 'Synthetic' : 'Model server'}, process ${w.incarnation ?? 'not known'}`);
    const places = isConnected(w) ? w.places : 0; if (c.places.children.length !== places) clear(c.places).append(...Array.from({length: places}, () => h('i', {}))); c.places.hidden = !places;
    [...c.places.children].forEach((n, i) => { n.className = i < held ? 'full' : ''; }); c.places.setAttribute('aria-label', `${int(Math.min(held, places))} of ${plural(places, 'place')} taken`);
    reconcile(c.jobs, jobs, j => j.attempt ?? j.id, j => h('li', {}, pick(j.id, jobName(j.id)), h('span', {class: 'small'})), (n, j) => {
      const job = live.state?.jobs?.find(x => x.id === j.id), doing = j.state === 'stopping' ? 'being stopped' : j.state === 'lost' ? 'lost, its place is not free yet' : j.accepted === false ? 'handed over, not confirmed yet' : !job ? 'being worked on' : job.state === 'queued' ? 'handed over' : ['running', 'streaming'].includes(job.state) ? stateText(job) : `${stateText(job)}, the worker is letting go`;
      setText(n.lastChild, `${doing}${Number.isFinite(j.sinceMs) ? `, for ${ms(Math.floor((j.sinceMs + performance.now() - fleet.receivedAt) / 100) * 100)}` : ''}`);
    });
    c.jobs.hidden = !jobs.length; c.idle.hidden = jobs.length > 0; setText(c.idle, isConnected(w) ? 'No request right now.' : 'Kept here for a while, so that its past can be read.');
    const f = c.facts; setText(f.done, int(w.done)); setText(f.failed, int(w.failed)); setText(f.lost, int(w.lost)); f.lost.classList.toggle('late', w.lost > 0);
    setText(f.contact, contactText(Number.isFinite(age) ? age : null)); setText(f.speed, speedText(w.speed)); setText(f.models, (w.models ?? []).join(', ') || 'none');
  }
  function makeGroup() { const title = h('h3', {}), note = h('p', {class: 'small quiet'}), list = h('ul', {class: 'fl-workers'}), el = h('section', {class: 'fl-group'}, h('div', {class: 'fl-server'}, title, note), list); refs.set(el, {title, note, list}); return el; }
  function fillGroup(el, g) {
    const c = refs.get(el), b = g.backend; el.dataset.shared = String(g.shared); setText(c.title, g.title);
    setText(c.note, [g.note, b && Number.isFinite(b.places) && (g.shared || b.held) ? `${int((b.active || 0) + (b.held || 0))} of ${int(b.places)} in use${b.held ? `, ${int(b.held)} of them by a worker that was lost` : ''}.` : ''].filter(Boolean).join(' ')); c.note.hidden = !c.note.textContent;
    reconcile(c.list, g.workers, w => w.workerId, makeWorker, fillWorker);
  }
  function options(sel, list, value) {
    const k = list.map(o => o.join('\n')).join('\t'); if (sel.dataset.k !== k && document.activeElement !== sel) { sel.dataset.k = k; clear(sel).append(...list.map(([v, t]) => h('option', {value: v}, t))); }
    if (sel.value !== value) { if (![...sel.options].some(o => o.value === value)) sel.append(h('option', {value}, value.startsWith('job') ? jobName(value) : workerName(value))); sel.value = value; }
  }
  function paintRoutes(f) {
    const ids = (f.strategies?.length ? f.strategies : [f.routing]).map(s => s.id ?? s), k = ids.join();
    if (k !== strategies) { strategies = k; clear(routes).append(segmented(ids.map(id => ({value: id, label: strategyName(id)})), f.routing, route, 'How a process is chosen')); }
    else if (!routes.contains(document.activeElement)) routes.firstChild.setValue(f.routing);
    setText(routeWhat, STRATEGIES[f.routing]?.[1] ?? '');
  }
  function paintStory() {
    story.update(e => (!kept.worker || e.worker === kept.worker) && (!kept.id || e.job === kept.id) && (!kept.trouble || e.loud || e.bad), [kept.worker, kept.id, kept.trouble].join());
    setText(storyNote, `Newest first. The time counts from the moment this page began to listen.${kept.worker || kept.id || kept.trouble ? ' The filters above apply here too.' : ''}`);
  }
  function paintMode(f) {
    const want = f.mode === 'fleet' ? 'fleet' : 'single'; if (want === mode) return; mode = want; body.removeAttribute('aria-busy');
    clear(body).append(...(want === 'fleet' ? full : [single()])); strategies = ''; clear(tag);
    if (want === 'fleet') { const real = f.kind === 'real'; tag.append(source(real ? 'real' : 'synthetic')); setText(lede, real ? 'One coordinator keeps the queue. Separate worker processes pass the requests to a model on this computer.' : 'One coordinator keeps the queue. Separate worker processes take the requests. They are synthetic: they wait as long as a model would need and write filler text.'); }
    else setText(lede, 'One coordinator can share its queue among several worker processes, and go on when one of them dies.');
    gate();
  }
  function render() { if (!frame) frame = requestAnimationFrame(() => { frame = 0; draw(); }); }
  function draw() {
    const f = fleet.state; if (!f) return; paintMode(f); if (mode !== 'fleet') return;
    const c = capacity(f), s = live.state, log = fleet.log, t = now(), ids = f.workers.map(w => w.workerId), waiting = s?.queued ?? [];
    setText(can, `${int(c.ready)} of ${int(c.connected)}`); setText(room, capacityText(c)); setText(nFree, int(c.free)); setText(nWait, s ? int(waiting.length) : '–'); setText(nBusy, s ? int(s.running.length) : '–');
    reconcile(why, waitingGroups(waiting, f, log.job, t), g => g.code, () => h('li', {}, h('b', {}), h('span', {})), (n, g) => { setText(n.firstChild, `${plural(g.ids.length, 'request')} waiting: ${g.title.charAt(0).toLowerCase() + g.title.slice(1)}.`); setText(n.lastChild, `${g.text} ${g.ids.length > 6 ? `${g.ids.slice(0, 6).map(jobName).join(', ')} and ${int(g.ids.length - 6)} more.` : g.ids.map(jobName).join(', ') + '.'}`); });
    why.hidden = !waiting.length;
    options(byWorker, [['', 'All workers'], ...ids.map(id => [id, workerName(id)])], kept.worker); options(byJob, [['', 'All requests'], ...[...log.jobs.keys()].reverse().map(id => [id, jobName(id)])], kept.id);
    every.hidden = !kept.worker && !kept.id && !kept.trouble;
    const kk = ids.join(); if (key.dataset.k !== kk) { key.dataset.k = kk; clear(key).append(...laneKey(ids)); }
    lanesNow(t); nobody.hidden = c.connected > 0; reconcile(families, groups(f), g => g.id, makeGroup, fillGroup);
    paintRoutes(f); paintStory();
    const r = f.recovery, parts = r ? [r.restored && `${plural(r.restored, 'request')} came back and went on.`, r.resubmit && `${plural(r.resubmit, 'request')} must be sent again, because the text was never stored.`, r.interrupted && `${plural(r.interrupted, 'request')} had already shown text and ${r.interrupted === 1 ? 'was' : 'were'} not started again.`, r.exhausted && `${plural(r.exhausted, 'request')} had used all attempts and failed.`].filter(Boolean) : [];
    recovery.hidden = !parts.length; if (parts.length) { const text = `After its last start, the coordinator found open requests in its store. ${parts.join(' ')}`; if (recovery.textContent !== text) setText(recovery, text); }
    if (insp) insp.update(s?.jobs.find(j => j.id === insp.id)); drawn = true;
  }
  function lanesNow(t) {
    const span = kept.span === 'all' ? null : Number(kept.span), n = figure.update(fleet.log, t, {worker: kept.worker || null, id: kept.id || null, trouble: kept.trouble, span}, fleet.state?.times);
    figure.el.hidden = key.hidden = !n; quiet.hidden = n > 0; if (n) return;
    const any = fleet.log.jobs.size > 0; setText(quietText, any ? 'Requests have been here, but none of them fits the filters or the time shown.' : 'Nobody has sent a request since the queue was last emptied.'); setText(quietMore, any ? 'Choose another filter, or show everything again.' : 'Send ten made up requests and watch which process takes which of them.'); quietBtn.hidden = any;
  }
  // Between two reports only the bars and the counting numbers move.
  function tick() {
    if (!drawn || mode !== 'fleet' || document.hidden) return;
    if (live.conn === 'open' && [...fleet.log.jobs.values()].some(r => r.end === null)) lanesNow(now()); insp?.tick();
  }
  function paintConn(c) {
    if (c === 'open') { if (!banner.hidden) announce('The coordinator answers again.'); banner.hidden = true; refreshFleet(); }
    else if (c === 'lost') {
      clear(banner).append(h('p', {}, h('b', {}, 'The coordinator is not answering. Trying again.')), h('p', {}, fleet.state || live.state ? 'You are looking at the last known state. Requests that were running may have been lost, and this page will say so as soon as it knows.' : ['Start it in the project folder with ', h('code', {}, START), '. This page connects by itself.'])); banner.hidden = false;
      if (!fleet.state) { setText(lede, 'One coordinator can share its queue among several worker processes.'); body.removeAttribute('aria-busy'); clear(body); mode = null; }
    }
    board.classList.toggle('stale', c !== 'open'); figure.el.classList.toggle('stale', c !== 'open'); gate(); render();
  }
  off.push(onConn(paintConn), onState(render), onEvent(ev => { render(); if (ev.type === 'attempt_lost') announce(fleet.log.story[0]?.text ?? ''); }), onFleet(render));
  const timer = setInterval(tick, 200);
  return () => { clearInterval(timer); cancelAnimationFrame(frame); off.forEach(f => f()); figure.destroy(); insp?.close(); };
}};
