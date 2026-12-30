// Model lifecycle for the output-length estimators.   node mlops/cli.mjs <command>   (run without a command for help)
import fs from 'node:fs';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {createLifecycle} from './lifecycle.mjs';
import {evaluationReport} from './report.mjs';
import {drift, shift} from './drift.mjs';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';

const HELP = `node mlops/cli.mjs <command>

  list                                  the models, their status and the reason for it
  register <id> [--champion]            check an artifact in ml/artifacts/<id>/ and add it. --champion only for the first model
  evaluate <id> [--strict]              compare it with the champion on the validation rows. --strict exits 1 unless it passes
  promote <id>                          make it champion. Needs a passing evaluation against the current champion
          --override --reason "..."     promote anyway. The override and the reason stay in the event log
  reject <id> [--reason "..."]          reject it, with the reasons from its evaluation
  rollback [--reason "..."]             go back to the previous champion
  drift [id]                            compare recent traffic with the training rows
          --recent <file.csv>           recent rows in the format of data/code.csv (default: the validation rows)
          --shift-input <k> --shift-output <k> --shift-rate <k>   alter the recent rows on purpose, for a demonstration
          --strict                      exit 1 when a large shift is found
  report <id> [--out <file.md>]         write the evaluation as markdown (default mlops/reports/<id>.md)
  verify                                check hashes, dataset, feature versions, evaluations and the event log
  log                                   the event log

  --json prints the result as JSON.  --root <folder> uses another project folder.`;

const table = rows => {
  const keys = Object.keys(rows[0] ?? {}), width = keys.map(k => Math.max(k.length, ...rows.map(r => String(r[k]).length)));
  const line = cells => cells.map((c, i) => String(c).padEnd(width[i])).join('  ').trimEnd();
  return [line(keys), line(width.map(w => '-'.repeat(w))), ...rows.map(r => line(keys.map(k => r[k])))].join('\n');
};
const num = (v, digits = 2) => v === null || v === undefined ? '-' : v.toFixed(digits);

