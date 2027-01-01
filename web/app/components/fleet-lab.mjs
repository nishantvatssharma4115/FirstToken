// The part of the Failure lab that stops, freezes and restarts real worker processes. Every experiment says what should happen before the
// click, and afterwards compares it with what the events reported, also when that is something else. Only processes that the launcher of
// this demonstration has started can be reached, and they are known by their worker name.
import {h, clear, setText, reconcile, segmented, announce, source} from '../lib/dom.mjs';
import {ms, int} from '../lib/format.mjs';
import {api} from '../lib/api.mjs';
import {live, onState, onEvent, onConn, refresh} from '../lib/live.mjs';
import {fleet, onFleet, refreshFleet} from '../lib/fleet-live.mjs';
import {capacity, stateText, isConnected, reading, READINGS, judgeLoss, judgeRestart, verdict, expectation, judgeAction, readingSize, plural} from '../lib/fleet.mjs';
import {workerName} from '../lib/events.mjs';
import {jobName, problem} from '../lib/requests.mjs';
import {fleetLog} from './fleet-log.mjs';
import {mark} from './lanes.mjs';

const LAUNCH = 'node fleet/launcher.mjs', lower = id => workerName(id).toLowerCase(), now = () => performance.now();
const SECRET = 'This sentence is private and must not be stored. ', SLOWER = 5, LONGEST = 30000;
const said = e => { const t = problem(e).replace(/\bw(\d+)\b/g, 'worker $1'); return t.charAt(0).toUpperCase() + t.slice(1); };
const lab = (action, more = {}) => api.post('/v1/fleet/lab', {action, ...more});

const EXPERIMENTS = [
  {id: 'before', title: 'A worker dies before any text was shown', about: 'One long request is sent. While its worker is still reading, you stop that worker.',
    expect: t => [`The coordinator cannot see the death. It notices the silence, and gives the worker up after about ${ms(t.leaseMs)}.`, 'Nobody has read any text yet, so the request goes back to the queue.', 'Another worker takes it. The request is finished with 2 attempts.'],
    send: 'Send the request', stop: w => w ? `Stop ${lower(w)} now` : 'Stop its worker'},
  {id: 'after', title: 'A worker dies after text was shown', about: `For this experiment all demonstration workers go ${SLOWER} times slower, so that there is time to act. One request is sent. At its first word, the page stops the worker that writes it.`,
    expect: t => [`The silence is noticed after about ${ms(t.leaseMs)}, as before.`, 'Some text has been shown. A second answer could say something else, and the person has already read the beginning of the first.', 'So the request fails with a clear reason. It is not started again, although other workers are free.'],
    send: 'Slow down and send the request', stop: w => w ? `Stop ${lower(w)} at the first word` : 'Stop its worker at the first word'},
  {id: 'restart', title: 'The coordinator starts again', about: 'Several requests are sent. Most of them only state a size. The last one has a private text. Then you end the coordinator itself, and it is started again.',
    expect: () => ['This page loses its connection for a moment and finds it again by itself.', 'Requests that only state a size are in the store. They come back and are finished.', 'The private text was never stored, so that request must be sent again. The page says so.', 'A request that had already shown text when the coordinator ended is not repeated.'],
    send: 'Send the requests', stop: () => 'End and restart the coordinator'},
];
const ACTIONS = [
  {id: 'drain', title: 'Empty a worker', label: w => `Empty ${w}`}, {id: 'resume', title: 'Give it work again', label: w => `Give ${w} work again`},
  {id: 'slow', title: 'Slow a worker down', label: w => `Slow down ${w}`, more: {factor: 4}}, {id: 'fast', title: 'Back to its own speed', label: w => `Normal speed for ${w}`, more: {factor: 1}, action: 'slow'},
  {id: 'isolate', title: 'Cut its connection', label: w => `Cut off ${w}`, timed: true, danger: true}, {id: 'freeze', title: 'Freeze a worker', label: w => `Freeze ${w}`, danger: true},
  {id: 'kill', title: 'Stop a worker', label: w => `Stop ${w}`, danger: true}, {id: 'restart', title: 'Start a worker again', label: w => `Restart ${w}`, danger: true, dead: true},
];

