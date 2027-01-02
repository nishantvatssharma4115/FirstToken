// How long are the full answers to the prompts of the length study? Each prompt is answered once, with the same generous limit.
//   node real/length-collect.mjs train             finished batches are kept, run it again to continue
//   node real/length-collect.mjs test              refused until ml/length/frozen.json names a committed model
//   node real/length-collect.mjs train --check     24 prompts again with their own smaller limits: is the served length min(full, limit)?
// Stored: ids, counts, times. Never the prompt and never the answer.
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readWorkload, rng, shuffle} from './client.mjs';
import {batteryLow, powerState, watchPauses} from './system.mjs';

export const LIMIT = 1024, BATCH = 20;
const here = p => fileURLToPath(new URL('../' + p, import.meta.url));
export const lengthsFile = (split, check = false) => here(`real/data/length-${split}${check ? '-check' : ''}.jsonl`);
export const readLengths = (split, check) => { const f = lengthsFile(split, check); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []; };

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const {startSystem, runOnce, onlyOne} = await import('./run.mjs'); // here and not above: run.mjs itself needs the lengths (length-trials.mjs)
  const split = process.argv[2], check = process.argv.includes('--check');
  if (!['train', 'test'].includes(split)) throw new Error('train or test');
  const committed = f => { try { return execFileSync('git', ['show', 'HEAD:' + f], {cwd: here('.'), stdio: ['ignore', 'pipe', 'ignore']}).equals(fs.readFileSync(here(f))); } catch { return false; } };
  if (split === 'test' && !(committed('ml/length/frozen.json') && committed(`ml/length/artifacts/${JSON.parse(fs.readFileSync(here('ml/length/frozen.json'))).model}/manifest.json`))) throw new Error('the predictor is not frozen yet, so the test answers must not exist');
  const have = new Set(readLengths(split, check).map(r => r.id)), rows = readWorkload('length/' + split);
  // For the check: prompts whose smaller limit is real, and that differ in kind.
  const wanted = check ? shuffle(rows, rng(11)).filter(r => r.lotLimit < LIMIT).slice(0, 24).map(r => ({...r, maxTokens: r.lotLimit})) : rows.map(r => ({...r, maxTokens: LIMIT}));
  const todo = wanted.filter(r => !have.has(r.id)); console.log(`${split}: ${wanted.length - todo.length} of ${wanted.length} done`);
  if (todo.length) {
    const letGo = onlyOne(here('.firsttoken/measuring')), power = await powerState(), sys = await startSystem({slots: 4, workers: 4}), pauses = watchPauses();
    let stop = false; for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => { stop = true; console.log('stopping after this batch'); });
    try {
      for (let i = 0; i < todo.length && !stop; i += BATCH) {
        if (await batteryLow()) { console.log('The battery is below 20%. Run the same command again later.'); break; }
        const batch = todo.slice(i, i + BATCH), {rows: out, begin, end} = await runOnce({port: sys.port, trial: batch.map(row => ({at: 0, row})), policy: 'fifo', workers: 4}), slept = pauses.longest();
        const ok = out.filter(r => r.state === 'done');
        fs.appendFileSync(lengthsFile(split, check), ok.map(r => { const row = batch.find(b => b.id === r.id); return JSON.stringify({id: r.id, limit: row.maxTokens, promptTokens: r.promptTokens, answerTokens: r.answerTokens, finish: r.finish, readMs: r.readMs, writeMs: r.writeMs, answer: r.answer, power: power.power, ...(slept ? {sleptMs: slept} : {})}) + '\n'; }).join(''));
        console.log(`${Math.min(i + BATCH, todo.length)} of ${todo.length}  ${((end - begin) / 1000).toFixed(0)} s  finished ${ok.length} of ${batch.length}`); // no lengths: nobody should look at the test set by accident
        for (const bad of out.filter(r => r.state !== 'done')) console.log(`  not finished: ${bad.id} ${bad.state} ${bad.error}`);
      }
    } finally { pauses.stop(); await sys.stop(); letGo(); }
  }
  process.exit(0);
}
