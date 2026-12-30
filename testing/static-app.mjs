// Serves only the browser application, without a gateway: node testing/static-app.mjs [port]
// The policy lab and overview run the real scheduler and simulator in the page, so they work here. Live pages show "not answering".
import http from 'node:http';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOUNTS = [['/app/', 'web/app'], ['/lib/scheduler/', 'scheduler'], ['/lib/sim/', 'sim'], ['/lib/advisor/', 'advisor'], ['/lib/ml/', 'ml'], ['/research/', 'research/results']];
const TYPES = {'.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json'};
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'); let p = decodeURIComponent(url.pathname);
  if (p === '/' || p === '/app') { res.writeHead(302, {location: '/app/'}); return res.end(); }
  if (p.endsWith('/')) p += 'index.html';
  const m = MOUNTS.find(([prefix]) => p.startsWith(prefix)), base = m && path.join(root, m[1]), file = m && path.normalize(path.join(base, p.slice(m[0].length)));
  if (!m || !file.startsWith(base + path.sep) || !TYPES[path.extname(file)]) { res.writeHead(404, {'content-type': 'application/json'}); return res.end('{"error":"not_found","message":"The gateway is not running here."}'); }
  try {
    const body = await readFile(file);
    res.writeHead(200, {'content-type': TYPES[path.extname(file)], 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'none'"}); res.end(body);
  } catch { res.writeHead(404).end(); }
}).listen(Number(process.argv[2] || 8790), '127.0.0.1', function () { console.log('App (no gateway) on http://127.0.0.1:' + this.address().port + '/app/'); });
