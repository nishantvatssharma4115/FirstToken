// Builds the benchmark corpus from prompts/ and sources/.
//   node workloads/build.mjs          write the JSONL files, smoke.jsonl and manifest.json
//   node workloads/build.mjs --check  verify the files on disk, exit 1 if anything differs
import {readFileSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath, pathToFileURL} from 'node:url';
import calibration from './prompts/calibration.mjs';
import development from './prompts/development.mjs';
import validation from './prompts/validation.mjs';
import evaluation from './prompts/evaluation.mjs';

const dir = fileURLToPath(new URL('.', import.meta.url));
const SPLITS = {calibration, development, validation, evaluation};
const PREFIX = {calibration: 'cal', development: 'dev', validation: 'val', evaluation: 'eval'};
const SMOKE = ['dev-002', 'dev-004', 'dev-009', 'dev-010', 'dev-017', 'dev-019', 'dev-022', 'dev-025', 'dev-027', 'dev-029'];

const sha256 = text => createHash('sha256').update(text).digest('hex');
const words = text => text.split(/\s+/).filter(Boolean).length;
const read = name => readFileSync(dir + 'sources/' + name, 'utf8').replace(/\r\n/g, '\n').trimEnd();
const jsonl = rows => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
const tally = (list, key) => list.reduce((out, x) => (out[key(x)] = (out[key(x)] || 0) + 1, out), {});

// A long prompt is the question first and then each document, so two prompts never share their opening.
const assemble = spec => [spec.prompt, ...spec.sources.map(name => `--- ${name.replace(/^code\//, '').replace(/\.txt$/, '')} ---\n${read(name)}`)].join('\n\n');

function distribution(rows) {
  const n = rows.map(r => words(r.prompt)).sort((a, b) => a - b);
  return {min: n[0], median: n[Math.floor((n.length - 1) / 2)], max: n.at(-1), maxCharacters: Math.max(...rows.map(r => r.prompt.length))};
}

export function build() {
  const files = {}, splits = {}, assignment = {}, rows = {};
  for (const [split, specs] of Object.entries(SPLITS)) {
    rows[split] = specs.map((spec, i) => ({id: `${PREFIX[split]}-${String(i + 1).padStart(3, '0')}`, split, category: spec.category,
      shape: spec.shape, prompt: assemble(spec), maxTokens: spec.maxTokens, constraints: spec.constraints}));
    files[`${split}.jsonl`] = jsonl(rows[split]);
    assignment[split] = [...new Set(specs.flatMap(s => s.sources))].sort();
    const short = rows[split].filter(r => r.shape[0] === 'S'), long = rows[split].filter(r => r.shape[0] === 'L');
    splits[split] = {
      file: `${split}.jsonl`, count: rows[split].length, sha256: sha256(files[`${split}.jsonl`]),
      shapes: tally(rows[split], r => r.shape),
      categories: tally(rows[split], r => r.category),
      categoryByShape: Object.fromEntries(Object.keys(tally(rows[split], r => r.category)).sort()
        .map(c => [c, tally(rows[split].filter(r => r.category === c), r => r.shape)])),
      promptWords: {all: distribution(rows[split]), short: distribution(short), long: distribution(long)},
    };
  }
  const byId = new Map(rows.development.map(r => [r.id, r]));
  files['smoke.jsonl'] = jsonl(SMOKE.map(id => byId.get(id)));
  const sources = Object.fromEntries(Object.values(assignment).flat().sort().map(name => [name, sha256(read(name))]));
  files['manifest.json'] = JSON.stringify({
    version: '1.0.0',
    created: '2026-12-31',
    licence: 'Prompts and documents were written for this project. Files under sources/code are frozen excerpts of this repository. All people and companies are fictional.',
    splits,
    smoke: {file: 'smoke.jsonl', sha256: sha256(files['smoke.jsonl']), ids: SMOKE},
    sourceAssignment: assignment,
    sourceSha256: sources,
    rules: {
      calibration: 'Measure worker speed and fit size estimates. Do not report policy results from it.',
      development: 'Build and debug the harness and policies. smoke.jsonl is a subset of it for quick checks.',
      validation: 'Test the calibrated simulator before policies are compared.',
      evaluation: 'Final comparison only. It is frozen before policies are compared. Do not tune anything on it.',
      scheduling: 'No scheduling rule may read shape, category, constraints or any answer length. shape and category are labels for analysis only.',
      maxTokens: 'A safety limit, not a target and not a measure of the answer length.',
      changes: 'Any change to a prompt or source needs a new version number.',
    },
  }, null, 2) + '\n';
  return files;
}

function check() {
  const files = build(), bad = [];
  const disk = name => { try { return readFileSync(dir + name, 'utf8'); } catch { return null; } };
  for (const [name, text] of Object.entries(files)) if (disk(name) !== text) bad.push(`${name} differs from what build.mjs would write`);
  try {
    const m = JSON.parse(disk('manifest.json'));
    for (const s of [...Object.values(m.splits), m.smoke]) if (sha256(disk(s.file) ?? '') !== s.sha256) bad.push(`${s.file} does not match the manifest hash`);
    for (const [name, hash] of Object.entries(m.sourceSha256)) if (sha256(read(name)) !== hash) bad.push(`sources/${name} does not match the manifest hash`);
  } catch (e) { bad.push('manifest.json or a source cannot be read: ' + e.message); }
  return bad;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--check')) {
    const bad = check();
    for (const b of bad) console.error(b);
    console.log(bad.length ? 'corpus check failed' : 'corpus check passed');
    process.exitCode = bad.length ? 1 : 0;
  } else {
    for (const [name, text] of Object.entries(build())) writeFileSync(dir + name, text);
    console.log('corpus written');
  }
}
