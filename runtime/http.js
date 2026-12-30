'use strict';
// Small HTTP helpers shared by the unversioned routes and the v1 API.
const net = require('node:net');
const {randomUUID} = require('node:crypto');
const {HttpError} = require('./errors');
const MAX_BODY = 256 * 1024, MAX_PROMPT_CHARS = 200000, SSE_BUFFER = 256 * 1024;

const common = res => ({'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...(res.requestId ? {'x-request-id': res.requestId} : {})});
function send(res, status, body, headers = {}) {
  const s = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, {...common(res), 'content-type': 'application/json; charset=utf-8', ...headers, 'content-length': Buffer.byteLength(s)});
  res.end(res.headOnly ? undefined : s);
}
const requestId = req => /^[\w.-]{1,64}$/.test(req.headers['x-request-id'] || '') ? req.headers['x-request-id'] : randomUUID();

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0, over = false; const parts = [];
    req.on('data', c => {
      size += c.length;
      if (over) return; // discard the rest so the 413 can be delivered
      if (size > MAX_BODY) { over = true; parts.length = 0; reject(new HttpError(413, 'too_large', 'body too large')); return; }
      parts.push(c);
    });
    req.on('error', reject);
    req.on('end', () => {
      if (!size) return resolve({});
      try {
        const v = JSON.parse(Buffer.concat(parts).toString('utf8'));
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw 0;
        resolve(v);
      } catch { reject(new HttpError(400, 'bad_json', 'body must be a JSON object')); }
    });
  });
}

function sizeFrom(body) {
  const has = k => body[k] !== undefined;
  if (has('prompt') === has('inputTokens')) throw new HttpError(400, 'invalid_size', 'send exactly one of prompt or inputTokens');
  if (has('inputTokens')) return {inputTokens: body.inputTokens, sizeSource: 'declared'};
  if (typeof body.prompt !== 'string' || !body.prompt.length || body.prompt.length > MAX_PROMPT_CHARS)
    throw new HttpError(400, 'invalid_prompt', `prompt must be 1..${MAX_PROMPT_CHARS} characters`);
  // Explicit estimate, not a tokenizer: ceil(characters / 4).
  return {inputTokens: Math.max(1, Math.ceil(body.prompt.length / 4)), sizeSource: 'estimate_chars_div_4'};
}

function openSse(res) {
  res.writeHead(200, {...common(res), 'content-type': 'text/event-stream; charset=utf-8', connection: 'keep-alive', 'x-accel-buffering': 'no'});
  if (res.req?.method === 'HEAD') { res.end(); return {write() {}, onClose(fn) { fn(); }, end() {}}; } // headers only, and nothing to keep open
  // What is sent at once on connecting (a snapshot, or the text so far) can be larger than the limit. It is not a sign of a slow
  // reader, so it is allowed on top of the limit until it has been delivered.
  const cleanups = []; let open = true, opening = true, allowed = SSE_BUFFER;
  setImmediate(() => { opening = false; });
  res.on('drain', () => { allowed = SSE_BUFFER; });
  const beat = setInterval(() => res.write(': keep-alive\n\n'), 15000); beat.unref?.();
  const stop = () => { if (!open) return; open = false; clearInterval(beat); for (const f of cleanups) f(); };
  res.on('close', stop); res.on('error', stop);
  return {
    write(type, data, id) {
      if (!open) return;
      const text = `${id !== undefined ? 'id: ' + id + '\n' : ''}event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
      if (opening) allowed += Buffer.byteLength(text) + 16; // 16: chunk framing
      else if (res.writableLength > allowed) { stop(); res.destroy(); return; } // slow listener: drop it
      res.write(text);
    },
    onClose(fn) { cleanups.push(fn); }, end() { stop(); res.end(); },
  };
}

// Which addresses to listen on and which Host names to answer to. Checking Host is what stops a web page from reaching
// this server through DNS rebinding, so a wildcard is refused rather than quietly switching the protection off.
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
const isLoopback = bind => LOOPBACK.has(bind) || /^127\./.test(bind);
function checkBind(bind) {
  if (bind !== 'localhost' && !net.isIP(bind)) throw new Error('FIRSTTOKEN_BIND must be an IP address such as 127.0.0.1 or 0.0.0.0');
  return bind;
}
function parseHosts(list) {
  const names = (list || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  for (const n of names) if (!/^([a-z0-9_-]+(\.[a-z0-9_-]+)*|\[[0-9a-f:.]+\])$/.test(n)) throw new Error('FIRSTTOKEN_ALLOWED_HOSTS must list plain host names without port or wildcard');
  return names;
}
function hostGuard({bind = '127.0.0.1', allowedHosts = []} = {}) {
  const ok = new Set(['127.0.0.1', 'localhost', ...allowedHosts]);
  if (net.isIP(bind) && !['0.0.0.0', '::'].includes(bind)) ok.add(net.isIPv6(bind) ? `[${bind}]` : bind);
  return req => {
    const host = (req.headers.host || '').toLowerCase(), name = /^(\[[0-9a-f:.]+\]|[^:]+)(:\d+)?$/.exec(host)?.[1];
    if (!name || !ok.has(name)) throw new HttpError(403, 'bad_host', 'forbidden host');
    const origin = req.headers.origin;
    if (origin && !['GET', 'HEAD'].includes(req.method) && origin !== 'http://' + host && origin !== 'https://' + host)
      throw new HttpError(403, 'bad_origin', 'cross-origin write refused');
  };
}
module.exports = {send, readJson, sizeFrom, openSse, requestId, hostGuard, parseHosts, checkBind, isLoopback, common};
