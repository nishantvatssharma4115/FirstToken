// Module worker: keeps the page responsive while the lab calculates. A newer request makes the older one stop at its next step.
import {catalog, run, repeat} from './sim-engine.mjs';
let latest = 0;
self.onmessage = async ({data: {id, type, spec, times}}) => {
  if (type === 'run') latest = id;
  const mine = latest, stale = () => latest !== mine, progress = (done, total) => self.postMessage({id, progress: {done, total}});
  try {
    const value = type === 'catalog' ? await catalog() : type === 'run' ? await run(spec, {progress, stale}) : await repeat(spec, times, {progress, stale});
    self.postMessage(value === null ? {id, stale: true} : {id, value});
  } catch (e) { self.postMessage({id, error: String(e?.message || e)}); }
};
