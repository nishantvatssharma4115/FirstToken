// Evidence about processes that works without listing them. `pgrep` and `ps` need a system service that a restricted environment may refuse,
// and "no answer" is not "no process".
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Only ESRCH says that there is no such process. EPERM means there is one that we may not signal; anything else is not evidence at all.
export function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) throw new Error(`not a process id: ${pid}`);
  try { process.kill(pid, 0); return true; } catch (e) { if (e.code === 'ESRCH') return false; if (e.code === 'EPERM') return true; throw e; }
}

// Every Node process started with `env`, and every one it starts in turn, writes down who it is and who started it, before its own code runs.
// -> {env, list() -> [{pid, ppid, script}], remove()}
export function notedProcesses() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'firsttoken-noted-')), file = path.join(dir, 'processes'), hook = path.join(dir, 'note.cjs');
  fs.writeFileSync(file, '');
  fs.writeFileSync(hook, `require('fs').appendFileSync(${JSON.stringify(file)}, JSON.stringify({pid: process.pid, ppid: process.ppid, script: require('path').basename(process.argv[1] ?? '')}) + '\\n');\n`);
  return {env: {NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require ${JSON.stringify(hook)}`.trim()},
    list: () => fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)), remove: () => fs.rmSync(dir, {recursive: true, force: true})};
}
