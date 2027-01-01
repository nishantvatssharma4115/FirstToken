// FirstToken scheduling policies.
//
// Plain ES module with no imports: this exact file runs in the live gateway, the simulator and the browser.
// The scheduler never reads a request's true output length. It snapshots only the fields declared in
// docs/INTERFACES.md section 1, so a ticket may carry anything else without affecting a decision.
//
// Units: times are milliseconds, sizes are tokens, rates are tokens per second.
// Every score in explain() reads the same way: the lowest goes first.

const CTX_DEFAULTS = {inputRate: 12000, outputRate: 100, workers: 4, defaultOutput: 100};

/* ---------- wording: reasons are shown to people exactly as written ---------- */

const num = n => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const dur = ms => Math.abs(ms) < 999.5 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
const count = (n, one, many = one + 's') => `${num(n)} ${n === 1 ? one : many}`;
const upper = s => s[0].toUpperCase() + s.slice(1);
const waited = (e, s) => Math.max(0, s.now - e.arrival);

/* ---------- size estimates ---------- */

// In seconds, with the same operand order as engine.take, so floating-point ties break identically there and here.
const promptSec = (e, s) => e.inputTokens / s.ctx.inputRate;
const serviceSec = (e, s) => e.inputTokens / s.ctx.inputRate + e.predicted / s.ctx.outputRate;
const serviceMs = (e, s) => 1000 * serviceSec(e, s);
// Reading the prompt plus writing one token: the soonest a first token can appear once a worker starts.
const firstTokenMs = (e, s) => 1000 * (e.inputTokens / s.ctx.inputRate + 1 / s.ctx.outputRate);

const promptText = (e, s) => `${count(e.inputTokens, 'prompt token')}, about ${dur(1000 * promptSec(e, s))} to read`;
const workText = (e, s) => `${dur(serviceMs(e, s))} of predicted work (${count(e.inputTokens, 'prompt token')}, ` +
  (e.guessed ? `no prediction so ${num(e.predicted)} output tokens assumed)` : `about ${count(e.predicted, 'output token')})`);

/* ---------- ordering building blocks ---------- */

const byArrival = {
  pick: () => 0,
  order: s => s.queue.map((e, i) => ({e, score: i, reason: i === 0
    ? `Goes next: it arrived first and has waited ${dur(waited(e, s))}.`
    : `${count(i, 'request')} arrived before it.`})),
};

// Orders by one number fixed at arrival (e.key), optionally with a bypass limit.
//
// Starvation bound with a limit: once a request has been overtaken `limit` times the scan stops at it, so nothing
// newer can ever pass it again. A request that arrives behind m others is therefore dispatched after at most
// m + limit other dispatches, whatever arrives later.
function byKey({key, best, text, limit = () => Infinity, score = e => 1000 * e.key}) {
  return {
    key,
    pick(s) {
      const {queue} = s, lim = limit(s);
      let at = 0, min = Infinity;
      for (let i = 0; i < queue.length; i++) {
        const e = queue[i];
        if (e.key < min) { min = e.key; at = i; } // strict, so the older request wins a tie
        if (e.passed >= lim) break;
      }
      return at;
    },
    order(s) {
      const lim = limit(s), stop = s.queue.findIndex(e => e.passed >= lim);
      return s.queue.map((e, i) => ({e, i, held: stop >= 0 && i > stop}))
        .sort((a, b) => a.held - b.held || a.e.key - b.e.key || a.i - b.i)
        .map(({e, held}, place) => {
          let reason;
          if (held) reason = `Must wait: ${s.queue[stop].id} has reached the limit of ${count(lim, 'bypass', 'bypasses')}, so nothing newer may go before it.`;
          else if (place === 0 && stop === 0) reason = `Goes next: it has been overtaken ${count(e.passed, 'time')} and the limit is ${lim}, so nothing newer may pass it.`;
          else reason = place === 0 ? `Goes next: ${best}, ${text(e, s)}.` : `${upper(text(e, s))}.`;
          if (!held && place > 0 && lim !== Infinity && e.passed) reason += ` Overtaken ${e.passed} of at most ${count(lim, 'time')}.`;
          return {e, score: score(e, s), reason};
        });
    },
  };
}

