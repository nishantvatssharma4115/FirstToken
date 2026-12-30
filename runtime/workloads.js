'use strict';
// Repeatable demo bursts. Sizes are declared input tokens; no prompt text exists. Deadlines are for the first token.
const BURST = [4000, 9000, 300, 120, 800, 60, 500, 200, 90, 400]; // one busy job, one long job, eight small ones
const job = (inputTokens, more) => ({inputTokens, ...more});
const SCENARIOS = {
  mixed: BURST.map(n => job(n)),
  'long-first': [12000, 9000, 7000, 150, 90, 240, 60, 320, 110, 80].map(n => job(n)),
  tenants: [...[3000, 2600, 2800, 2400, 2900, 2500].map(n => job(n, {tenant: 'batch'})), job(400, {tenant: 'chat', priority: 0}),
    job(700, {tenant: 'search'}), job(300, {tenant: 'chat', priority: 0}), job(600, {tenant: 'search'})],
  deadlines: [[6000, 20000], [3000, 15000], [500, 2500], [200, 2000], [900, 4000], [4000, 12000], [150, 1800], [700, 3500], [300, 3000], [2000, 9000]]
    .map(([n, deadlineMs]) => job(n, {deadlineMs})),
};
module.exports = {BURST, SCENARIOS};
