import {h, clear, $, announce} from './lib/dom.mjs';
import {connect, onConn, onState, live} from './lib/live.mjs';
import {shortModel} from './lib/requests.mjs';
import './lib/fleet-live.mjs'; // begins to listen at once, so that the page Worker fleet knows what happened before it was opened

const ROUTES = [['overview', 'Overview'], ['live', 'Live queue'], ['fleet', 'Worker fleet'], ['real', 'Real model'], ['lab', 'Policy lab'], ['experiments', 'Experiments'], ['measured', 'Measured'], ['models', 'Models'], ['failures', 'Failure lab']];
const view = $('#view'), nav = $('#nav');
let unmount = null, token = 0;
for (const [id, label] of ROUTES) nav.append(h('a', {href: '#/' + id, dataset: {id}}, label));

async function show() {
  const [id, arg] = (location.hash.replace(/^#\/?/, '') || 'overview').split('/');
  if (id === 'view') { view.focus(); return; } // the skip link
  const route = ROUTES.find(r => r[0] === id) || ROUTES[0], mine = ++token;
  for (const a of nav.children) a.dataset.id === route[0] ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current');
  const here = nav.querySelector('[aria-current]'); if (here && nav.scrollWidth > nav.clientWidth) nav.scrollLeft = here.offsetLeft - nav.offsetLeft - (nav.clientWidth - here.offsetWidth) / 2; // on a phone the row scrolls
  try { unmount?.(); } catch (e) { console.error(e); }
  unmount = null;
  let mod;
  try { mod = await import(`./views/${route[0]}.mjs`); } catch (e) { console.error(e); }
  if (mine !== token) return;
  clear(view); document.title = route[1] + ' · FirstToken';
  if (!mod) return void view.append(h('div', {class: 'wrap section'}, h('h2', {}, 'This page could not load'), h('p', {}, 'Reload to try again. If it keeps happening, check the terminal running node serve.js.')));
  try { unmount = mod.default.mount(view, {arg, navigate: p => { location.hash = '#/' + p; }}) || null; }
  catch (e) { console.error(e); clear(view).append(h('div', {class: 'wrap section'}, h('h2', {}, 'This page stopped working'), h('p', {}, String(e.message)))); }
  scrollTo(0, 0); announce(route[1]);
}
addEventListener('hashchange', show);

const mode = $('#mode');
const paintMode = () => { mode.dataset.conn = live.conn; const s = live.state, real = s && !s.mock; mode.textContent = live.conn === 'lost' ? 'Gateway not answering' : !s ? 'Connecting' : real ? shortModel(s.modelId) : 'Synthetic worker'; mode.title = live.conn === 'lost' || !s ? '' : real ? `A real model answers: ${s.modelId || 'name not known'}` : 'No model is running. A stand-in writes filler text.'; };
onConn(paintMode); onState(paintMode);

const root = document.documentElement, saved = localStorage.getItem('theme');
root.dataset.theme = saved || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
$('#theme').addEventListener('click', () => { root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark'; localStorage.setItem('theme', root.dataset.theme); });

connect(); show();