const capOf = s => s.params.cap;
const shortestPrompt = {key: promptSec, best: 'the shortest prompt', text: promptText};
const leastWork = {key: serviceSec, best: 'the least predicted work', text: workText};
const sizeMode = byKey({...leastWork, limit: capOf});

/* ---------- queue helpers: every list is kept sorted by arrival, then by push order ---------- */

const older = (a, b) => a.arrival < b.arrival || (a.arrival === b.arrival && a.seq < b.seq);
function insertByArrival(list, e) {
  let i = list.length;
  while (i > 0 && older(e, list[i - 1])) i--;
  if (i === list.length) list.push(e); else list.splice(i, 0, e);
}
function indexOf(list, e) {
  let lo = 0, hi = list.length - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (older(list[mid], e)) lo = mid + 1; else hi = mid; }
  return lo;
}

/* ---------- per-policy arithmetic ---------- */

const usable = v => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const agingSize = (e, s) => 1000 * (s.params.usePrediction ? serviceSec(e, s) : promptSec(e, s));
const effectiveClass = (e, now, promoteMs) => Math.max(0, e.priority - Math.max(0, Math.floor((now - e.arrival) / promoteMs)));
const deadlineOf = (e, s) => e.deadline ?? e.arrival + s.params.targetMs;
const isLate = (e, s) => s.now + firstTokenMs(e, s) > deadlineOf(e, s);
const cautious = (e, s) => e.high === null || e.guessed ? e.predicted : e.predicted + s.params.caution * Math.max(0, e.high - e.predicted);

/* ---------- policies ---------- */

const cap = {default: 3, min: 0, max: 1000, step: 1, label: 'Bypass limit (times a request may be overtaken)'};
const needs = (...names) => Object.fromEntries(['prediction', 'deadline', 'tenant', 'preemption'].map(k => [k, names.includes(k)]));

