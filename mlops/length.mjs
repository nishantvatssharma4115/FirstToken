// The registry line for models that predict the answer length from the prompt.   node mlops/length.mjs <command>
// The same steps as mlops/cli.mjs (register, evaluate, promote, reject, rollback, verify), with its own registry, gates and evidence.
// Nothing here runs by itself: a candidate takes over only when a person promotes it, and that is refused unless every gate is passed.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {ROOT, ARTIFACTS, checkArtifact, sha256} from './artifacts.mjs';
import {createLifecycle} from './lifecycle.mjs';

const EVIDENCE = {predictor: 'ml/length/results/test.json', value: 'research/results/length-value.json'};
const HELP = `node mlops/length.mjs <command>
  list | register <id> [--champion] | evaluate <id> | promote <id> | reject <id> --reason "..." | rollback [--reason "..."] | verify | log
  Thresholds: mlops/length/policy.json. Evidence: ${Object.values(EVIDENCE).join(', ')}`;

// Which result belongs to which gate, and what the verdict is. Pure, so that it can be tested with made-up evidence.
export function judge({id, manifestSha256, policy, predictor, value}) {
  const checks = [], add = (gate, source, result, sentence) => checks.push({id: gate, source, result, sentence});
  const s = v => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v)}`, range = c => `[${s(c[0])}, ${s(c[1])}]`, P = policy.predictor, V = policy.scheduling;
  if (!predictor || predictor.frozen?.model !== id || predictor.frozen?.manifestSha256 !== manifestSha256) add('evidence', 'predictor', 'missing', 'There is no test of exactly this model on the test prompts.');
  else {
    const {P1, P2} = predictor.gates;
    add('P1', 'measured lengths', P1.value >= P.minPairOrderGain && P1.ci[0] > 0 ? 'pass' : P1.ci[1] < P.minPairOrderGain ? 'fail' : 'not shown', `Order of the work, above ordering by prompt length: ${s(P1.value)} ${range(P1.ci)}, needed at least +${P.minPairOrderGain}.`);
    add('P2', 'measured lengths', P2.value >= P.coverage80[0] && P2.value <= P.coverage80[1] ? 'pass' : 'fail', `The 80% interval held for ${Math.round(100 * P2.value)}% of the answers, allowed ${P.coverage80.map(v => 100 * v).join(' to ')}%.`);
  }
  if (!value || value.model !== id || value.manifestSha256 !== manifestSha256) add('evidence', 'scheduling', 'missing', 'There is no measurement of exactly this model in the scheduler.');
  else if (value.plan?.split !== 'test' || !['P3', 'S1', 'S2', 'H1', 'H2', 'C1'].every(k => value.gates?.[k])) add('evidence', 'scheduling', 'missing', 'The measurement was not made with the test prompts, or its main condition has no complete trial.');
  else if (!(value.gates.trials >= value.gates.plannedTrials)) add('evidence', 'scheduling', 'missing', `${value.gates.trials} of ${value.gates.plannedTrials} planned trials are complete.`);
  else {
    const open = (value.problems ?? []).filter(p => p.startsWith(value.mainCondition ?? '')); // what happened in the other condition decides nothing
    if (open.length) add('complete', 'real model', 'not shown', `The measurement has open problems: ${open.join('; ')}.`);
    const g = value.gates, pct = v => v === null ? 'unknown' : s(Math.round(1000 * v) / 10) + '%', ci = c => `[${c.map(pct).join(', ')}]`;
    add('P3', 'measured cost', g.P3.p99Ms <= P.maxLatencyP99Ms ? 'pass' : 'fail', `99 of 100 predictions took at most ${g.P3.p99Ms} ms, allowed ${P.maxLatencyP99Ms} ms.`);
    const real = x => [x.mean, ...x.ci].every(Number.isFinite), ask = f => (x, ...more) => real(x) ? f(x, ...more) : 'not shown'; // null <= 0.1 is true in JavaScript
    const less = ask((x, gain) => x.ci[1] < 0 && x.mean <= -gain ? 'pass' : x.ci[0] >= 0 ? 'fail' : 'not shown'), harm = ask(x => x.mean <= V.maxHarm && x.ci[1] <= V.maxHarmUpper ? 'pass' : x.ci[0] > V.maxHarm ? 'fail' : 'not shown');
    add('S1', 'real model', less(g.S1, V.minGain), `First text against the same rule without a prediction: ${pct(g.S1.mean)} ${ci(g.S1.ci)}, needed at least −${100 * V.minGain}% with the whole interval below 0.`);
    add('S2', 'real model', less(g.S2, 0), `First text against arrival order: ${pct(g.S2.mean)} ${ci(g.S2.ci)}.`);
    add('H1', 'real model', harm(g.H1), `First text of long prompts against arrival order: ${pct(g.H1.mean)} ${ci(g.H1.ci)}, allowed +${100 * V.maxHarm}% and at most +${100 * V.maxHarmUpper}% at the upper end.`);
    add('H2', 'real model', harm(g.H2), `Longest wait against arrival order: ${pct(g.H2.mean)} ${ci(g.H2.ci)}, the same limits.`);
    add('C1', 'real model', !Number.isFinite(g.C1.totalTime) ? 'not shown' : g.C1.finished >= g.C1.finishedReference && g.C1.totalTime <= V.maxTotalTime ? 'pass' : 'fail', `${g.C1.finished} requests finished, ${g.C1.finishedReference} in arrival order. Time to finish everything: ${pct(g.C1.totalTime)}, allowed +${100 * V.maxTotalTime}%.`);
  }
  const verdict = checks.every(c => c.result === 'pass') ? 'pass' : checks.some(c => c.result === 'fail') ? 'fail' : 'inconclusive';
  return {verdict, checks, reasons: checks.filter(c => c.result !== 'pass').map(c => c.sentence)};
}

export function createLengthLifecycle({root = ROOT, now} = {}) {
  const at = f => path.join(root, f), read = f => { try { const bytes = fs.readFileSync(at(f)); return {json: JSON.parse(bytes), sha256: sha256(bytes)}; } catch { return {json: null, sha256: null}; } };
  return createLifecycle({root, now, line: {
    dir: 'mlops/length', artifacts: ARTIFACTS.answer_tokens,
    check: (id, pinned) => checkArtifact(id, {root, pinned, task: 'answer_tokens'}),
    metrics: m => { const c = m.metrics?.crossValidation ?? {}; return {cvPairOrder: c.pairOrder ?? null, cvMae: c.meanAbsoluteTokens ?? null, cvSpearman: c.rankCorrelation ?? null}; },
    compare({id, manifestSha256, policy}) {
      const predictor = read(EVIDENCE.predictor), value = read(EVIDENCE.value), r = judge({id, manifestSha256, policy, predictor: predictor.json, value: value.json});
      return {...r, evidence: {predictor: {file: EVIDENCE.predictor, sha256: predictor.sha256}, value: {file: EVIDENCE.value, sha256: value.sha256}}};
    }}});
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, id] = process.argv.slice(2), i = process.argv.indexOf('--reason'), reason = i > 0 ? process.argv[i + 1] : '', life = createLengthLifecycle();
  try {
    if (command === 'list') console.table(life.registry().models.map(m => ({model: m.id, status: m.status, evaluation: m.evaluation?.verdict ?? '-'})));
    else if (command === 'register') console.log(life.register(id, {champion: process.argv.includes('--champion')}).status);
    else if (command === 'evaluate') { const e = life.evaluate(id); console.log(`${id} against ${e.champion}: ${e.verdict.toUpperCase()}`); for (const c of e.checks) console.log(`  ${c.id.padEnd(9)}${c.result.padEnd(11)}${c.sentence}`); }
    else if (command === 'promote') console.log(`${life.promote(id, {reason}).id} is in charge now`);
    else if (command === 'reject') console.log(`${life.reject(id, {reason}).id} is rejected`);
    else if (command === 'rollback') console.log(`back to ${life.rollback({reason}).champion.id}`);
    else if (command === 'verify') { const v = life.verify(); if (process.argv.includes('--json')) console.log(JSON.stringify(v)); else console.table(v.rows.map(r => ({item: r.item, ok: r.ok, problems: r.problems.join('; ')}))); process.exitCode = v.ok ? 0 : 1; }
    else if (command === 'log') for (const e of life.registry().events) console.log(e.at, e.type.padEnd(10), e.model, '-', e.note);
    else { console.log(HELP); process.exitCode = command ? 2 : 0; }
  } catch (e) { if (!e.refused) throw e; console.error(e.message); process.exitCode = 1; }
}
