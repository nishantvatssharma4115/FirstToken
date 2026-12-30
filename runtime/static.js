'use strict';
// Serves the web application under /app/ and the shared browser modules under /lib/. Read only, known file types only.
const fs = require('node:fs');
const path = require('node:path');
const {HttpError} = require('./errors');
const {send} = require('./http');
const TYPES = {'.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.webp': 'image/webp', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json'};
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; " +
  "worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function createStatic(root) {
  const mounts = [['/app/', path.join(root, 'web', 'app')], ['/lib/scheduler/', path.join(root, 'scheduler')], ['/lib/sim/', path.join(root, 'sim')],
    ['/lib/advisor/', path.join(root, 'advisor')]];
  const files = {'/lib/ml/runtime.mjs': path.join(root, 'ml', 'runtime.mjs')};
  function locate(urlPath) {
    let p;
    try { p = decodeURIComponent(urlPath); } catch { return null; }
    if (/[\0\\]/.test(p)) return null;
    if (Object.hasOwn(files, p)) return files[p];
    const mount = mounts.find(([prefix]) => p.startsWith(prefix));
    if (!mount) return null;
    const rest = p.slice(mount[0].length) || 'index.html';
    if (rest.split('/').some(s => s === '' || s.startsWith('.'))) return null; // no '..', no hidden files
    try { // a symbolic link must not lead outside either
      const dir = fs.realpathSync(mount[1]), file = fs.realpathSync(path.join(dir, rest));
      return file.startsWith(dir + path.sep) ? file : null;
    } catch { return null; }
  }
  return {
    owns: p => p === '/app' || p.startsWith('/app/') || p.startsWith('/lib/'),
    serve(req, res, urlPath) {
      if (!['GET', 'HEAD'].includes(req.method)) throw new HttpError(405, 'method_not_allowed', 'static files are read only', {allow: 'GET, HEAD'});
      if (urlPath === '/app') return send(res, 308, '', {location: '/app/'});
      const file = locate(urlPath), type = file && TYPES[path.extname(file).toLowerCase()];
      let body = null;
      if (type) try { body = fs.readFileSync(file); } catch { /* a directory, or gone */ }
      if (!body) throw new HttpError(404, 'not_found', 'no such file');
      send(res, 200, body, {'content-type': type, 'content-security-policy': CSP, 'referrer-policy': 'no-referrer', 'cross-origin-resource-policy': 'same-origin'});
    },
  };
}
module.exports = {createStatic, CSP};
