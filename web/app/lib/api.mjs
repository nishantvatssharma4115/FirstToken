// All network access. Errors become ApiError with a message that can be shown as it is.
export class ApiError extends Error { constructor(status, code, message, requestId, data = null) { super(message); this.status = status; this.code = code; this.requestId = requestId; this.data = data; } }
async function call(method, path, body, headers = {}) {
  let res;
  try { res = await fetch(path, {method, headers: {...(body ? {'content-type': 'application/json'} : {}), ...headers}, body: body ? JSON.stringify(body) : undefined}); }
  catch { throw new ApiError(0, 'offline', 'The gateway is not answering. Check that node serve.js is still running.'); }
  const type = res.headers.get('content-type') || '', data = type.includes('json') ? await res.json().catch(() => ({})) : await res.text();
  if (!res.ok) throw new ApiError(res.status, data.error || 'http_' + res.status, data.message || 'The gateway answered with status ' + res.status + '.', data.requestId, data);
  return data;
}
export const api = {get: p => call('GET', p), post: (p, b = {}, h) => call('POST', p, b, h), del: p => call('DELETE', p)};
export function download(name, text, type = 'application/json') {
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], {type})); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
