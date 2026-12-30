const nf = new Intl.NumberFormat('en-US'), nf1 = new Intl.NumberFormat('en-US', {minimumFractionDigits: 1, maximumFractionDigits: 1}), nf2 = new Intl.NumberFormat('en-US', {minimumFractionDigits: 2, maximumFractionDigits: 2});
const no = v => v === null || v === undefined || Number.isNaN(v);
export const int = v => no(v) ? '–' : nf.format(Math.round(v));
export const dec = (v, d = 1) => no(v) ? '–' : (d === 2 ? nf2 : nf1).format(v);
export const pct = (v, d = 0) => no(v) ? '–' : (d ? nf1.format(v * 100) : nf.format(Math.round(v * 100))) + '%';
// Durations read like speech: 840 ms, 2.4 s, 1 min 12 s.
export const ms = v => no(v) ? '–' : v < 1000 ? nf.format(Math.round(v)) + ' ms' : v < 60000 ? (v < 10000 ? nf2 : nf1).format(v / 1000) + ' s' : Math.floor(v / 60000) + ' min ' + Math.round(v % 60000 / 1000) + ' s';
export const tokens = v => no(v) ? '–' : nf.format(v) + (v === 1 ? ' token' : ' tokens');
export const signed = (v, f = int) => no(v) ? '–' : (v > 0 ? '+' : v < 0 ? '−' : '') + f(Math.abs(v));
export const bytes = v => no(v) ? '–' : v > 1e9 ? nf1.format(v / 1e9) + ' GB' : nf.format(Math.round(v / 1e6)) + ' MB';
export const when = iso => { const d = new Date(iso); return Number.isNaN(+d) ? '–' : d.toLocaleString(undefined, {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'}); };
