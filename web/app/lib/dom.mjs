// Tiny DOM helpers. No framework: the page has to run from a bare checkout under a strict content security policy.
const SVG = 'http://www.w3.org/2000/svg';
const SVG_TAGS = new Set(['svg', 'g', 'path', 'rect', 'line', 'circle', 'text', 'tspan', 'polyline', 'polygon', 'defs', 'pattern', 'clipPath', 'title', 'desc']);

// h('button', {class: 'btn', onclick: fn, style: {width: '4px'}}, 'Run'). Text is always set as text, never as HTML.
export function h(tag, props = {}, ...children) {
  const svg = SVG_TAGS.has(tag) && tag !== 'title' || props?.svg;
  const el = svg ? document.createElementNS(SVG, tag) : document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false || k === 'svg') continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'style') for (const [p, x] of Object.entries(v)) el.style.setProperty(p, x); // CSSOM: allowed by the policy
    else if (k === 'class') el.setAttribute('class', v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (!svg && k in el && typeof v !== 'string' && k !== 'list') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  append(el, children);
  return el;
}
export function append(el, children) {
  for (const c of children.flat(Infinity)) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}
export const clear = el => { el.replaceChildren(); return el; };
export const $ = (sel, root = document) => root.querySelector(sel);
export function setText(el, s) { const v = String(s); if (el.textContent !== v) el.textContent = v; }

// Keyed list update. Existing rows are kept and moved, never rebuilt, so focus, hover and a half-finished tap survive.
// With `move`, rows glide to their new place, which is how an overtake becomes visible.
export function reconcile(parent, items, key, create, update, {move = false} = {}) {
  const old = new Map([...parent.children].filter(n => n.dataset.key !== undefined).map(n => [n.dataset.key, n]));
  const before = move && !reducedMotion() ? new Map([...old].map(([k, n]) => [k, n.getBoundingClientRect().top])) : null;
  let cursor = null; const kept = new Set(), focused = parent.contains(document.activeElement) ? document.activeElement : null;
  items.forEach((item, i) => {
    const k = String(key(item, i)); let node = old.get(k);
    if (!node) { node = create(item, i); node.dataset.key = k; }
    update?.(node, item, i); kept.add(k);
    const want = cursor ? cursor.nextSibling : parent.firstChild;
    if (want !== node) node.parentNode === parent && parent.moveBefore ? parent.moveBefore(node, want) : parent.insertBefore(node, want);
    cursor = node;
  });
  for (const [k, n] of old) if (!kept.has(k)) n.remove();
  if (focused && document.activeElement !== focused && parent.contains(focused)) focused.focus({preventScroll: true}); // moving a node drops focus in some browsers
  if (before) for (const n of parent.children) {
    const was = before.get(n.dataset.key); if (was === undefined) continue;
    const dy = was - n.getBoundingClientRect().top;
    if (Math.abs(dy) > 1) n.animate([{transform: `translateY(${dy}px)`}, {transform: 'none'}], {duration: 380, easing: 'cubic-bezier(.2,.7,.2,1)'});
  }
}
export const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
let sayTimer; export function announce(msg) { const el = document.getElementById('announce'); clearTimeout(sayTimer); el.textContent = ''; sayTimer = setTimeout(() => { el.textContent = msg; }, 60); }

// Left/right arrow navigation inside a segmented control.
export function segmented(options, value, onChange, label) {
  const box = h('div', {class: 'seg', role: 'radiogroup', 'aria-label': label});
  const set = v => { for (const b of box.children) { const on = b.dataset.v === String(v); b.setAttribute('aria-checked', String(on)); b.tabIndex = on ? 0 : -1; } };
  for (const o of options) box.append(h('button', {type: 'button', role: 'radio', dataset: {v: o.value}, title: o.hint, onclick: () => { set(o.value); onChange(o.value); }}, o.label));
  box.addEventListener('keydown', e => {
    const d = {ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1}[e.key]; if (!d) return;
    e.preventDefault(); const all = [...box.children], i = all.indexOf(document.activeElement); const n = all[(i + d + all.length) % all.length]; n.focus(); n.click();
  });
  set(value); box.setValue = set; return box;
}
// Where a number came from: 'simulated' (calculated), 'synthetic' (measured, but the worker is a stand-in) or 'real' (measured on a real model).
const SRC = {simulated: ['Simulated', 'Calculated by the simulator from assumed speeds.'], synthetic: ['Synthetic worker', 'Really measured on this machine, but a stand-in produced the output instead of a model.'], real: ['Real model', 'Measured while a local model generated the text.']};
export const source = kind => h('span', {class: 'src', dataset: {src: kind}, title: SRC[kind][1]}, SRC[kind][0]);
