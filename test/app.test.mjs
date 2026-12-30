// Structural checks on the browser application. They catch what a page would only reveal when a visitor opens it:
// a missing module, a policy violation, a colour pair nobody can read.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import * as f from '../web/app/lib/format.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), app = path.join(root, 'web/app');
const walk = d => fs.readdirSync(d, {withFileTypes: true}).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
const files = walk(app), text = p => fs.readFileSync(p, 'utf8'), rel = p => path.relative(root, p);
const scripts = files.filter(p => p.endsWith('.mjs')), sheets = files.filter(p => p.endsWith('.css'));
const MOUNTS = {'/lib/scheduler/': 'scheduler/', '/lib/sim/': 'sim/', '/lib/advisor/': 'advisor/', '/lib/ml/': 'ml/', '/app/': 'web/app/'};

test('every module the app imports exists', () => {
  for (const p of scripts) for (const m of text(p).matchAll(/(?:from\s*|import\s*\(?\s*)['"]([^'"`$]+)['"]/g)) {
    const mount = Object.keys(MOUNTS).find(k => m[1].startsWith(k));
    const target = mount ? path.join(root, MOUNTS[mount], m[1].slice(mount.length)) : path.resolve(path.dirname(p), m[1]);
    assert.ok(fs.existsSync(target), `${rel(p)} imports ${m[1]}, which does not exist`);
  }
});
test('every page in the navigation has a view that can be mounted', () => {
  for (const [, id] of text(path.join(app, 'main.mjs')).matchAll(/\['(\w+)', '[^']+'\]/g)) {
    assert.match(text(path.join(app, 'views', id + '.mjs')), /export default\s*\{[^]*mount\s*[(:]/, id);
    assert.ok(fs.existsSync(path.join(app, 'views', id + '.css')), id + '.css');
    assert.doesNotMatch(text(path.join(app, 'views', id + '.mjs')), /Under construction/, id + ' is still a placeholder');
  }
});
test('the page works under a strict content security policy and loads nothing from elsewhere', () => {
  const html = text(path.join(app, 'index.html'));
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, 'inline script'); assert.doesNotMatch(html, /<style|\sstyle=|\son\w+=/i, 'inline style or handler');
  for (const p of files) assert.doesNotMatch(text(p).replaceAll('http://www.w3.org/', '').replaceAll('http://127.0.0.1', '').replaceAll('http://localhost', ''), /(?:src|href|url|from|import|fetch)\s*[=(]?\s*['"(]?\s*https?:\/\//i, rel(p) + ' loads something external');
});
test('text from a request can never become markup', () => {
  for (const p of scripts) assert.doesNotMatch(text(p), /\.innerHTML|\.outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function\(/, rel(p));
});
test('every colour variable that is used is defined, in both themes where it matters', () => {
  const base = text(path.join(app, 'styles.css')), defined = new Set([...sheets.map(text).join('\n').matchAll(/(--[\w-]+)\s*:/g)].map(m => m[1]));
  for (const p of [...sheets, ...scripts]) for (const [, name] of text(p).matchAll(/var\((--[\w-]+)\s*\)/g)) assert.ok(defined.has(name) || scripts.some(s => text(s).includes(`'${name}'`)), `${rel(p)} uses undefined ${name}`);
  assert.match(base, /\[data-theme="dark"\]/); assert.match(base, /prefers-reduced-motion/);
});
const luminance = hex => { const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4); return .2126 * r + .7152 * g + .0722 * b; };
const contrast = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + .05) / (y + .05); };
test('text colours reach WCAG AA contrast in both themes', () => {
  const css = text(path.join(app, 'styles.css')), read = block => Object.fromEntries([...block.matchAll(/(--[\w-]+):\s*(#[0-9a-f]{6})\b/gi)].map(m => [m[1], m[2]]));
  const light = read(css.slice(css.indexOf(':root {'), css.indexOf(':root[data-theme="dark"]'))), dark = {...light, ...read(css.slice(css.indexOf(':root[data-theme="dark"]'), css.indexOf('*, *::before')))};
  for (const [name, t] of [['light', light], ['dark', dark]]) for (const [fg, bg] of [['--ink', '--paper'], ['--ink-2', '--paper'], ['--ink-3', '--paper'], ['--ink-2', '--paper-2'], ['--ink-3', '--paper-2'], ['--blue', '--paper'], ['--now', '--paper'], ['--good', '--paper'], ['--board-ink', '--board'], ['--board-ink-2', '--board'], ['--board-ink-2', '--board-2'], ['--lamp', '--board'], ['--on-blue', '--blue']])
    assert.ok(contrast(t[fg], t[bg]) >= 4.5, `${name}: ${fg} on ${bg} is ${contrast(t[fg], t[bg]).toFixed(2)}`);
});
test('numbers are formatted the way a person would say them', () => {
  assert.equal(f.ms(840.4), '840 ms'); assert.equal(f.ms(2400), '2.40 s'); assert.equal(f.ms(72000), '1 min 12 s'); assert.equal(f.ms(null), '–'); assert.equal(f.ms(0), '0 ms');
  assert.equal(f.pct(.525), '53%'); assert.equal(f.tokens(1), '1 token'); assert.equal(f.tokens(9000), '9,000 tokens'); assert.equal(f.signed(-3), '−3'); assert.equal(f.signed(0), '0');
});
