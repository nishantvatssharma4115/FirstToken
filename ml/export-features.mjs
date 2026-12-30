// Prints {rows, finishAt, features} for the whole trace as JSON. Called by ml/data.py.
//   node ml/export-features.mjs f2
// The trace has no finish times, so they come from the frozen engine: arrival order, four workers, normal speed.
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {traceFeatures} from './features.mjs';

const engine = createRequire(import.meta.url)('../engine.js');
const rows = engine.parse(readFileSync(new URL('../data/code.csv', import.meta.url), 'utf8'));
const run = engine.replay(rows, engine.defaults, 'fifo', {type: 'constant', value: 1});
const finishAt = run.map(j => j.finish + rows[0][0]);
process.stdout.write(JSON.stringify({rows, finishAt, features: traceFeatures(rows, finishAt, process.argv[2] ?? 'f2')}));