const DEFS = {
  fifo: {
    label: 'Arrival order', family: 'baseline', requires: needs(), params: {},
    summary: 'Serves requests strictly in the order they arrived.',
    goodWhen: 'The queue is short, or every request is about the same size. Nobody is ever overtaken, so it is the easiest order to explain.',
    badWhen: 'A few very long requests arrive first. Everyone behind them waits, even people who only need a moment.',
    impl: {...byArrival, rule: () => 'Requests are served in the order they arrived.'},
  },

  short: {
    label: 'Shortest prompt', family: 'size', requires: needs(), params: {},
    summary: 'Serves the shortest prompt first. Uses only the prompt length, which is known exactly.',
    goodWhen: 'Reading the prompt is most of the work, and you do not trust predictions of the answer length.',
    badWhen: 'Short prompts keep arriving. A long prompt can wait forever, because nothing limits how often it is overtaken.',
    impl: {...byKey(shortestPrompt), rule: () => 'The shortest prompt goes first. Nothing limits how often a request is overtaken.'},
  },

  simple: {
    label: 'Prompt · capped', family: 'size', requires: needs(), params: {cap},
    summary: 'Shortest prompt first, but each request can only be overtaken a fixed number of times.',
    goodWhen: 'You want short prompts to go first, a firm promise to long ones, and no predictions to maintain.',
    badWhen: 'Short prompts often produce long answers. This policy cannot see that, so it treats them as cheap.',
    impl: {...byKey({...shortestPrompt, limit: capOf}),
      rule: s => `The shortest prompt goes first, but no request may be overtaken more than ${count(s.params.cap, 'time')}.`},
  },

  sjf: {
    label: 'Predicted · uncapped', family: 'size', requires: needs('prediction'), params: {},
    summary: 'Least predicted work first: time to read the prompt plus time to write the answer.',
    goodWhen: 'Predictions are good and the average wait is what matters. For a fixed set of waiting requests on one worker, shortest first gives the lowest possible average wait.',
    badWhen: 'The system stays busy. Large requests can wait forever, and one wrong "this is short" prediction blocks a worker for everyone.',
    impl: {...byKey(leastWork), rule: () => 'The least predicted work goes first. Nothing limits how often a request is overtaken.'},
  },

  guarded: {
    label: 'Predicted · capped', family: 'size', requires: needs('prediction'), params: {cap},
    summary: 'Least predicted work first, but each request can only be overtaken a fixed number of times.',
    goodWhen: 'Request sizes vary a lot, predictions are useful, and long requests still need a guarantee.',
    badWhen: 'The backlog is very deep. The oldest request is then usually at its limit, so the order drifts back towards arrival order.',
    impl: {...sizeMode,
      rule: s => `The least predicted work goes first, but no request may be overtaken more than ${count(s.params.cap, 'time')}.`},
  },

  srpt: {
    label: 'Shortest remaining work', family: 'preemptive', requires: needs('prediction', 'preemption'),
    params: {
      ratio: {default: 0.5, min: 0.05, max: 0.95, step: 0.05, label: 'Pause only for a request needing less than this share of the remaining work'},
      minGainMs: {default: 250, min: 0, max: 60000, step: 50, label: 'Pause only if it saves at least this much (ms)'},
    },
    summary: 'Like least predicted work first, but it may also pause a long running request to let a much shorter one through. Simulation only.',
    goodWhen: 'A worker can pause and resume at almost no cost, and a few huge answers would otherwise block many tiny ones.',
    badWhen: 'Pausing is impossible or expensive. Neither worker in this project can pause, so the live gateway refuses it. Long requests can also be paused again and again.',
    impl: {
      ...byKey(leastWork),
      // running[].remainingPredicted counts output tokens still to come, so it is converted to time before comparing.
      // Both guards exist because a swap is not free on real hardware. The ratio also rules out ping-pong: a paused
      // request has more than need / ratio left, so it can never qualify to pause the request that replaced it.
      preempt(s, running) {
        if (!s.queue.length || !Array.isArray(running)) return null;
        let victim = null, most = -Infinity;
        for (const r of running) {
          const left = 1000 * r?.remainingPredicted / s.ctx.outputRate;
          if (Number.isFinite(left) && left > most) { most = left; victim = r; }
        }
        if (!victim) return null;
        const need = serviceMs(s.queue[this.pick(s)], s);
        return need < s.params.ratio * most && most - need >= s.params.minGainMs ? victim.ticket.id : null;
      },
      rule: s => `The least predicted work goes first. A running request is paused only when a waiting one needs less than ${Math.round(100 * s.params.ratio)}% of its remaining work and saves at least ${dur(s.params.minGainMs)}.`,
    },
  },

  aging: {
    label: 'Size with waiting credit', family: 'size', requires: needs('prediction'),
    params: {
      credit: {default: 0.1, min: 0.001, max: 10, step: 0.001, label: 'Work forgiven per ms waited (ms)'},
      usePrediction: {default: 1, min: 0, max: 1, step: 1, label: 'Count the predicted answer (1) or only the prompt (0)'},
    },
    summary: 'Smallest job first, but every millisecond of waiting makes a request look smaller, so large ones rise to the front.',
    goodWhen: 'You want short requests to go first most of the time, with a time limit on overtaking rather than a count.',
    badWhen: 'The credit is badly tuned. Too high and it is just arrival order. Too low and long requests wait nearly as long as with no protection.',
    // Starvation bound: every request earns credit at the same rate, so comparing two requests never depends on the
    // clock: size - credit * (now - arrival) orders the same way as size + credit * arrival. A request of size S can
    // only be overtaken by a request that arrives less than S / credit after it. Later arrivals always go behind it.
    impl: {
      ...byKey({
        key: (e, s) => agingSize(e, s) / 1000 + s.params.credit * e.arrival / 1000,
        best: 'the lowest score',
        score: (e, s) => agingSize(e, s) - s.params.credit * waited(e, s),
        text: (e, s) => `${dur(agingSize(e, s))} of work minus ${dur(s.params.credit * waited(e, s))} for waiting ${dur(waited(e, s))}`,
      }),
      rule: s => `Score is ${s.params.usePrediction ? 'predicted work' : 'prompt reading time'} minus ${s.params.credit} ms for every ms waited. The lowest goes first. ` +
        `A request needing 1.0 s can only be overtaken by requests that arrive within ${dur(1000 / s.params.credit)} of it.`,
    },
  },

  priority: {
    label: 'Priority classes', family: 'priority', requires: needs(),
    params: {promoteMs: {default: 5000, min: 100, max: 3600000, step: 100, label: 'Move up one class after waiting this long (ms)'}},
    summary: 'Class 0 goes first, then 1, then 2. Waiting moves a request up one class at a time. Same class: arrival order.',
    goodWhen: 'Some requests really are more urgent, such as a person waiting at a screen compared with an overnight job.',
    badWhen: 'Everyone marks their request as urgent. Then every request is in class 0 and this is just arrival order.',
    // Starvation bound: a request of class p reaches class 0 after p * promoteMs. Inside a class the older request
    // goes first, so nothing that arrives p * promoteMs or more after it can overtake it.
    impl: {
      pick(s) {
        const {queue, now} = s, {promoteMs} = s.params;
        let at = 0, min = Infinity;
        for (let i = 0; i < queue.length && min > 0; i++) {
          const c = effectiveClass(queue[i], now, promoteMs);
          if (c < min) { min = c; at = i; }
        }
        return at;
      },
      order: s => s.queue.map((e, i) => ({e, i, c: effectiveClass(e, s.now, s.params.promoteMs)}))
        .sort((a, b) => a.c - b.c || a.i - b.i)
        .map(({e, c}, place) => {
          const w = waited(e, s), {promoteMs} = s.params;
          const now = c < e.priority ? `class ${c}, moved up from ${e.priority} after waiting ${dur(w)}` : `class ${c}, waited ${dur(w)}`;
          return {e, score: c, reason: place === 0 ? `Goes next: oldest request in the most urgent class waiting (${now}).`
            : `${upper(now)}.${c > 0 ? ` Moves up to class ${c - 1} in ${dur((e.priority - c + 1) * promoteMs - w)}.` : ''}`};
        }),
      rule: s => `The lowest class number goes first, oldest first inside a class. Every ${dur(s.params.promoteMs)} of waiting moves a request up one class.`,
    },
  },

  edf: {
    label: 'Earliest deadline', family: 'deadline', requires: needs('deadline'),
    params: {
      targetMs: {default: 1000, min: 1, max: 3600000, step: 1, label: 'Deadline after arrival for requests that have none (ms)'},
      lateEvery: {default: 4, min: 1, max: 1000, step: 1, label: 'On-time requests served between two late ones'},
    },
    summary: 'Serves the request whose first-token deadline is soonest, among those that can still make it. Late ones take a small, guaranteed share.',
    goodWhen: 'Requests have different deadlines and the system can meet most of them.',
    badWhen: 'Every request has the same time limit: then it is close to arrival order. It also ignores size, so one long answer can make several others late.',
    // Overload rule. Plain earliest-deadline-first collapses under overload: the soonest deadline is usually one that
    // has already been missed, so workers go to requests that cannot succeed while others expire behind them.
    // Here a request that can no longer make it steps aside for every request that still can. It is not dropped,
    // because refusing work is the admission controller's job. While both kinds wait, one late request goes after
    // every `lateEvery` on-time ones, oldest first.
    // Bound: a late request with m older requests waiting is dispatched within (m + 1) * (lateEvery + 1) dispatches.
    impl: {
      init: () => ({streak: 0}),
      pick(s) {
        const {queue} = s;
        let at = -1, soonest = Infinity, late = -1;
        for (let i = 0; i < queue.length; i++) {
          const e = queue[i];
          if (isLate(e, s)) { if (late < 0) late = i; }
          else if (deadlineOf(e, s) < soonest) { soonest = deadlineOf(e, s); at = i; }
        }
        if (at < 0) return late;
        return late >= 0 && s.state.streak >= s.params.lateEvery ? late : at;
      },
      popped(s, e) { s.state.streak = !isLate(e, s) && s.queue.some(o => isLate(o, s)) ? s.state.streak + 1 : 0; },
      order(s) {
        const chosen = s.queue[this.pick(s)];
        return s.queue.map((e, i) => ({e, i, late: isLate(e, s), due: deadlineOf(e, s)}))
          .sort((a, b) => (b.e === chosen) - (a.e === chosen) || a.late - b.late || (a.late ? 0 : a.due - b.due) || a.i - b.i)
          .map(({e, late, due}, place) => {
            const left = due - s.now, need = firstTokenMs(e, s);
            const when = left < 0 ? `its deadline passed ${dur(-left)} ago` : `its deadline is in ${dur(left)} but the first token needs ${dur(need)}`;
            let reason;
            if (!late) reason = `${place === 0 ? 'Goes next: soonest deadline that can still be met' : 'Can still make it'}, ${dur(left)} left and ${dur(need)} needed.`;
            else if (place > 0) reason = `Too late: ${when}. It waits behind requests that can still make theirs.`;
            else reason = s.state.streak >= s.params.lateEvery ? `Goes next: ${when}, but ${count(s.state.streak, 'on-time request')} went ahead of late ones, so it is a late one's turn.`
              : `Goes next: ${when}, and nobody waiting can still make theirs. Oldest goes first.`;
            return {e, score: left - need, reason};
          });
      },
      rule: s => `The soonest first-token deadline that can still be met goes first. Requests that are already too late get one turn after every ${count(s.params.lateEvery, 'on-time request')}.`,
    },
  },

  wfq: {
    label: 'Fair share by tenant', family: 'fairness', requires: needs('prediction', 'tenant'), params: {},
    summary: 'Splits worker time between tenants by weight. Each tenant has its own line, and the one that has used least goes next.',
    goodWhen: 'Several teams or customers share the workers and one of them may send far more than the others.',
    badWhen: 'There is only one tenant: then it is just arrival order. It also does nothing to help short requests inside a tenant.',
    // Start-time fair queuing (Goyal, Vin and Cheng, 1996). Each tenant has an account of service used divided by its
    // weight, and the lowest account goes next. Chosen over classic weighted fair queuing because that needs the
    // server's exact speed to advance its virtual clock, and workers here vary.
    //
    // The virtual clock is the account balance of the last dispatch. A tenant that was idle re-enters at the clock,
    // so unused time is never saved up. Requests are charged when dispatched, not when they arrive, so cancelling a
    // waiting request costs nothing.
    impl: {
      init: () => ({clock: 0, accounts: new Map(), charges: new Map(), busyUntil: -Infinity}),
      pushed(s, e) {
        const st = s.state;
        // Everything dispatched should have finished and nobody was waiting: that rush is over. Without this, a tenant
        // that ran one huge request on an empty system would still be paying for it when others turn up later.
        if (s.queue.length === 1 && s.now >= st.busyUntil) { st.clock = 0; st.accounts.clear(); st.charges.clear(); }
        let a = st.accounts.get(e.tenant);
        if (!a) st.accounts.set(e.tenant, a = {name: e.tenant, used: st.clock, line: [], running: 0});
        if (!a.line.length) a.used = Math.max(a.used, st.clock);
        insertByArrival(a.line, e);
      },
      pick(s) {
        let next = null, first = null;
        for (const a of s.state.accounts.values()) {
          const head = s.only ? a.line.find(e => s.only.has(e)) : a.line[0]; // a tenant is represented by its oldest request that can run
          if (head && (!next || a.used < next.used || (a.used === next.used && older(head, first)))) { next = a; first = head; }
        }
        return indexOf(s.queue, first);
      },
      popped(s, e) {
        const st = s.state, a = st.accounts.get(e.tenant), cost = serviceMs(e, s);
        a.line.splice(indexOf(a.line, e), 1); // the head, unless the head could not run
        st.clock = Math.max(st.clock, a.used);
        a.used += cost / e.weight; a.running++;
        st.charges.set(e.id, {account: a, cost, weight: e.weight, inputTokens: e.inputTokens});
        st.busyUntil = Math.max(st.busyUntil, s.now + cost);
        // An idle account at or below the clock would re-enter at the clock anyway, so it can be forgotten.
        for (const [name, o] of st.accounts) if (!o.line.length && !o.running && o.used <= st.clock) st.accounts.delete(name);
      },
      removed(s, e) { const {line} = s.state.accounts.get(e.tenant); line.splice(indexOf(line, e), 1); },
      // Charge what was really used, so a tenant whose answers are always longer than predicted gains nothing by it.
      // A request that failed or was stopped reports the worker time it held instead of its length.
      completed(s, id, {outputTokens, usedMs} = {}) {
        const c = s.state.charges.get(id);
        if (!c) return;
        s.state.charges.delete(id); c.account.running--;
        const real = usable(outputTokens) ? 1000 * (c.inputTokens / s.ctx.inputRate + outputTokens / s.ctx.outputRate) : usable(usedMs) ? usedMs : c.cost;
        c.account.used += (real - c.cost) / c.weight;
      },
      order(s) {
        const rows = [];
        for (const a of s.state.accounts.values()) {
          let start = a.used;
          (s.only ? a.line.filter(e => s.only.has(e)) : a.line).forEach((e, k) => { rows.push({e, k, start, name: a.name}); start += serviceMs(e, s) / e.weight; });
        }
        return rows.sort((a, b) => a.start - b.start || (older(a.e, b.e) ? -1 : 1)).map(({e, k, start, name}, place) => {
          const ahead = start - s.state.clock, share = `${ahead >= 0.5 ? `${dur(ahead)} ahead of` : 'not ahead of'} its share${e.weight === 1 ? '' : ` at weight ${e.weight}`}`;
          return {e, score: ahead, reason: place === 0
            ? `Goes next: tenant ${name} has used the least of its share, and this is its oldest request.`
            : k === 0 ? `Next in line for tenant ${name}, which is ${share}.`
              : `Tenant ${name} has ${count(k, 'request')} before it. By then it would be ${share}.`};
        });
      },
      rule: s => {
        const n = [...s.state.accounts.values()].filter(a => a.line.length).length;
        return `${count(n, 'tenant')} waiting. The tenant that has used the least worker time for its weight goes next, oldest request first.`;
      },
    },
  },

  robust: {
    label: 'Cautious prediction · capped', family: 'size', requires: needs('prediction'),
    params: {cap, caution: {default: 0.5, min: 0, max: 1, step: 0.05, label: 'How far to plan towards the upper estimate (0 to 1)'}},
    summary: 'Like capped predicted work, but a request that might turn out long is planned as longer than its prediction.',
    goodWhen: 'The estimator reports a range and some requests are much harder to predict than others.',
    badWhen: 'The ranges are missing, or equally wide for everyone. Then it makes the same choices as the plain capped policy, or nearly so.',
    impl: {
      ...byKey({
        limit: capOf, key: (e, s) => e.inputTokens / s.ctx.inputRate + cautious(e, s) / s.ctx.outputRate,
        best: 'the least work after allowing for doubt',
        text: (e, s) => `${dur(1000 * e.key)} of work (${e.high === null || e.guessed ? `no range given, so ${num(e.predicted)} output tokens used as is`
          : `about ${num(e.predicted)} output tokens, maybe ${num(Math.max(e.high, e.predicted))}, planned as ${num(cautious(e, s))}`})`,
      }),
      rule: s => `The least work goes first, planning ${Math.round(100 * s.params.caution)}% of the way from the prediction to its upper estimate. No request may be overtaken more than ${count(s.params.cap, 'time')}.`,
    },
  },

  adaptive: {
    label: 'Adaptive', family: 'adaptive', requires: needs('prediction'),
    params: {
      cap,
      enter: {default: 3, min: 0.5, max: 1000, step: 0.5, label: 'Start ordering by size at this many waiting per worker'},
      exit: {default: 1, min: 0, max: 999, step: 0.5, label: 'Return to arrival order at this many waiting per worker'},
    },
    check: p => { if (p.exit >= p.enter) throw new RangeError('exit must be below enter, otherwise the policy would switch back and forth'); },
    summary: 'Arrival order while the queue is short. When a backlog builds up it switches to least predicted work first, with a bypass limit.',
    goodWhen: 'Load comes in waves. Quiet periods stay simple and fair, and busy ones clear short requests quickly.',
    badWhen: 'Load is steady. One fixed policy does the same job with fewer settings to get wrong.',
    // Depth per worker is the signal, not predicted work, so a bad estimator cannot flip the mode. Two thresholds
    // instead of one: a queue hovering around a single threshold would change its ordering rule on every arrival.
    impl: {
      key: serviceSec,
      init: () => ({bySize: false}),
      pushed(s) { if (s.queue.length >= s.params.enter * s.ctx.workers) s.state.bySize = true; },
      popped(s) { if (s.queue.length <= s.params.exit * s.ctx.workers) s.state.bySize = false; },
      removed(s) { this.popped(s); },
      pick: s => (s.state.bySize ? sizeMode : byArrival).pick(s),
      order: s => (s.state.bySize ? sizeMode : byArrival).order(s),
      rule(s) {
        const n = s.queue.length, w = s.ctx.workers, {enter, exit} = s.params;
        const load = `${count(n, 'request')} waiting for ${count(w, 'worker')} (${(n / w).toFixed(1)} each)`;
        return s.state.bySize
          ? `Size mode: ${load}. It started at ${enter} per worker and ends at ${exit}. Least predicted work goes first, overtaken at most ${count(s.params.cap, 'time')}.`
          : `Arrival mode: ${load}. Ordering by size starts at ${enter} per worker.`;
      },
    },
  },
};

