'use strict';
// One error type for everything a caller can get wrong or has to wait for. `status` is the HTTP status,
// `code` is stable and machine readable, `message` is for people and never contains request text.
class HttpError extends Error {
  constructor(status, code, message, headers) { super(message || code); this.status = status; this.code = code; if (headers) this.headers = headers; }
}
function int(v, name, lo, hi) {
  if (!Number.isInteger(v) || v < lo || v > hi) throw new HttpError(400, 'invalid_' + name, `${name} must be an integer ${lo}..${hi}`);
  return v;
}
module.exports = {HttpError, int};
