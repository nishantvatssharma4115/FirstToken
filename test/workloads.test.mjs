import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {build} from '../workloads/build.mjs';

const dir = fileURLToPath(new URL('../workloads/', import.meta.url));
const read = name => readFileSync(dir + name, 'utf8');
const rows = name => read(name).trim().split('\n').map(line => JSON.parse(line));
const manifest = JSON.parse(read('manifest.json'));
const COUNTS = {calibration: 32, development: 30, validation: 30, evaluation: 100};
const CATEGORIES = ['factual', 'explanation', 'code_generation', 'code_explanation', 'debugging', 'math', 'summarization',
  'extraction', 'json', 'classification', 'rewriting', 'long_context', 'multi_step'].sort();
const splits = Object.fromEntries(Object.keys(COUNTS).map(s => [s, rows(`${s}.jsonl`)]));
const all = Object.values(splits).flat();
const words = text => text.split(/\s+/).filter(Boolean).length;

test('files match the builder and the manifest, byte for byte, on every build', () => {
  const first = build();
  assert.deepEqual(build(), first);
  for (const [name, text] of Object.entries(first)) assert.equal(read(name), text, name);
  for (const s of [...Object.values(manifest.splits), manifest.smoke])
    assert.equal(createHash('sha256').update(read(s.file)).digest('hex'), s.sha256, s.file);
  const run = spawnSync(process.execPath, [dir + 'build.mjs', '--check'], {encoding: 'utf8'});
  assert.equal(run.status, 0, run.stderr);
});

test('each split has its count, all 13 categories and balanced shapes', () => {
  for (const [name, list] of Object.entries(splits)) {
    assert.equal(list.length, COUNTS[name], name);
    assert.deepEqual([...new Set(list.map(r => r.category))].sort(), CATEGORIES, name);
    if (name === 'development') continue;
    for (const shape of ['SS', 'SL', 'LS', 'LL']) {
      const n = list.filter(r => r.shape === shape).length;
      assert.ok(Math.abs(n - list.length / 4) <= 0.2 * list.length / 4, `${name} ${shape}: ${n}`);
    }
  }
});

test('ids, prompts and long openings are unique', () => {
  const unique = (list, what) => assert.equal(new Set(list).size, list.length, what);
  unique(all.map(r => r.id), 'ids');
  unique(all.map(r => r.prompt), 'prompts');
  const long = all.filter(r => r.shape[0] === 'L');
  unique(long.map(r => r.prompt.split(/\s+/).slice(0, 30).join(' ')), 'first 30 words');
  unique(long.map(r => r.prompt.split(/\s+/).slice(0, 4).join(' ').toLowerCase()), 'first 4 words');
});

test('prompt sizes and token limits fit the shape', () => {
  for (const r of all) {
    const n = words(r.prompt);
    const [lo, hi] = r.shape[0] === 'S' ? [8, 120] : [450, 1700];
    assert.ok(n >= lo && n <= hi, `${r.id}: ${n} words`);
    const [min, max] = r.shape[1] === 'S' ? [48, 96] : [256, 384];
    assert.ok(r.maxTokens >= min && r.maxTokens <= max, `${r.id}: maxTokens ${r.maxTokens}`);
    // About 3 characters a token at worst keeps the prompt under 3000 tokens.
    assert.ok(r.prompt.length <= 9000, `${r.id}: ${r.prompt.length} characters`);
  }
});

test('no source appears in two splits, and smoke comes from development', () => {
  const entries = Object.entries(manifest.sourceAssignment);
  const names = entries.flatMap(([, list]) => list);
  assert.equal(new Set(names).size, names.length);
  // Check the prompt text too, not only what the manifest claims.
  for (const [split, list] of entries) for (const name of list) {
    const body = read('sources/' + name).trimEnd();
    for (const [other, prompts] of Object.entries(splits))
      assert.equal(prompts.some(r => r.prompt.includes(body)), other === split, `${name} in ${other}`);
  }
  const smoke = rows('smoke.jsonl');
  assert.equal(smoke.length, 10);
  for (const r of smoke) assert.deepEqual(r, splits.development.find(d => d.id === r.id));
  assert.equal(new Set(smoke.map(r => r.shape)).size, 4);
});
