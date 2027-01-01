// How many answers did the real model produce, and for what? Counts records, and keeps apart what was recorded from what follows from the code.
//
//   node real/ledger.mjs [--save]
//
// recorded   one stored record per request (real/data/*.jsonl). Done, failed and set aside are counted from the records.
// derived    hardware tests, calibrations and warm-ups store summaries only. Their number of requests is fixed by the program (see `how`).
//            A hardware test stops at the first request that fails and then saves nothing, so a saved result means that all of them finished.
import fs from 'node:fs';
import {readWorkload, save} from './client.mjs';
import {readJson} from './analyze.mjs';

const dir = new URL('data/', import.meta.url), lines = f => fs.readFileSync(new URL(f, dir), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
const recorded = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).sort().map(f => {
  const rows = lines(f), q = f === 'lengths.jsonl' ? rows : rows.flatMap(r => r.requests), count = s => q.filter(r => r.state === s).length;
  const row = {file: 'real/data/' + f, usedInResults: !f.includes('set-aside'), runs: f === 'lengths.jsonl' ? new Set(rows.map(r => r.split)).size : rows.length, sessions: new Set(rows.map(r => r.session)).size, attempted: q.length, done: count('done'),
    failed: count('failed'), cancelled: count('cancelled'), refused: count('refused'), cutOffAtTheLimit: q.filter(r => r.finish === 'length').length, answerTokens: q.reduce((s, r) => s + (r.answerTokens ?? 0), 0), promptTokens: q.reduce((s, r) => s + (r.promptTokens ?? 0), 0)};
  return {...row, otherwiseNotFinished: row.attempted - row.done - row.failed - row.cancelled - row.refused};
});
const hardware = n => { const r = readJson(`../research/results/${n}.json`), parts = {cold: 6, readAndWrite: 1 + 7 * 5 + 5 * 4, together: 1 + 9 * 8, queue: 1 + 4 + 4, cache: 2 * (1 + 3), steady: 1 + r.steady.requests}; return {what: n, attempted: Object.values(parts).reduce((a, b) => a + b, 0), finished: 'all', how: parts}; };
const smoke = readWorkload('smoke').length, cal = readWorkload('calibration').length, calibration = (what, note) => ({what, attempted: smoke + 2 * cal, finished: note, how: {warmUp: smoke, oneAtATime: cal, fourAtOnce: cal}});
const derived = [hardware('real-hardware-low-power'), hardware('real-hardware'),
  calibration('calibration, rehearsal on a busy machine, never saved', 'the 32 alone finished; for the rest no count was kept'),
  calibration('calibration during which the computer slept, thrown away', 'the 32 alone finished; for the rest no count was kept'),
  calibration('calibration in use', 'the 32 alone finished; for the rest no count was kept'),
  {what: 'warm-ups of the experiments, thrown away', attempted: smoke * recorded.filter(r => r.file !== 'real/data/lengths.jsonl' && r.usedInResults).reduce((s, r) => s + r.sessions, 0), finished: 'no count was kept', how: {perSession: smoke}}];
const sum = (a, k) => a.reduce((s, x) => s + (x[k] ?? 0), 0), used = recorded.filter(r => r.usedInResults), aside = recorded.filter(r => !r.usedInResults);
const out = {kind: 'real model', what: 'Number of answers asked of the real model', recorded, derived, totals: {recordedAttempted: sum(recorded, 'attempted'), recordedDone: sum(recorded, 'done'), recordedNotDone: sum(recorded, 'attempted') - sum(recorded, 'done'),
  inResults: sum(used, 'attempted'), setAsideAfterInterruption: sum(aside, 'attempted'), derivedAttempted: sum(derived, 'attempted'), answerTokensRecorded: sum(recorded, 'answerTokens')},
  notCounted: 'Requests sent by hand: the first probe of the model server, 17 requests to measure how long a cancelled request goes on (15 of them cancelled on purpose), and the trials in the browser (16 on 2 January, 1 cancelled on purpose). Until 2 January the runner kept the runs of an unfinished trial in memory, so a crash would have lost them uncounted. No crash is known.'};
console.table(recorded.map(({file, ...r}) => ({file: file.slice(10), ...r}))); console.table(derived.map(({how, ...r}) => r)); console.log(out.totals);
if (process.argv.includes('--save')) save('real-ledger', out);
