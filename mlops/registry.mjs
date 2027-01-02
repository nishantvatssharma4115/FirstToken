// The model registry: one JSON file, replaced atomically, with an event log that can only grow.
import fs from 'node:fs';
import path from 'node:path';
import {sha256, manifestPath, ARTIFACTS} from './artifacts.mjs';

const STATUSES = ['champion', 'candidate', 'rejected', 'retired'];
const TYPES = ['registered', 'evaluated', 'promoted', 'rejected', 'rollback'];
// artifacts: where the models of this line are. Left out for the first line, whose file is older than this field.
export const emptyRegistry = (artifacts = ARTIFACTS.output_tokens) => ({version: 1, ...(artifacts === ARTIFACTS.output_tokens ? {} : {artifacts}), champion: null, previous: null, models: [], events: []});

// Each event carries the hash of the one before it, so an edited, reordered or removed entry breaks the chain.
const eventHash = ({hash, ...e}) => sha256(JSON.stringify(Object.keys(e).sort().map(k => [k, e[k]])));

export function appendEvent(reg, event) {
  const last = reg.events.at(-1);
  const e = {seq: (last?.seq ?? 0) + 1, ...event, previousHash: last?.hash ?? null};
  e.hash = eventHash(e);
  reg.events.push(e);
  return e;
}

// The champion history is replayed from the events: a promotion adds one, a rollback removes one.
export function championStack(events) {
  const stack = [];
  for (const e of events) {
    if (e.type === 'promoted') stack.push(e.model);
    if (e.type === 'rollback') stack.pop();
  }
  return stack;
}

// Returns a list of problems in plain words. Empty when the registry is consistent.
export function checkRegistry(reg) {
  const p = [];
  if (reg?.version !== 1 || !Array.isArray(reg.models) || !Array.isArray(reg.events)) return ['the registry has an unknown format'];
  if (reg.artifacts !== undefined && !Object.values(ARTIFACTS).includes(reg.artifacts)) p.push('the registry points at an unknown folder');
  let previousHash = null;
  for (const [i, e] of reg.events.entries()) {
    if (e.seq !== i + 1 || e.previousHash !== previousHash || e.hash !== eventHash(e)) {
      p.push(`event ${i + 1} was edited, removed or reordered after it was written`);
      break;
    }
    if (!TYPES.includes(e.type) || !e.at || !e.model) p.push(`event ${i + 1} is incomplete`);
    previousHash = e.hash;
  }
  const ids = reg.models.map(m => m.id);
  if (new Set(ids).size !== ids.length) p.push('a model id appears twice');
  for (const m of reg.models) {
    if (!STATUSES.includes(m.status)) p.push(`${m.id} has the unknown status "${m.status}"`);
    if (m.manifest !== manifestPath(m.id, reg.artifacts)) p.push(`${m.id} points at an unexpected manifest path`);
    if (!reg.events.some(e => e.type === 'registered' && e.model === m.id)) p.push(`${m.id} has no registration event`);
  }
  const champions = reg.models.filter(m => m.status === 'champion').map(m => m.id);
  const stack = championStack(reg.events);
  if (champions.length > 1) p.push('more than one model is marked champion');
  if ((champions[0] ?? null) !== reg.champion) p.push('the champion field and the model statuses disagree');
  if ((stack.at(-1) ?? null) !== reg.champion) p.push('the champion is not the one the event log leads to');
  if ((stack.at(-2) ?? null) !== reg.previous) p.push('the previous champion is not the one the event log leads to');
  return p;
}

export function loadRegistry(file, artifacts) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return emptyRegistry(artifacts); throw e; }
  return JSON.parse(text);
}

// Write to a temporary file in the same folder, flush it, then rename: a reader sees the old file or the new one, never half.
export function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'wx');
    try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } catch (e) { fs.rmSync(tmp, {force: true}); throw e; }
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
function lock(file) {
  const name = file + '.lock';
  for (let attempt = 0; attempt < 2; attempt++) {
    try { fs.writeFileSync(name, String(process.pid), {flag: 'wx'}); return () => fs.rmSync(name, {force: true}); } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const pid = Number(fs.readFileSync(name, 'utf8'));
      if (!pid || alive(pid)) break;
      fs.rmSync(name, {force: true});                    // left behind by a process that no longer exists
    }
  }
  throw new Error(`Another command is changing the registry. If none is running, delete ${name}.`);
}

// Read, change and write under a lock. The change is refused if the file is inconsistent or the log would lose an entry.
export function updateRegistry(file, change, artifacts) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const unlock = lock(file);
  try {
    const reg = loadRegistry(file, artifacts), before = reg.events.map(e => e.hash);
    const broken = checkRegistry(reg);
    if (broken.length) throw new Error('The registry is not consistent, so nothing was changed: ' + broken.join('; '));
    const result = change(reg);
    if (before.some((h, i) => reg.events[i]?.hash !== h)) throw new Error('The event log can only grow. Nothing was changed.');
    const after = checkRegistry(reg);
    if (after.length) throw new Error('The change would leave the registry inconsistent: ' + after.join('; '));
    writeAtomic(file, JSON.stringify(reg, null, 2) + '\n');
    return result;
  } finally { unlock(); }
}
