// The page's side of the simulation worker. If a module worker cannot start, the same code runs in the page in small steps.
import * as engine from './sim-engine.mjs';
export function createSim() {
  let worker = null, broken = false, next = 0, latest = 0; const open = new Map();
  const inPage = async (id, type, spec, times, progress) => { const stale = () => type !== 'catalog' && latest > id; return type === 'catalog' ? engine.catalog() : type === 'run' ? engine.run(spec, {progress, stale}) : engine.repeat(spec, times, {progress, stale}); };
  try {
    worker = new Worker(new URL('./sim-worker.mjs', import.meta.url), {type: 'module'});
    worker.onmessage = ({data}) => { const job = open.get(data.id); if (!job) return; if (data.progress) return job.progress?.(data.progress.done, data.progress.total); open.delete(data.id); data.error ? job.reject(Error(data.error)) : job.resolve(data.stale ? null : data.value); };
    worker.onerror = () => { broken = true; for (const [id, job] of open) { open.delete(id); inPage(id, job.type, job.spec, job.times, job.progress).then(job.resolve, job.reject); } };
  } catch { broken = true; }
  const call = (type, spec, times, progress) => {
    const id = ++next; if (type === 'run') latest = id;
    if (broken) return inPage(id, type, spec, times, progress);
    return new Promise((resolve, reject) => { open.set(id, {resolve, reject, progress, type, spec, times}); worker.postMessage({id, type, spec, times}); });
  };
  return {catalog: () => call('catalog'), run: (spec, progress) => call('run', spec, 0, progress), repeat: (spec, times, progress) => call('repeat', spec, times, progress), close: () => { worker?.terminate(); open.clear(); }};
}