export function fleetLab(root, {src, lede}) {
  let run = null, acting = null, sending = false, alive = true, target = null, hold = 'long'; const off = [], changes = []; // changes: {worker, from, to, at}
  const times = () => ({suspectMs: 2500, selfStopMs: 5000, leaseMs: 6000, ...fleet.state?.times}), state = id => fleet.state?.workers.find(w => w.workerId === id);
  const holdMs = a => a === 'freeze' ? Math.min(LONGEST, times().leaseMs + 4000) : a !== 'isolate' ? 0 : hold === 'long' ? Math.min(LONGEST, times().leaseMs + 2000) : Math.round((times().suspectMs + times().selfStopMs) / 200) * 100;
  const ready = () => fleet.state?.mode === 'fleet' && fleet.state.launcher === true && live.conn === 'open' && !fleet.error;
  setText(lede, 'Stop, freeze and cut off real processes, and see which requests are rescued. Each experiment says first what should happen, and then what did.'); clear(src).append(source('synthetic'));

  /* ---------- skeleton ---------- */
  const banner = h('div', {class: 'fl-banner'}), exps = new Map(), rows = new Map();
  const judgeTable = () => h('table', {class: 'tt fl-judge'}, h('caption', {class: 'sr'}, 'What was expected and what happened'), h('thead', {}, h('tr', {}, ['What', 'Expected', 'What happened', 'Result'].map(t => h('th', {scope: 'col'}, t)))), h('tbody', {}));
  function experiment(e) {
    const c = {expect: h('ol', {class: 'fl-list'}), send: h('button', {type: 'button', class: 'btn', onclick: () => begin(e)}, e.send), stop: h('button', {type: 'button', class: 'btn btn-danger', disabled: true, onclick: () => strike(e)}, e.stop()), say: h('p', {class: 'small fl-status', role: 'status', tabindex: '-1'}), judge: judgeTable(), verdict: h('p', {class: 'fl-verdict'}), numbers: h('table', {class: 'tt fl-numbers'}), again: h('button', {type: 'button', class: 'btn', hidden: true}), box: h('div', {class: 'stack', hidden: true})};
    c.numbers.append(h('caption', {}, 'Measured before, during and after. The numbers are read from the coordinator.'), h('thead', {}, h('tr', {}, ['', 'Before', 'During', 'After'].map(t => h('th', {scope: 'col', class: t ? 'n' : null}, t)))), h('tbody', {}, READINGS.map(([k, t]) => h('tr', {dataset: {k}}, h('th', {scope: 'row'}, t), h('td', {class: 'n'}, '–'), h('td', {class: 'n'}, '–'), h('td', {class: 'n'}, '–')))));
    c.box.append(h('h4', {}, 'Expected and seen'), c.verdict, c.judge, c.numbers, c.again);
    const el = h('article', {class: 'fl-exp'}, h('h3', {}, e.title), h('p', {}, e.about), h('div', {class: 'note fl-expect'}, h('p', {}, h('b', {}, 'What should happen')), c.expect), h('div', {class: 'row'}, c.send, c.stop), c.say, c.box);
    exps.set(e.id, c); return el;
  }
  const who = h('select', {onchange: () => { target = who.value; paint(); }}), long = segmented([{value: 'short', label: 'Briefly'}, {value: 'long', label: 'Too long'}], hold, v => { hold = v; paint(); }, 'How long the connection is cut');
  function control(a) {
    const c = {words: h('p', {class: 'small'}), got: h('p', {class: 'small fl-got', hidden: true}), btn: h('button', {type: 'button', class: 'btn' + (a.danger ? ' btn-danger' : ''), onclick: () => act(a)}, a.title)};
    rows.set(a.id, c); return h('div', {class: 'fail-row fl-control'}, h('div', {class: 'stack'}, h('h4', {}, a.title), a.timed ? long : null), h('div', {}, c.words, c.got), c.btn);
  }
  const add = {id: 'add', title: 'Add a synthetic worker', label: () => 'Add a worker', free: true}, actSay = h('p', {class: 'small', role: 'status'});
  const burstBtn = h('button', {type: 'button', class: 'btn', onclick: burst}, 'Send ten requests'), members = h('ul', {class: 'fail-workers fl-members'}), counts = h('dl', {class: 'fail-counts'}), log = fleetLog({empty: 'Nothing has happened yet. Start an experiment.'});
  const main = h('div', {class: 'fail'}, h('div', {class: 'fl-left'}, h('section', {class: 'stack'}, h('h3', {}, 'Three experiments'), h('p', {class: 'quiet'}, 'Do the two steps in order. One experiment runs at a time.'), EXPERIMENTS.map(experiment)),
    h('section', {class: 'stack'}, h('h3', {}, 'Single controls'), h('p', {class: 'quiet'}, 'Only the demonstration processes on this computer can be reached from here. Send some requests first, so that there is something to rescue.'),
      h('div', {class: 'row'}, h('label', {class: 'field'}, h('span', {}, 'Worker'), who), burstBtn), actSay, h('div', {}, [add, ...ACTIONS].map(control)))),
  h('div', {class: 'fail-side'}, h('h3', {}, 'Worker processes'), members, counts, h('h3', {}, 'What happened'), log.el, h('p', {class: 'small'}, h('a', {href: '#/fleet'}, 'See the same requests on one time axis'))));
  root.append(banner, main);

  /* ---------- one experiment at a time ---------- */
  const mode = () => { const s = live.state; return reading(live.conn === 'open' ? fleet.state : null, live.conn === 'open' ? s : null); };
  function fail(c, e) { run = null; setText(c.say, said(e)); c.say.classList.add('exp-bad'); paint(); }
  async function begin(e) {
    const c = exps.get(e.id), free = capacity(fleet.state); c.say.classList.remove('exp-bad');
    if (e.id !== 'restart' && free.ready < 2) { setText(c.say, 'This experiment needs two worker processes that are ready, one to lose and one to take over. Add a worker below, or wait until the busy ones are done.'); return; }
    for (const [id, x] of exps) if (id !== e.id) x.box.hidden = true;
    const me = run = {id: e.id, phase: 'sending', victim: null, job: null, killedAt: null, before: null, during: null, after: null, slowed: []}; c.box.hidden = true; c.again.hidden = true; setText(c.say, 'Sending.'); paint();
    try {
      const timeoutMs = live.state?.config?.timeoutMs ?? 30000;
      if (e.id === 'restart') {
        const n = Math.min(8, Math.max(4, free.places + 2)), size = readingSize(fleet.state, 6000, {timeoutMs, max: 24000}), ids = [];
        for (let i = 0; i < n; i++) ids.push((await api.post('/v1/jobs', {inputTokens: size})).id);
        const secret = (await api.post('/v1/jobs', {prompt: SECRET.repeat(Math.ceil(size * 4 / SECRET.length))})).id;
        Object.assign(me, {ids: [...ids, secret], secret, last: new Map(), answers: new Map()});
      } else {
        if (e.id === 'after') for (const w of fleet.state.workers.filter(isConnected)) { await lab('slow', {workerId: w.workerId, factor: SLOWER}); me.slowed.push(w.workerId); }
        me.job = (await api.post('/v1/jobs', {inputTokens: readingSize(fleet.state, e.id === 'after' ? 8000 : 12000, {timeoutMs, slower: e.id === 'after' ? SLOWER : 1})})).id;
      }
      if (!alive || run !== me) return; me.phase = 'sent'; await refresh(); follow();
    } catch (x) { if (run === me) { unslow(me); fail(c, x); } }
  }
  function strike(e) {
    if (run?.id !== e.id || run.phase !== 'sent') return;
    run.before = mode(); run.epoch = fleet.state.epoch; run.life = fleet.log.life;
    if (e.id === 'after') { run.phase = 'armed'; announce(`${workerName(run.victim)} will be stopped at the first word.`); follow(); } else kill();
  }
  async function kill() {
    const me = run, c = exps.get(me.id); me.phase = 'watch'; me.killedAt = now();
    me.limit = me.killedAt + (me.id === 'restart' ? 90000 : times().leaseMs + (me.id === 'after' ? 10000 : 15000 + (live.state?.config?.timeoutMs ?? 30000)));
    paint(); try { await (me.id === 'restart' ? lab('restart-coordinator') : lab('kill', {workerId: me.victim})); }
    catch (x) { if (run === me && !(me.id === 'restart' && x.status === 0)) { unslow(me); fail(c, x); } } // its answer may die with the coordinator
  }
  function unslow(r) { for (const id of r.slowed.splice(0)) if (id !== r.victim || state(id)?.state === 'ready') lab('slow', {workerId: id, factor: 1}).catch(() => { /* it is gone, and a new process has its own speed */ }); }
  // What each request was doing when it was last heard of, until the new coordinator answers.
  function remember(r) { if (fleet.log.life === (r.life ?? fleet.log.life)) for (const id of r.ids) { const j = fleet.log.job(id); if (j) r.last.set(id, {state: j.state, text: j.first !== null, secret: id === r.secret}); } }
  function follow() {
    const r = run; if (!r || ['over', 'sending'].includes(r.phase)) return paint();
    if (r.id === 'restart') {
      remember(r); const back = fleet.state?.epoch > r.epoch;
      if (r.phase === 'watch') { if (!back) { const m = mode(); if (live.conn !== 'open') r.during = m; } else { r.back ??= now(); ask(r); } }
      if (r.phase === 'watch' && (now() > r.limit || (back && r.answers.size === r.ids.length && [...r.answers.values()].every(j => j && ['done', 'failed', 'cancelled'].includes(j.state))))) finish(r);
    } else {
      const rec = fleet.log.job(r.job), a = rec?.attempts.at(-1);
      if (r.phase === 'sent' && a && a.to === null) r.victim = a.worker;
      if (r.phase === 'sent' && rec && rec.end !== null) { const c = exps.get(r.id); unslow(r); return fail(c, new Error('The request was over before its worker was stopped. That is no experiment. Send another one and press the second button sooner.')); }
      if (r.phase === 'armed') { if (a && a.to === null) r.victim = a.worker; if (rec?.first !== null && rec?.end === null) kill(); else if (rec?.end !== null && rec) { unslow(r); return fail(exps.get(r.id), new Error('The request was over before its worker could be stopped. Try again.')); } }
      if (r.phase === 'watch') { const hit = rec?.attempts.find(x => x.worker === r.victim); if (!r.during && hit?.end === 'lost') r.during = mode(); if ((rec && rec.end !== null) || now() > r.limit) finish(r); }
    }
    paint();
  }
  async function ask(r) {
    if (r.asking) return; r.asking = true;
    for (const id of r.ids) { if (['done', 'failed', 'cancelled'].includes(r.answers.get(id)?.state)) continue; try { r.answers.set(id, await api.get('/v1/jobs/' + encodeURIComponent(id))); } catch (e) { if (e.status === 404) r.answers.set(id, null); else break; } }
    await new Promise(f => setTimeout(f, 700)); r.asking = false;
  }
  async function finish(r) {
    r.phase = 'over'; unslow(r); await refresh(); await refreshFleet(); if (!alive) return;
    r.after = mode(); r.closed = true; paint(); const v = verdict(judge(r)); if (run === r) announce(v.text);
  }
  function judge(r) {
    const closed = Boolean(r.closed); if (r.id !== 'restart') return judgeLoss(fleet.log.job(r.job), r.victim, {shown: r.id === 'after', leaseMs: times().leaseMs, killedAt: r.killedAt, over: closed});
    const gap = fleet.log.gaps.findLast(g => g.kind === 'restart' && g.to >= r.killedAt); return judgeRestart(r.last, r.answers, {epochs: [r.epoch, fleet.state?.epoch], awayMs: gap ? gap.to - gap.from : null, over: closed});
  }
  const STATUS = {
    sending: () => 'Sending.', armed: r => `Waiting for the first word. Then ${lower(r.victim)} is stopped.`,
    sent: r => r.id === 'restart' ? `${plural(r.ids.length, 'request')} sent. ${jobName(r.secret)} has the private text. End the coordinator while some of them still wait.` : r.victim ? `${jobName(r.job)} is with ${lower(r.victim)}${r.id === 'before' ? ', which is reading it. No text has been shown.' : '.'} ${r.id === 'before' ? 'Stop that worker before the first word appears.' : 'Press the second button while it is still reading.'}` : `${jobName(r.job)} has been sent and waits for a worker.`,
    watch: r => r.id === 'restart' ? live.conn === 'open' && fleet.state?.epoch > r.epoch ? 'The coordinator is back. Waiting until every request is over.' : 'The coordinator is not answering. Trying again.' : `${workerName(r.victim)} was stopped. Waiting for the end of ${jobName(r.job)}.`,
    over: () => 'The experiment is over.',
  };
  const WORD = {true: 'As expected', false: 'Different', null: 'Open'};
  function paintRun(on) {
    const r = run; for (const e of EXPERIMENTS) {
      const c = exps.get(e.id), mine = r?.id === e.id, idle = !r || r.phase === 'over', t = times(), lines = e.expect(t); if (c.expect.dataset.k !== String(t.leaseMs)) { c.expect.dataset.k = String(t.leaseMs); clear(c.expect).append(...lines.map(x => h('li', {}, x))); }
      // A button that switches itself off must not drop the focus. It goes to the status line, and from there once to the next button.
      const noSend = !on || !idle, noStop = !on || !mine || r.phase !== 'sent' || (e.id !== 'restart' && !r.victim), at = document.activeElement;
      if ((noSend && at === c.send) || (noStop && at === c.stop)) c.say.focus({preventScroll: true});
      c.send.disabled = noSend; c.stop.disabled = noStop; if (mine && !noStop && !r.led) { r.led = true; if (at === c.say) c.stop.focus({preventScroll: true}); } setText(c.stop, e.stop(mine ? r.victim : null));
      if (!mine) continue; setText(c.say, STATUS[r.phase](r)); // without a number that counts, or a screen reader would read it out again and again
      if (!r.before) continue; c.box.hidden = false;
      const list = judge(r), v = verdict(list); setText(c.verdict, v.text); c.verdict.dataset.ok = String(v.ok);
      reconcile(c.judge.tBodies[0], list, (x, i) => i, () => h('tr', {}, h('th', {scope: 'row'}), h('td', {dataset: {label: 'Expected'}}), h('td', {dataset: {label: 'What happened'}}), h('td', {dataset: {label: 'Result'}}, h('b', {}))), (n, x) => { setText(n.children[0], x.what); setText(n.children[1], x.expected); setText(n.children[2], x.got); setText(n.children[3].firstChild, WORD[x.ok]); n.dataset.ok = String(x.ok); });
      for (const tr of c.numbers.tBodies[0].rows) [r.before, r.during, r.after].forEach((m, i) => setText(tr.children[i + 1], !m ? '–' : m[tr.dataset.k] === null ? 'no answer' : int(m[tr.dataset.k])));
      const dead = r.phase === 'over' && r.victim && state(r.victim) && !isConnected(state(r.victim)); c.again.hidden = !dead || !on; if (dead) { setText(c.again, `Start ${lower(r.victim)} again`); c.again.onclick = () => { c.again.hidden = true; c.send.focus(); act(ACTIONS.find(a => a.id === 'restart'), r.victim); }; }
    }
  }

  /* ---------- single controls ---------- */
  async function act(a, id = a.free ? null : target) {
    if (acting?.open || (!id && !a.free)) return; const me = acting = {a, id, at: now(), open: true, exp: expectation(a.id, {workerId: id, times: times(), holdMs: holdMs(a.id)}), process: state(id)?.incarnation, known: new Set(fleet.state.workers.map(w => w.workerId)), sent: false};
    for (const c of rows.values()) c.got.hidden = true; setText(actSay, ''); paint();
    try {
      const r = await lab(a.action ?? a.id, {...(id ? {workerId: id} : {}), ...a.more, ...(holdMs(a.id) ? {ms: holdMs(a.id)} : {})}); me.sent = true; if (a.free) me.id = r?.workerId ?? r?.result?.workerId ?? null;
      announce(a.free ? 'A worker process is being started.' : `${a.label(lower(id))}: sent.`); refreshFleet();
    } catch (x) { me.open = false; setText(rows.get(a.id).got, x.code === 'no_answer' ? said(x) : `This was not done. ${said(x)}`); rows.get(a.id).got.dataset.ok = 'false'; rows.get(a.id).got.hidden = false; announce(said(x)); }
    paint();
  }
  function paintAct() {
    const m = acting; if (!m?.open || !m.sent) return;
    const mine = w => m.id ? w === m.id : !m.known.has(w), seen = changes.filter(x => x.at >= m.at && mine(x.worker)).map(x => ({from: x.from, to: x.to, ms: x.at - m.at})), w = state(m.id);
    if (m.process && w && w.incarnation !== m.process && ['ready', 'busy'].includes(w.state)) { m.fresh ??= now() - m.at; seen.push({from: null, to: w.state, ms: m.fresh, fresh: true}); }
    const v = judgeAction(m.exp, seen, now() - m.at), c = rows.get(m.a.id).got; c.hidden = false; c.dataset.ok = String(v.ok); setText(c, v.text); if (v.ok !== null) { m.open = false; announce(v.text); }
  }
  async function burst() { if (sending) return; sending = true; paint(); try { await api.post('/v1/demo/burst', {scenario: 'mixed'}); setText(actSay, 'Ten requests joined the queue. The queue was emptied first.'); } catch (x) { setText(actSay, x.message); } finally { sending = false; refresh(); paint(); } }

  /* ---------- drawing ---------- */
  let frame = 0, shown = ''; function paint() { if (!frame && alive) frame = requestAnimationFrame(() => { frame = 0; draw(); }); }
  function paintBanner(f) {
    const k = live.conn === 'lost' || (fleet.error && !f) ? 'lost' : !f ? '' : f.mode !== 'fleet' ? 'single' : f.kind === 'real' ? 'real' : f.launcher !== true ? 'launcher' : ''; if (k === shown) return; const was = shown; shown = k;
    const cmd = [h('p', {class: 'real-cmd', tabindex: '0', role: 'region', 'aria-label': 'Command'}, h('code', {}, LAUNCH)), h('p', {}, 'It starts a coordinator and three synthetic workers on this computer. Ctrl-C stops all of them.')]; clear(banner);
    if (k === 'lost') banner.append(h('div', {class: 'note', role: 'alert', dataset: {kind: 'bad'}}, h('b', {}, 'The coordinator is not answering. Trying again.'), h('p', {}, run?.id === 'restart' && run.phase === 'watch' ? 'That is part of the experiment.' : 'The controls come back as soon as it answers.')));
    if (k === 'single') banner.append(h('div', {class: 'stack note'}, h('p', {}, h('b', {}, 'The controls are off, because everything runs in one process now.'), ' There is no separate worker that could be stopped. To use this page, stop the gateway and start this in the project folder:'), ...cmd));
    if (k === 'launcher') banner.append(h('div', {class: 'stack note'}, h('p', {}, h('b', {}, 'Most controls are off, because these worker processes were started by hand.'), ' A page may only stop processes that a launcher has started for a demonstration. Emptying a worker still works. To use the rest, stop the coordinator and start this instead:'), ...cmd));
    if (k === 'real') banner.append(h('p', {class: 'note'}, h('b', {}, 'Most controls are off, because these workers use a real model.'), ' The experiments are made for synthetic workers. Emptying a worker still works.'));
    if (!k && was === 'lost') announce('The coordinator answers again.');
  }
  function draw() {
    const f = fleet.state, on = ready() && f.kind !== 'real'; paintBanner(f); paintRun(on); paintAct();
    const list = f?.workers ?? []; if (!list.some(w => w.workerId === target)) target = (list.find(isConnected) ?? list[0])?.workerId ?? null;
    const k = list.map(w => w.workerId).join(); if (who.dataset.k !== k) { who.dataset.k = k; clear(who).append(...list.map(w => h('option', {value: w.workerId}, workerName(w.workerId)))); } if (target) who.value = target; who.disabled = live.conn !== 'open' || !list.length; burstBtn.disabled = live.conn !== 'open' || sending || f?.mode !== 'fleet' || Boolean(run && run.phase !== 'over');
    const open = f?.mode === 'fleet' && live.conn === 'open' && !fleet.error, direct = a => ['drain', 'resume'].includes(a.id); // these two go to the worker without the launcher
    for (const a of [add, ...ACTIONS]) { const c = rows.get(a.id), w = state(target), dead = w && !isConnected(w); setText(c.words, `Expected: ${expectation(a.id, {workerId: a.free ? null : target, times: times(), holdMs: holdMs(a.id)}).words}`); setText(c.btn, a.label(target ? lower(target) : 'a worker')); c.btn.setAttribute('aria-disabled', String(Boolean(acting?.open))); /* keeps the focus; act() refuses a second one */ c.btn.disabled = !(direct(a) ? open : on) || Boolean(run && run.phase !== 'over') || (!a.free && (!w || (dead && !a.dead))); }
    reconcile(members, list, w => w.workerId, w => h('li', {}, h('span', {class: 'fl-member'}, mark(w.workerId), h('b', {}, workerName(w.workerId))), h('span', {class: 'st'}), h('span', {class: 'small quiet'})), (n, w) => { n.dataset.state = w.state; setText(n.children[1], stateText(w)); setText(n.children[2], `${int(w.active)} of ${int(w.places)} taken`); });
    if (!list.length && !members.firstChild) members.append(h('li', {class: 'quiet'}, 'No worker process to show.')); else if (list.length) for (const n of [...members.children]) if (n.dataset.key === undefined) n.remove();
    const m = mode(), words = [['Waiting', m.waiting], ['Finished', m.done], ['Failed', m.failed], ['Attempts lost', m.lost]]; if (!counts.firstChild) counts.append(...words.map(([t]) => h('div', {}, h('dt', {class: 'label'}, t), h('dd', {})))); words.forEach(([, v], i) => setText(counts.children[i].lastChild, v === null ? '–' : int(v)));
    log.update();
  }
  off.push(onEvent(ev => { if (ev.type === 'fleet_worker') { changes.push({worker: ev.worker, from: ev.from ?? null, to: ev.to, at: now()}); if (changes.length > 200) changes.shift(); } follow(); }), onState(follow), onFleet(follow), onConn(c => { if (c === 'lost' && run?.phase === 'watch' && run.id === 'restart') run.during ??= reading(null, null); paint(); }));
  const timer = setInterval(() => { if (run && run.phase !== 'over') follow(); if (acting?.open) paint(); }, 400);
  return () => { alive = false; clearInterval(timer); cancelAnimationFrame(frame); off.forEach(f => f()); if (run) unslow(run); };
}
