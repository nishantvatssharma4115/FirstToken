// The prompts of the length study: two sets, two authors, no shared document and no shared family (ml/length/PROTOCOL.md).
//   node workloads/length/build.mjs          write train.jsonl, test.jsonl and manifest.json
//   node workloads/length/build.mjs --check  exit 1 if anything on disk differs from the frozen fingerprints
import {readFileSync, writeFileSync, readdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {rng} from '../../real/client.mjs';

const dir = fileURLToPath(new URL('.', import.meta.url)), sha256 = t => createHash('sha256').update(t).digest('hex');
const read = p => readFileSync(dir + p, 'utf8').replace(/\r\n/g, '\n').trimEnd();
export const LIMITS = [128, 256, 512, 1024]; // the limits that are drawn by lot, without looking at the prompt
const SEEDS = {train: 301, test: 302};

export function build() {
  const files = {}, splits = {}, texts = {};
  for (const split of ['train', 'test']) {
    const r = rng(SEEDS[split]);
    const rows = read(`${split}/prompts.jsonl`).split('\n').map((l, i) => {
      const x = JSON.parse(l), prompt = x.doc ? x.prompt.replace('{{doc}}', () => read(`${split}/docs/${x.doc}.txt`)) : x.prompt;
      if (prompt.includes('{{doc}}')) throw new Error(`${split} ${i + 1}: unfilled document`);
      return {id: `len-${split}-${String(i + 1).padStart(3, '0')}`, family: x.family, doc: x.doc ?? null, appLimit: x.appLimit, lotLimit: LIMITS[Math.floor(r() * LIMITS.length)], prompt};
    });
    files[`${split}.jsonl`] = rows.map(x => JSON.stringify(x)).join('\n') + '\n'; texts[split] = rows;
    const families = new Set(rows.map(x => x.family));
    splits[split] = {file: `${split}.jsonl`, sha256: sha256(files[`${split}.jsonl`]), prompts: rows.length, families: families.size, withDocument: rows.filter(x => x.doc).length,
      documents: Object.fromEntries(readdirSync(dir + split + '/docs').sort().map(f => [f, sha256(read(`${split}/docs/${f}`))]))};
  }
  // Do the two sets overlap? Shared runs of eight words between any two prompts, as a number only.
  const grams = t => { const w = t.toLowerCase().split(/\W+/).filter(Boolean), s = new Set(); for (let i = 0; i + 8 <= w.length; i++) s.add(w.slice(i, i + 8).join(' ')); return s; };
  const known = new Set(texts.train.flatMap(x => [...grams(x.prompt)]));
  const overlap = {sharedFamilies: [...new Set(texts.test.map(x => x.family))].filter(f => texts.train.some(x => x.family === f)).length,
    testPromptsWithEightWordsInCommon: texts.test.filter(x => [...grams(x.prompt)].some(g => known.has(g))).map(x => x.id), identicalPrompts: texts.test.filter(x => texts.train.some(y => y.prompt === x.prompt)).length};
  files['manifest.json'] = JSON.stringify({version: '1.0.0', created: '2027-01-02', licence: 'Written for this project. All people and companies are fictional.', splits, overlap}, null, 2) + '\n';
  return files;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = build(), check = process.argv.includes('--check'); let bad = 0;
  for (const [name, text] of Object.entries(files)) { if (!check) { writeFileSync(dir + name, text); continue; } let old = null; try { old = readFileSync(dir + name, 'utf8'); } catch { /* missing */ } if (old !== text) { bad++; console.error(`${name} differs`); } }
  console.log(files['manifest.json'].match(/"overlap"[\s\S]*?\}/)[0]); process.exit(bad ? 1 : 0);
}
