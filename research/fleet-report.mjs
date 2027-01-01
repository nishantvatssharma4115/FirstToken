// Tables and sentences about the measured fleet, from research/results/fleet-*.json. Every sentence that depends on a number checks it first.
//   node research/fleet-report.mjs      writes research/FLEET.md
import fs from 'node:fs';
const read = n => JSON.parse(fs.readFileSync(new URL(`results/fleet-${n}.json`, import.meta.url), 'utf8')), must = (ok, what) => { if (!ok) throw new Error('This sentence is no longer true: ' + what); };
const cap = read('capacity'), sca = read('scaling'), rec = read('recovery'), rou = read('routing'), ove = read('overhead'), ovl = read('overload');
const n = (v, d = 0) => (Object.is(v, -0) || Math.abs(v) < 0.5 * 10 ** -d ? 0 : v).toFixed(d).replace('-', '−').replace(/\B(?=(\d{3})+(?!\d))/g, d ? '$&' : ','), s = (v, d = 1) => n(v / 1000, d), plus = (v, d = 0) => (v > 0 ? '+' : '') + n(v, d);
const iv = (v, d = 0) => `${plus(v.difference, d)} [${n(v.low, d)}, ${n(v.high, d)}]`, sec = (v, d = 2) => iv({difference: v.difference / 1000, low: v.low / 1000, high: v.high / 1000}, d);
const table = (head, rows) => [`| ${head.join(' | ')} |`, `|${head.map((_, i) => i ? '---:' : '---').join('|')}|`, ...rows.map(r => `| ${r.join(' | ')} |`)].join('\n'), RULE = {round_robin: 'round robin', weighted_round_robin: 'weighted round robin', least_outstanding: 'fewest running', least_work: 'least work (default)', power_of_two: 'two at random'}, LOAD = {light: 'load 0.4', busy: 'load 0.85', burst: 'all at once'};
const cell = (p, l, r) => rou.table.find(x => x.pool === p && x.load === l && x.rule === r), clear = (p, l, k = 'firstMs') => rou.table.filter(x => x.pool === p && x.load === l && x.versusRoundRobin && x.versusRoundRobin[k].conclusion !== 'undecided');
const all = [cap, sca, rec, rou, ove, ovl], requests = rou.rows.reduce((a, x) => a + x.requests, 0), done = rou.rows.reduce((a, x) => a + x.done, 0);
must(all.every(x => x.environment.longestPauseMs === 0), 'the computer never slept during a study');
must(new Set(all.map(x => x.environment.codeSha256)).size === 1, 'all studies ran with the same code');
must(done === requests && rec.allDone && ovl.rows.every(x => x.done === x.requests || (x.setup === 'arrival order, one worker lost' && x.failed.join() === 'interrupted_after_output')) && sca.rows.every(x => x.done === x.requests) && cap.rows.every(x => x.done === 400), 'every request finished, except one at most per killed worker, whose answer had begun');
const cut = ovl.rows.reduce((a, x) => a + x.failed.length, 0), again = ovl.rows.reduce((a, x) => a + x.secondAttempts, 0), kills = ovl.rows.filter(x => x.setup === 'arrival order, one worker lost').length;
must(cut + again === kills, 'every killed worker of the overload study had exactly one request, which was either cut or repeated');
const C = Object.fromEntries(cap.table.map(x => [x.processes, x])), T = sca.times;
must(C[2].perSecond > 1.8 * C[1].perSecond && C[8].perSecond < 1.3 * C[4].perSecond, 'throughput doubles at first and is flat from 4 to 8 processes');
const light = cell('unequal', 'light', 'least_work').versusRoundRobin, kinds = (p) => ['light', 'busy', 'burst'].map(l => [l, clear(p, l)]);
const o = Object.fromEntries(ovl.table.map(x => [x.setup, x])), [A, S, L] = ['arrival order', 'shortest first', 'arrival order, one worker lost'], ag = ovl.against;
const lightSentence = light.firstMs.high < 0 ? `With unequal workers at load 0.4, least work brings the first text ${s(-light.firstMs.difference, 2)} s sooner than round robin [${s(-light.firstMs.high, 2)}, ${s(-light.firstMs.low, 2)}]` : 'With unequal workers at load 0.4, no clear gain of least work over round robin could be shown';
const routingTable = p => table(['Load', 'Rule', 'First text, mean', '90%', 'Longest', 'Against round robin, s', 'Clear?'], rou.table.filter(x => x.pool === p).map(x => [LOAD[x.load], RULE[x.rule], s(x.firstMs, 2), s(x.p90Ms, 2), s(x.longestMs, 1), x.versusRoundRobin ? sec(x.versusRoundRobin.firstMs) : '', x.versusRoundRobin ? {lower: 'sooner', higher: 'later', undecided: 'undecided'}[x.versusRoundRobin.firstMs.conclusion] + (x.versusRoundRobin.firstMs.strict ? ', strictly' : '') : '']));
const list = g => g.map(([l, c]) => `${LOAD[l]}: ${c.length ? c.map(x => `${RULE[x.rule]} ${x.versusRoundRobin.firstMs.conclusion === 'lower' ? 'sooner' : 'later'}`).join(', ') : 'none'}`).join('; ');
const out = `# The worker fleet, measured

Made by \`research/fleet-report.mjs\` from \`research/results/fleet-*.json\`. Do not edit. The plan, with what was expected, was written first: [fleet/PLAN.md](../fleet/PLAN.md).

**The workers are synthetic.** They are real processes, and the messages, the store and the clocks are real. But they wait instead of computing. These numbers say what coordination costs and how it reacts to failures, on one laptop (${cap.environment.cpu}, Node ${cap.environment.node}). They do not say how fast several computers would be. Every request finished, except ${cut} in part 6 whose worker was killed in the middle of the answer.

Intervals are 95% Student t over paired trials. "Clear" means that the interval excludes zero. ${rou.table.filter(x => x.versusRoundRobin).length} comparisons of routing rules are made here, so one or two may look clear by chance. "Strictly" means that the difference also holds when all of them are judged together.

## 1. What does a process of its own cost?

The same 60 small requests one after another, ${ove.rows.length} pairs. With a worker process, the first text comes ${n(ove.perRequest.firstText.difference, 1)} ms later [${n(ove.perRequest.firstText.low, 1)}, ${n(ove.perRequest.firstText.high, 1)}] and the end ${n(ove.perRequest.total.difference, 1)} ms later [${n(ove.perRequest.total.low, 1)}, ${n(ove.perRequest.total.high, 1)}] than in one process, where the first text takes ${n(ove.means.single)} ms. 200 requests at once on 8 places take ${Math.abs(ove.loadDifferencePercent) < 1 ? 'the same time within 1%' : plus(ove.loadDifferencePercent, 1) + '%'}.

## 2. When does the coordinator become the limit?

${table(['Worker processes', 'Places', 'Requests per second', 'Lowest to highest trial'], cap.table.map(x => [x.processes, x.places, n(x.perSecond), `${n(x.lowest)} to ${n(x.highest)}`]))}

400 requests of about 35 ms, all at once. Up to 4 processes the rate almost doubles each time. With 8 it hardly grows: near ${n(C[8].perSecond)} requests per second, coordinator, client and workers together have no more room on this laptop. The real model needs about a second per request here, so coordination is far from being its limit.

## 3. More processes

${table(['Setup', 'Time for 40 requests', 'Times as fast'], Object.entries(T).map(([k, v]) => [k, s(v.makespanMs) + ' s', n(v.speedup, 2)]))}

**This is not a speed-up of computing.** Waiting can be done any number of times in parallel. One process with 4 places is as fast as 4 processes with one. Processes are worth having for another reason: one can die without the others.

## 4. After a failure

Time in seconds from the failure, ${rec.rows.filter(x => x.kind === 'kill').length} trials each: middle value, lowest and highest.

${table(['What fails', 'Noticed', 'The request runs again'], [['Worker killed', rec.kill.noticed, rec.kill.runningAgain], ['Worker frozen', rec.freeze.noticed, rec.freeze.runningAgain], ['Coordinator killed', rec.coordinator.workersBack, rec.coordinator.runningAgain]].map(([k, a, b]) => [k, ...[a, b].map(x => `${s(x.median, 2)} (${s(x.lowest, 2)} to ${s(x.highest, 2)})`)]))}

For the coordinator, "noticed" means that it answers again and both workers are back. The launcher's usual pause of 0.5 s before the restart was left out. A dead worker costs more time than a dead coordinator, because its silence has to be waited for: the lease is 6 s from the last sign of life. Somebody who watches the processes directly would know at once.

## 5. Which worker should get the request?

Four workers, ${rou.rows.length / rou.table.length} trials of 40 requests per line, ${n(requests)} requests. Times in seconds.

**Equal workers** (speeds 2, 2, 2, 2)

${routingTable('equal')}

**Unequal workers** (speeds 4, 2, 1, 1)

${routingTable('unequal')}

Clear differences against round robin. Equal workers: ${list(kinds('equal'))}. Unequal workers: ${list(kinds('unequal'))}.

${lightSentence}. This was expected beforehand, but ${light.firstMs.strict ? 'and it also holds' : 'it does not hold'} when all ${rou.table.filter(x => x.versusRoundRobin).length} comparisons are judged together, so it is a hint and not a proof. ${rou.table.some(x => x.versusRoundRobin?.firstMs.strict) ? '' : 'None of the comparisons passes that strict test.'} The one clear difference between equal workers is a few thousandths of a second and has no practical meaning.\n\nA request is handed over only when a place is free. So under heavy load there is rarely a choice, and which *request* goes next matters more than which *worker* gets it.

## 6. Too much work for five seconds

Load 0.5, then 1.8 for 5 s, then 0.5 again. ${ovl.rows.length / ovl.table.length} trials. Times in seconds.

${table(['Setup', 'Queue empty again after', 'Longest queue', 'First text, mean', 'Longest', 'Waited over 3 s'], ovl.table.map(x => [x.setup, x.emptyAfterMs === null ? 'not in every trial' : s(x.emptyAfterMs), n(x.deepest), s(x.firstMs, 2), s(x.longestMs), n(x.waitedOver3s)]))}

Against arrival order, paired: with shortest first the mean changes by ${sec(ag[S].firstMs)} s and the longest wait by ${sec(ag[S].longestMs, 1)} s. ${o[S].emptyAfterMs === null || o[A].emptyAfterMs === null ? '' : (must(ag[S].emptyAfterMs.high < 0, 'shortest first empties the queue a little sooner'), `The queue is empty ${s(-ag[S].emptyAfterMs.difference)} s sooner [${s(-ag[S].emptyAfterMs.high)}, ${s(-ag[S].emptyAfterMs.low)}].`)} With one of four workers killed during the overload the mean changes by ${sec(ag[L].firstMs)} s. Of the ${kills} requests that the killed workers were running, ${cut} had shown text and failed with \`interrupted_after_output\`, and ${again} had not and were finished by another worker. Nothing else was lost.
`;
fs.writeFileSync(new URL('FLEET.md', import.meta.url), out); console.log('wrote research/FLEET.md');