export function run(argv, {out = console.log} = {}) {
  const {values: o, positionals: [command, id]} = parseArgs({args: argv, allowPositionals: true, options: {
    champion: {type: 'boolean'}, override: {type: 'boolean'}, strict: {type: 'boolean'}, json: {type: 'boolean'}, help: {type: 'boolean'},
    reason: {type: 'string'}, recent: {type: 'string'}, out: {type: 'string'}, root: {type: 'string'},
    'shift-input': {type: 'string'}, 'shift-output': {type: 'string'}, 'shift-rate': {type: 'string'}}});
  if (!command || o.help) { out(HELP); return command || o.help ? 0 : 2; }
  const life = createLifecycle(o.root ? {root: path.resolve(o.root)} : {});
  const print = (data, text) => out(o.json ? JSON.stringify(data, null, 2) : text);
  const need = () => { if (!id) throw Object.assign(new Error(`${command} needs a model id`), {refused: true}); };

  switch (command) {
    case 'list': {
      const reg = life.registry();
      print(reg, reg.models.length ? table(reg.models.map(m => ({model: m.id, kind: m.kind, status: m.status, 'val error': num(m.metrics.valMae),
        'val rank corr.': num(m.metrics.valSpearman), evaluation: m.evaluation ? `${m.evaluation.verdict} against ${m.evaluation.champion}` : '-'})))
        : 'No models are registered.');
      return 0;
    }
    case 'register': need(); { const m = life.register(id, {champion: o.champion}); print(m, `${id} registered as ${m.status}.`); return 0; }
    case 'evaluate': need(); {
      const e = life.evaluate(id);
      print(e, [`${id} against ${e.champion}: ${e.verdict.toUpperCase()}  (${e.method.seconds} s)`, '', ...e.checks.map(c => `  ${c.result.padEnd(12)} ${c.sentence}`), '',
        `  Other block lengths: ${e.sensitivity.map(s => `${s.blockRows} rows ${s.verdict}`).join(', ')}.`].join('\n'));
      return o.strict && e.verdict !== 'pass' ? 1 : 0;   // a failing candidate is a valid result, not a failed command
    }
    case 'promote': need(); { const m = life.promote(id, o); print(m, `${id} is now the champion.${m.decision.override ? ' This was an override and is recorded as one.' : ''}`); return 0; }
    case 'reject': need(); { const m = life.reject(id, o); print(m, `${id} rejected. ${m.decision.reasons.join(' ')}`); return 0; }
    case 'rollback': { const r = life.rollback(o); print(r, `${r.champion.id} is the champion again, in place of ${r.from}.`); return 0; }
    case 'drift': {
      const reg = life.registry(), m = life.entry(reg, id ?? reg.champion), {model} = life.trusted(m.id, m.manifestSha256);
      const k = Object.fromEntries(['input', 'output', 'rate'].map(n => [n, o['shift-' + n] === undefined ? 1 : Number(o['shift-' + n])]));
      if (!Object.values(k).every(v => Number.isFinite(v) && v > 0)) throw Object.assign(new Error('A shift must be a number above 0'), {refused: true});
      let recent = o.recent ? createRequire(import.meta.url)('../engine.js').parse(fs.readFileSync(o.recent, 'utf8')) : life.data().val;
      const altered = Object.values(k).some(v => v !== 1);
      if (altered) recent = shift(recent, k);
      const policy = JSON.parse(fs.readFileSync(path.join(life.root, 'mlops/policy.json'), 'utf8'));
      const r = {...drift({model, reference: life.data().train, recent, policy}), recentRows: o.recent ?? 'validation rows', altered: altered ? k : null};
      print(r, [`${m.id}: ${r.windows.recent} recent rows (${r.recentRows}) against ${r.windows.reference} training rows.`,
        ...(altered ? [`The recent rows were ALTERED ON PURPOSE: prompt size x${k.input}, output x${k.output}, arrival rate x${k.rate}.`] : []), '',
        ...r.signals.map(s => `  ${s.level.padEnd(7)} ${s.sentence}`), '', r.summary].join('\n'));
      return o.strict && r.level === 'act' ? 1 : 0;
    }
    case 'report': need(); {
      const m = life.entry(life.registry(), id);
      if (!m.evaluation) throw Object.assign(new Error(`${id} has not been evaluated`), {refused: true});
      const text = evaluationReport(life.readEvaluation(m.evaluation), JSON.parse(fs.readFileSync(path.join(life.root, 'mlops/policy.json'), 'utf8')), m.decision);
      const file = o.out ? path.resolve(o.out) : path.join(life.root, 'mlops/reports', id + '.md');
      fs.mkdirSync(path.dirname(file), {recursive: true});
      fs.writeFileSync(file, text);
      print({file}, `Wrote ${file}`);
      return 0;
    }
    case 'verify': {
      const r = life.verify();
      print(r, [...r.rows.map(x => `  ${x.ok ? 'ok  ' : 'FAIL'}  ${x.item}${x.note ? ` (${x.note})` : ''}${x.problems.length ? ': ' + x.problems.join('; ') : ''}`), '',
        r.ok ? `All ${r.rows.length} checks passed.` : `${r.rows.filter(x => !x.ok).length} of ${r.rows.length} checks FAILED.`].join('\n'));
      return r.ok ? 0 : 1;
    }
    case 'log': { const e = life.registry().events; print(e, e.map(x => `${String(x.seq).padStart(3)}  ${x.at}  ${x.type.padEnd(10)} ${x.model}${x.override ? '  [OVERRIDE]' : ''}  ${x.note}`).join('\n')); return 0; }
    default: out(HELP); return 2;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  try { process.exitCode = run(process.argv.slice(2)); } catch (e) {
    console.error(e.refused || e.code?.startsWith('ERR_PARSE_ARGS') ? `Refused: ${e.message}` : e.stack);
    process.exitCode = 1;
  }
}