/* ---------- validation ---------- */

function checkParams(id, def, given) {
  if (given === null || typeof given !== 'object' || Array.isArray(given)) throw new TypeError(`Parameters for ${id} must be an object`);
  const known = Object.keys(def.params), out = {};
  // A misspelt parameter would otherwise run silently with the default and be reported as if it had been applied.
  for (const k of Object.keys(given)) if (!known.includes(k)) throw new RangeError(`Unknown parameter "${k}" for ${id}. ${known.length ? 'Known: ' + known.join(', ') : 'It has none'}`);
  for (const [k, p] of Object.entries(def.params)) {
    const v = given[k] === undefined ? p.default : given[k];
    if (typeof v !== 'number' || !(v >= p.min && v <= p.max)) throw new RangeError(`${k} must be a number from ${p.min} to ${p.max}`);
    if (p.step === 1 && !Number.isInteger(v)) throw new RangeError(`${k} must be a whole number`);
    out[k] = v;
  }
  def.check?.(out);
  return Object.freeze(out);
}

function checkCtx(given) {
  const out = {};
  for (const [k, fallback] of Object.entries(CTX_DEFAULTS)) {
    const v = given[k] ?? fallback;
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) throw new RangeError(`ctx.${k} must be a number above 0`);
    out[k] = v;
  }
  return Object.freeze(out);
}

