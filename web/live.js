'use strict';
// Live queue view. Talks only to the same-origin gateway. All server data is written with textContent.
(function () {
  const GOAL_LABEL = {met: 'met', missed: 'missed', notext: 'no text', failed: 'failed', cancelled: 'cancelled'};

  // ---- pure helpers (exported for tests) ----
  function fmtMs(v) {
    if (v === null || v === undefined || !isFinite(v)) return '–';
    return v < 1000 ? Math.round(v) + ' ms' : (v / 1000).toFixed(2) + ' s';
  }
  function goalOf(j) {
    if (j.state === 'failed') return 'failed';
    if (j.state === 'cancelled') return 'cancelled';
    if (j.state !== 'done') return '';
    if (j.firstTextMs === null) return 'notext'; // finished but never showed text: not a success
    return j.metFirstTokenGoal ? 'met' : 'missed';
  }
  // Started jobs in start order, then waiting jobs in arrival order (job ids grow with arrival).
  function orderJobs(jobs) {
    const started = jobs.filter(j => j.startOrder !== null).sort((a, b) => a.startOrder - b.startOrder);
    const rest = jobs.filter(j => j.startOrder === null).sort((a, b) => a.arrivedAt - b.arrivedAt || (a.id < b.id ? -1 : 1));
    return started.concat(rest);
  }
  const active = j => j.state === 'queued' || j.state === 'running';
  function elapsedFor(j, serverNow) {
    if (j.state === 'queued') return {waited: serverNow - j.arrivedAt, total: serverNow - j.arrivedAt};
    if (j.state === 'running') return {waited: j.waitMs, total: serverNow - j.arrivedAt};
    return {waited: j.waitMs, total: j.totalMs};
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = {fmtMs, goalOf, orderJobs, elapsedFor};
  if (typeof document === 'undefined') return;

  // ---- browser part ----
  const $ = id => document.getElementById(id);
  const make = (tag, text, cls) => { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; if (cls) e.className = cls; return e; };
  let snap = null, recvAt = 0, connected = false, everConnected = false, pending = false, picked = null, es = null, refreshTimer = null;
  let liveCells = [], generation = 0;
  const serverNow = () => snap.now + (performance.now() - recvAt);

  function setMsg(t) { $('msg').textContent = t || ''; }
  async function api(method, path, body) {
    let r;
    try { r = await fetch(path, {method, headers: {'content-type': 'application/json'}, body: body ? JSON.stringify(body) : undefined}); }
    catch { throw new Error('Cannot reach the local gateway.'); }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.message || ('request failed (' + r.status + ')'));
    return data;
  }
  async function act(fn) {
    if (pending) return;
    pending = true; setMsg(''); render();
    try { await fn(); } catch (e) { setMsg(e.message); }
    pending = false; refresh(); render();
  }

  function setSnap(s) { if (snap && s.lastSeq < snap.lastSeq) return; snap = s; recvAt = performance.now(); render(); }
  async function refresh() {
    if (!connected) return;
    const epoch = generation;
    try {
      const data = await api('GET', '/state');
      if (connected && generation === epoch) setSnap(data);
    } catch { /* connection banner covers it */ }
  }
  function scheduleRefresh() {
    if (!connected || refreshTimer) return;
    refreshTimer = setTimeout(() => { refreshTimer = null; refresh(); }, 40);
  }

  function connect() {
    es = new EventSource('/events');
    es.onerror = () => {
      generation++;
      clearTimeout(refreshTimer);
      refreshTimer = null;
      connected = false;
      render();
    };
    // Each new stream starts with its own authoritative snapshot. Ignore stale
    // HTTP responses, even if a restarted server has lower sequence numbers.
    es.addEventListener('snapshot', e => {
      let data;
      try { data = JSON.parse(e.data); } catch { return; }
      generation++;
      snap = null;
      connected = everConnected = true;
      setSnap(data);
    });
    for (const t of ['arrival', 'dispatch', 'first_text', 'completion', 'cancellation', 'job_error', 'reset', 'config'])
      es.addEventListener(t, scheduleRefresh);
  }

  function sumCell(label, value) { const d = make('div'); d.append(make('small', label), make('b', String(value))); return d; }

  function render() {
    const conn = $('conn');
    conn.textContent = connected ? 'connected' : (everConnected ? 'disconnected — reconnecting, showing last known state' : 'connecting…');
    conn.className = 'conn ' + (connected ? 'ok' : 'bad');
    document.body.classList.toggle('stale', !connected);
    if (!snap) return;
    const cfg = snap.config, jobs = orderJobs(snap.jobs), idle = !snap.queued.length && !snap.running.length;
    if (!picked) picked = cfg.policy;
    for (const b of document.querySelectorAll('.mode')) b.setAttribute('aria-pressed', String(b.dataset.policy === picked));
    $('capShow').textContent = $('cap').value;
    $('run').disabled = pending || !connected || !idle; // runs never overlap, so results never mix
    $('reset').disabled = pending || !connected;
    $('modeLabel').textContent = jobs.length ? cfg.policyLabel + ' (' + cfg.policy + (cfg.policy === 'simple' ? ', cap ' + cfg.cap : '') + ')' : 'none yet';
    $('nWait').textContent = String(snap.queued.length);
    $('nBusy').textContent = snap.running.length + ' / ' + cfg.workers;
    const nx = snap.nextId && snap.jobs.find(j => j.id === snap.nextId);
    $('nextUp').textContent = nx ? nx.id + ' (' + nx.inputTokens + ' tok)' : '–';
    $('runLabel').textContent = jobs.length ? 'Mode for these jobs: ' + cfg.policyLabel + (snap.mock === false ? ' · real local model output (placeholder prompt; sizes are declared, not sent)' : ' · MOCK output') : '';
    $('tag').textContent = snap.mock === false ? 'LOCAL MODEL' : 'MOCK WORKER';
    $('empty').hidden = jobs.length > 0;

    const prev = document.activeElement, keepFocus = prev && prev.dataset && prev.dataset.cancel;
    liveCells = [];
    const rows = [];
    for (const j of jobs) {
      const tr = make('tr', undefined, j.state + (j.id === snap.nextId ? ' next' : ''));
      const cell = (label, text) => { const td = make('td', text); td.setAttribute('data-label', label); tr.append(td); return td; };
      cell('Start #', j.startOrder === null ? (j.id === snap.nextId ? 'next' : '–') : String(j.startOrder));
      cell('Job', j.id);
      cell('Prompt size', j.inputTokens + ' tok');
      const st = cell('State', ''); st.append(make('span', j.state, 'st ' + j.state));
      cell('Passed', String(j.bypassed));
      const w = cell('Waited', ''), f = cell('First text', fmtMs(j.firstTextMs)), t = cell('Total', '');
      cell('Goal', GOAL_LABEL[goalOf(j)] || '');
      const act_ = make('td'); act_.setAttribute('data-label', 'Action');
      if (active(j)) {
        const b = make('button', 'Cancel'); b.setAttribute('aria-label', 'Cancel ' + j.id); b.dataset.cancel = j.id;
        b.disabled = pending || !connected;
        b.addEventListener('click', () => act(() => api('DELETE', '/jobs/' + encodeURIComponent(j.id))));
        act_.append(b);
      }
      tr.append(act_);
      liveCells.push({j, w, t});
      rows.push(tr);
    }
    $('rows').replaceChildren(...rows);
    if (keepFocus) { // re-rendering must not drop keyboard focus
      const again = [...document.querySelectorAll('[data-cancel]')].find(b => b.dataset.cancel === keepFocus);
      if (again && !again.disabled) again.focus(); else $('rows-h').focus();
    }
    tick();

    const s = snap.summary, box = $('sumBody');
    const say = !jobs.length ? '' : idle ? 'Run finished: ' + s.done + ' done, ' + s.failed + ' failed, ' + s.cancelled + ' cancelled.' : 'Run in progress.';
    if ($('announce').textContent !== say) $('announce').textContent = say;
    $('summary').hidden = !jobs.length;
    if (!idle) box.replaceChildren(make('p', 'Run in progress: ' + s.done + ' done, ' + s.failed + ' failed, ' + s.cancelled + ' cancelled, ' + (snap.queued.length + snap.running.length) + ' active.'));
    else box.replaceChildren(
      sumCell('Done', s.done), sumCell('Failed', s.failed), sumCell('Cancelled', s.cancelled),
      sumCell('Met first-text goal (' + fmtMs(s.goalMs) + ')', s.metFirstTokenGoal + ' of ' + s.jobs),
      sumCell('Done with no visible text', s.doneWithoutVisibleText),
      sumCell('Median wait', fmtMs(s.medianWaitMs)), sumCell('Median first text', fmtMs(s.medianFirstTextMs)),
      sumCell('Most times passed', s.maxBypassed));
  }

  function tick() {
    if (!snap) return;
    const now = serverNow();
    for (const c of liveCells) { const e = elapsedFor(c.j, now); c.w.textContent = fmtMs(e.waited); c.t.textContent = fmtMs(e.total); }
  }

  for (const b of document.querySelectorAll('.mode')) b.addEventListener('click', () => { picked = b.dataset.policy; render(); });
  $('cap').addEventListener('input', () => { $('capShow').textContent = $('cap').value; });
  $('run').addEventListener('click', () => act(async () => {
    const cap = $('cap').value.trim() === '' ? NaN : Number($('cap').value);
    if (!Number.isInteger(cap) || cap < 0 || cap > 1000) throw new Error('Pass cap must be a whole number from 0 to 1000.');
    await api('POST', '/demo/burst', {policy: picked || 'fifo', cap});
  }));
  $('reset').addEventListener('click', () => act(() => api('POST', '/reset')));
  // keyboard: arrow keys move between rule buttons, only while one of them has focus (no page-wide single-key shortcuts)
  $('rules').addEventListener('keydown', e => {
    const modes = [...document.querySelectorAll('.mode')], i = modes.indexOf(document.activeElement);
    if (i < 0 || !/^Arrow(Left|Right|Up|Down)$/.test(e.key)) return;
    e.preventDefault();
    const n = modes[(i + (/Right|Down/.test(e.key) ? 1 : modes.length - 1)) % modes.length];
    n.focus(); picked = n.dataset.policy; render();
  });
  const timer = setInterval(() => { if (connected && snap && snap.queued.length + snap.running.length) tick(); }, 100);
  if (typeof window !== 'undefined') window.addEventListener('pagehide', () => { clearInterval(timer); if (es) es.close(); });
  render();
  connect();
})();
