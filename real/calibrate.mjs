// Fits the simulator's speeds to this machine, from the CALIBRATION prompts only. The other splits are never read here.
//
//   node real/calibrate.mjs --workers N [--save]
//
//   alone    every prompt once, one at a time: overhead + reading ms per prompt token + writing ms per answer token
//   shared   (N > 1) every prompt once with N in flight, all sent at the start: cost of one step of the model for 1 and for N answers
import {parseArgs} from 'node:util';
import {startSystem, makeTrial, runOnce} from './run.mjs';
import {environment, powerState, watchPauses} from './system.mjs';
import {leastSquares, mean, median, sd, round, readWorkload, save} from './client.mjs';

const {values: args} = parseArgs({options: {workers: {type: 'string', default: '1'}, save: {type: 'boolean', default: false}}});
const workers = Number(args.workers), sys = await startSystem({slots: workers, workers}), before = await powerState(), pauses = watchPauses();
try {
  await runOnce({port: sys.port, trial: makeTrial({workload: 'smoke', seed: 1, pattern: 'burst'}), policy: 'fifo', workers});
  const all = seed => makeTrial({workload: 'calibration', seed, pattern: 'burst'});
  const one = await runOnce({port: sys.port, trial: all(101), policy: 'fifo', workers: 1}), rows = one.rows.filter(r => r.state === 'done' && r.first !== null), shapes = Object.fromEntries(readWorkload('calibration').map(r => [r.id, r.shape]));
  if (rows.length < one.rows.length) console.log(`${one.rows.length - rows.length} requests did not finish`);
  // First text: overhead + reading. Afterwards: writing. Times are the gateway's, from handing a request over to getting the slot back.
  const [overheadMs, readMsPerToken] = leastSquares(rows.map(r => [r.promptTokens]), rows.map(r => r.first - r.wait));
  const writing = rows.filter(r => r.answerTokens > 8), writeMsPerToken = writing.reduce((s, r) => s + r.released - r.first, 0) / writing.reduce((s, r) => s + r.answerTokens - 1, 0);
  const service = rows.map(r => r.released - r.wait), fitted = rows.map(r => overheadMs + readMsPerToken * r.promptTokens + writeMsPerToken * (r.answerTokens - 1));
  const alone = {overheadMs, readMsPerToken, writeMsPerToken, meanServiceMs: mean(service), medianServiceMs: median(service), fitErrorMs: mean(service.map((s, i) => Math.abs(s - fitted[i])))};
  const out = {kind: 'real model', what: 'Speeds of the real model, fitted on the calibration prompts', environment: await environment({server: sys.server, model: sys.model}), workers, prompts: rows.length,
    alone: Object.fromEntries(Object.entries(alone).map(([k, v]) => [k, round(v, 4)])), rates: {inputRate: round(1000 / readMsPerToken, 1), outputRate: round(1000 / writeMsPerToken, 1)}};
  if (workers > 1) {
    const many = await runOnce({port: sys.port, trial: all(102), policy: 'fifo', workers}), done = many.rows.filter(r => r.state === 'done');
    // While N answers are written together each of them advances one token per step. Reading a prompt stops the others.
    const spans = done.map(r => [r.at + r.first, r.at + r.released, r.answerTokens - 1]), last = Math.max(...many.rows.map(r => r.at + r.wait)); // after the last start the machine is no longer full
    const reading = done.reduce((s, r) => s + r.promptTokens * readMsPerToken + overheadMs, 0), tokens = spans.reduce((s, [a, b, n]) => s + n * Math.min(1, Math.max(0, last - a) / (b - a)), 0);
    const stepShared = (last - reading) / (tokens / workers), perSeq = Math.max(0, (stepShared - writeMsPerToken) / (workers - 1));
    out.shared = {meanServiceMs: round(mean(done.map(r => r.released - r.wait)), 1), tookMs: round(many.end - many.begin, 0), oneAtATimeTookMs: round(one.end - one.begin, 0), throughputGain: round((one.end - one.begin) / (many.end - many.begin), 3), stepBaseMs: round(writeMsPerToken - perSeq, 3), stepPerSeqMs: round(perSeq, 3)};
  }
  out.answers = {meanTokens: round(mean(rows.map(r => r.answerTokens)), 1), spread: round(sd(rows.map(r => r.answerTokens)), 1), byShape: Object.fromEntries(['SS', 'SL', 'LS', 'LL'].map(s => [s, round(mean(rows.filter(r => shapes[r.id] === s).map(r => r.answerTokens)), 1)])), cutOff: rows.filter(r => r.finish === 'length').length};
  out.lengths = rows.map(r => [r.promptTokens >= 400, r.answerTokens]); // for drawing plausible answer lengths when a setting is tuned
  if (out.shared && !(out.shared.stepBaseMs >= 0 && out.shared.throughputGain > 1)) throw new Error('The shared run makes no sense: ' + JSON.stringify(out.shared));
  if (pauses.longest()) throw new Error('The computer slept during the calibration. Nothing is saved; run it again with the lid open.');
  const after = await powerState(); if (before.lowPowerMode !== after.lowPowerMode) throw new Error('Low Power Mode was switched during the calibration. Nothing is saved; run it again.');
  console.log(JSON.stringify({...out, environment: undefined}, null, 1));
  console.table(rows.map(r => ({id: r.id, prompt: r.promptTokens, answer: r.answerTokens, finish: r.finish, wait: round(r.wait, 0), read: round(r.first - r.wait, 0), write: round(r.released - r.first, 0)})).slice(0, 12));
  if (args.save) save('real-calibration', out);
} catch (e) { console.error(e.message); process.exitCode = 1; } finally { await sys.stop(); process.exit(); }