// Fields that identify or place a request must be right, so bad ones throw. A prediction is only advice, so an
// unusable one falls back to the default: a broken estimator must not be able to stop the queue.
function toEntry(t, seq, ctx) {
  if (t === null || typeof t !== 'object') throw new TypeError('A ticket must be an object');
  if (t.id === undefined || t.id === null) throw new TypeError('A ticket needs an id');
  if (typeof t.arrival !== 'number' || !Number.isFinite(t.arrival)) throw new TypeError(`Ticket ${t.id} needs an arrival time`);
  if (!usable(t.inputTokens)) throw new TypeError(`Ticket ${t.id} needs inputTokens of 0 or more`);
  const priority = t.priority ?? 1, weight = t.weight ?? 1;
  if (!Number.isInteger(priority) || priority < 0) throw new RangeError(`Ticket ${t.id} has a bad priority: use a whole number, 0 is most urgent`);
  if (!usable(weight) || weight === 0) throw new RangeError(`Ticket ${t.id} has a bad weight: use a number above 0`);
  const guessed = !usable(t.predictedOutput);
  return {ticket: t, seq, key: 0, id: t.id, arrival: t.arrival, inputTokens: t.inputTokens,
    predicted: guessed ? ctx.defaultOutput : t.predictedOutput, guessed,
    low: usable(t.predictedLow) ? t.predictedLow : null, high: usable(t.predictedHigh) ? t.predictedHigh : null,
    deadline: typeof t.deadline === 'number' && Number.isFinite(t.deadline) ? t.deadline : null,
    priority, weight, tenant: String(t.tenant ?? 'default'), passed: Number.isInteger(t.passed) && t.passed > 0 ? t.passed : 0};
}

/* ---------- scheduler ---------- */

class Scheduler {
  #id; #impl; #s; #byId = new Map(); #seq = 0;

  constructor(id, params, ctx) {
    const def = DEFS[id];
    this.#id = id; this.#impl = def.impl;
    this.#s = {queue: [], params: checkParams(id, def, params), ctx: checkCtx(ctx), now: 0, state: def.impl.init?.() ?? null};
  }

  get policy() { return this.#id; }
  get params() { return this.#s.params; }
  get size() { return this.#s.queue.length; }

  // A missing clock would silently turn every wait into zero, so it is an error.
  #at(now) {
    if (typeof now !== 'number' || !Number.isFinite(now)) throw new TypeError('The current time in ms is required');
    this.#s.now = now;
    return this.#s;
  }

  push(ticket, now = ticket?.arrival) {
    const e = toEntry(ticket, this.#seq, this.#s.ctx), s = this.#at(now);
    if (this.#byId.has(e.id)) throw new Error(`Ticket ${e.id} is already waiting`);
    this.#seq++;
    if (this.#impl.key) e.key = this.#impl.key(e, s);
    // A retried or paused request keeps its first arrival time, so it returns to its old place, not to the back.
    insertByArrival(s.queue, e);
    this.#byId.set(e.id, e);
    this.#impl.pushed?.(s, e);
  }

  // The same state, but the rule sees only the requests for which can(ticket) is true. `only` is for rules with lists of their own.
  #among(s, can) {
    const queue = s.queue.filter(e => can(e.ticket));
    return {...s, queue, only: new Set(queue)};
  }

  // Returns the caller's own object with `passed` brought up to date.
  // can(ticket): whether it could start now. The rule then chooses among those, and null means that none could. The others keep
  // their place, and are not counted as overtaken: they did not wait because of the rule. State that describes the whole queue (its
  // depth, late requests waiting) still counts them.
  pop(now, can) {
    const s = this.#at(now), open = can ? this.#among(s, can) : s;
    if (!open.queue.length) return null;
    const i = this.#impl.pick(open), e = open.queue[i];
    for (let k = 0; k < i; k++) open.queue[k].ticket.passed = ++open.queue[k].passed;
    this.#take(can ? indexOf(s.queue, e) : i, e);
    this.#impl.popped?.(s, e);
    return e.ticket;
  }

  remove(id) {
    const e = this.#byId.get(id);
    if (!e) return null;
    this.#take(indexOf(this.#s.queue, e), e);
    this.#impl.removed?.(this.#s, e);
    return e.ticket;
  }

  #take(i, e) {
    this.#s.queue.splice(i, 1);
    this.#byId.delete(e.id);
    e.ticket.passed = e.passed;
  }

  peek(now, can) {
    const all = this.#at(now), s = can ? this.#among(all, can) : all;
    return s.queue.length ? s.queue[this.#impl.pick(s)].id : null;
  }

  onComplete(ticket, now, feedback) { this.#impl.completed?.(this.#at(now), ticket?.id, feedback); }

  // The id of the running request to pause, or null. Always null for a policy that never pauses work.
  shouldPreempt(running, now) { return this.#impl.preempt?.(this.#at(now), running) ?? null; }

  // With can, the requests that could start now come first, in the order of the rule. The others follow, marked `blocked`.
  explain(now, can) {
    const s = this.#at(now), open = can ? this.#among(s, can) : s;
    const list = v => v.queue.length ? this.#impl.order(v) : [], row = ({e, score, reason}) => ({id: e.id, score, passed: e.passed, waited: waited(e, s), reason});
    const order = list(open).map(row), chosen = order.length ? order[0].id : null;
    if (can && open.queue.length < s.queue.length) order.push(...list(s).filter(o => !open.only.has(o.e)).map(o => ({...row(o), blocked: true})));
    return {policy: this.#id, rule: this.#impl.rule(s), chosen, order};
  }

  tickets() {
    return this.#s.queue.map(e => {
      const out = {id: e.id, arrival: e.arrival, inputTokens: e.inputTokens};
      if (!e.guessed) out.predictedOutput = e.predicted;
      if (e.low !== null) out.predictedLow = e.low;
      if (e.high !== null) out.predictedHigh = e.high;
      if (e.deadline !== null) out.deadline = e.deadline;
      return Object.assign(out, {priority: e.priority, tenant: e.tenant, weight: e.weight, passed: e.passed});
    });
  }
}

/* ---------- public API ---------- */

export const POLICIES = Object.freeze(Object.fromEntries(Object.entries(DEFS).map(
  ([id, {label, family, summary, goodWhen, badWhen, requires, params}]) => [id, {id, label, family, summary, goodWhen, badWhen, requires, params}])));

export function listPolicies() { return structuredClone(Object.values(POLICIES)); }

export function createScheduler(policyId, params = {}, ctx = {}) {
  if (typeof policyId !== 'string' || !Object.hasOwn(DEFS, policyId)) throw new RangeError(`Unknown policy "${policyId}". Known: ${Object.keys(DEFS).join(', ')}`);
  return new Scheduler(policyId, params ?? {}, ctx ?? {});
}
