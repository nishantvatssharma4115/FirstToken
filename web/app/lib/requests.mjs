// What can honestly be said about one request: its phase, its problems, where its time went. Pure functions, no page access.
import {ms, int, dec, tokens} from './format.mjs';

export const isOver = j => ['done', 'failed', 'cancelled'].includes(j?.state);
export const ordinal = n => n + (n % 100 > 10 && n % 100 < 14 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th');
export const jobName = id => { const m = /(\d+)$/.exec(id || ''); return m ? 'No. ' + Number(m[1]) : String(id); };
const plural = (n, w) => `${int(n)} ${w}${n === 1 ? '' : 's'}`;

/* ---------- problems ---------- */

const WORDS = {
  timeout: 'It took longer than the time limit, so it was stopped.', first_token_timeout: 'The model took too long to send anything back.',
  stall_timeout: 'The model stopped in the middle and sent nothing more for a long time.', upstream_unreachable: 'The model server did not answer. It may have stopped.',
  connect_timeout: 'The model server did not answer in time.', model_loading: 'The model is still being loaded. Try again in a moment.',
  context_exceeded: 'The prompt and the answer together are longer than the model can hold.', too_late: 'It could no longer be on time, so its turn went to another request.',
  truncated_stream: 'The answer broke off. The model server ended it without saying that it was finished.', upstream_read_failed: 'The connection to the model server broke while the answer was coming in.',
  worker_error: 'The worker stopped with an error.', worker_crash: 'The worker crashed.', aborted: 'The work was stopped.', no_prompt: 'It had no text, and a real model cannot answer a size.',
  model_not_found: 'The model it asked for is not loaded.', upstream_error: 'The model server reported an error while answering.', bad_upstream_json: 'The model server sent something that could not be read.',
  prompt_too_long: 'The prompt is too long for the model.', queue_full: 'The queue is full, so this request was not accepted. Wait until somebody has finished, then send it again.',
  busy: 'This can only change when the queue is empty. Wait until every request has finished, or cancel the ones that are left.', compare_running: 'An experiment is using the model right now. Try again when it has finished.',
  too_many_workers: 'The model server cannot run that many at once. The rest would wait in a second queue inside it, where no rule applies.',
  shutting_down: 'The gateway is shutting down and takes no new requests.', gone: 'The queue was emptied, so this request no longer exists.',
  interrupted_after_output: 'Its worker was lost after text had been shown. It is not started again, because a second answer could say something else.',
  attempts_exhausted: 'Every attempt was lost or failed before any text was shown, and no attempt is left.', resubmit_required: 'The coordinator was started again and had not stored the text of this request. Send it again.',
  store_unavailable: 'The coordinator could not write to its store, so it stopped rather than promise something it might forget.', unknown_model: 'No worker process offers this model.',
  not_in_fleet_mode: 'This is not available while requests run in separate worker processes, because it needs a machine that does not change.', no_launcher: 'The worker processes were started by hand, so the page cannot start or stop them.',
  unknown_worker: 'No worker process with this name can be reached. It may have ended.', no_answer: 'The launcher did not answer in time, so it is not known whether this was done.',
  coordinator_stopped: 'The coordinator was stopped. The request is kept and goes on after the next start.', tenant_queue_full: 'This team has as many requests waiting as it may have.',
  output_backlog: 'The worker could not pass on its text fast enough and gave up.',
};
export function errorText(code) {
  if (!code) return ''; if (Object.hasOwn(WORDS, code)) return WORDS[code];
  const http = /^upstream_http_(\d+)$/.exec(code); return http ? `The model server answered with error ${http[1]}.` : `It stopped with the error "${String(code).replaceAll('_', ' ')}".`;
}
// An answer of the gateway other than success. Its own message is used when there is no better wording.
export function problem(e) {
  if (e.code === 'prompt_too_long') { const m = /has (\d+) tokens.*room for (\d+)/.exec(e.message || ''); return WORDS.prompt_too_long + (m ? ` It has ${int(+m[1])} tokens, and next to this answer limit there is room for ${int(+m[2])}. Shorten it, or lower the answer limit.` : ''); }
  return Object.hasOwn(WORDS, e.code) ? WORDS[e.code] : e.message || errorText(e.code);
}
const REASONS = {model_loading: 'The model is still being loaded.', unreachable: 'The model server does not answer.', model_unavailable: 'The model server does not answer.', bad_response: 'The model server answers, but not in a way the gateway understands.',
  queue_full: 'The queue is full.', worker_stuck: 'A stopped request has not let go of the model yet.', breaker_open: 'The gateway is resting after several failures in a row and tries again by itself.', no_worker: 'No worker is free to take a request.', shutting_down: 'The gateway is shutting down.'};
export const notReady = reasons => (reasons || []).filter(r => r !== 'no_worker' || reasons.length === 1).map(r => REASONS[r] || errorText(r)).join(' ') || 'The gateway does not say why.';

/* ---------- phases: only what has been observed ---------- */

export function phaseText(j, {place = null} = {}) {
  if (!j) return 'Being sent';
  if (j.state === 'queued') return (j.attempts ? 'Waiting to be tried again' : 'Waiting') + (place === 0 ? ', goes next' : place ? `, ${ordinal(place + 1)} in line` : '');
  if (j.state === 'running') return j.phase === 'reading' && j.progress?.total ? j.progress.processed ? `Reading the prompt, ${int(j.progress.processed)} of ${int(j.progress.total)} tokens so far` : `Reading the prompt, ${int(j.progress.total)} tokens` : 'Handed to the model, nothing has come back yet';
  if (j.state === 'streaming') return 'Writing the answer';
  if (j.state === 'done') return j.firstTextMs === null ? 'Finished, but the answer is empty' : j.engine?.finishReason === 'length' ? 'Cut off at the answer limit' : 'Finished';
  if (j.state === 'cancelled') return j.dispatchedAt === null ? 'Cancelled before its turn came' : 'Cancelled while it was being answered';
  return errorText(j.error) || 'Failed';
}
export const sizeText = j => tokens(j.inputTokens) + ({tokenizer: ', counted by the model\'s own tokenizer', declared: ', as declared by the sender'}[j.sizeSource] || ', estimated from the length of the text');

/* ---------- where the time went ---------- */

// Tokens per second after the first one: the first belongs to reading the prompt.
export const answerSpeed = e => e?.evalMs > 0 && e.outputTokens > 1 ? 1000 * (e.outputTokens - 1) / e.evalMs : null;

// -> {total, parts: [{id, ms}]}. The parts add up to the total. `now` is the server's clock and is used while the request is open.
export function timeParts(j, now = null) {
  const t = j.timing || {}, total = j.totalMs ?? Math.max(0, (now ?? j.arrivedAt) - j.arrivedAt), upto = v => Math.max(0, Math.min(total, v ?? total));
  const out = upto(t.dispatched ?? j.waitMs), first = out < total || j.dispatchedAt != null ? upto(j.firstTextMs) : total, last = j.firstTextMs == null ? first : upto(t.generated), parts = [{id: 'wait', ms: out}];
  if (j.dispatchedAt != null) { parts.push({id: 'read', ms: Math.max(0, first - out)}); if (j.firstTextMs != null) parts.push({id: 'write', ms: Math.max(0, last - first)}); if (total - last >= 1) parts.push({id: 'close', ms: total - last}); }
  return {total, parts};
}
const DOING = {wait: 'waiting for a turn', read: 'reading the prompt', write: 'writing the answer', close: 'closing the connection'};
const NAME = {wait: 'Waiting for a turn', read: 'Reading the prompt', write: 'Writing the answer', close: 'Closing the connection'};

// The whole explanation. Every number says who measured it.
export function explainTime(j, now = null) {
  const {total, parts} = timeParts(j, now), e = j.engine || {}, big = parts.reduce((a, b) => b.ms > a.ms ? b : a), server = j.mock === false ? 'model server' : 'synthetic worker', speed = answerSpeed(e), noWord = j.firstTextMs == null;
  const note = {
    wait: 'Gateway clock, from joining the queue until it was handed to the model.' + (j.bypassed ? ` ${plural(j.bypassed, 'later request')} went first.` : ' No later request went first.') + (j.attempts > 1 ? ` This includes ${j.attempts === 2 ? 'one earlier try' : int(j.attempts - 1) + ' earlier tries'} that failed.` : ''),
    read: (noWord ? 'Gateway clock, from being handed over until it ended. No word came back.' : 'Gateway clock, from being handed over until the first word came back.')
      + (e.promptEvalMs != null ? ` The ${server} counted ${ms(e.promptEvalMs)} of this for reading ${tokens(e.promptTokens)}${e.cachedTokens ? `, ${int(e.cachedTokens)} of them remembered from an earlier prompt` : ''}.` : ''),
    write: 'Gateway clock, from the first word to the end of the answer.' + (e.evalMs != null && e.outputTokens != null ? ` The ${server} counted ${tokens(e.outputTokens)} in ${ms(e.evalMs)}${speed ? `, or ${dec(speed)} per second after the first` : ''}.` : ''),
    close: 'Gateway clock, after the last word until the connection was closed.',
  };
  const share = total ? big.ms / total : 0, done = isOver(j);
  return {total, title: done ? `Why did this take ${ms(total)}?` : `Where the first ${ms(total)} went`,
    lead: !total ? '' : `${share > .995 ? 'All of it' : share > .5 ? 'Most of it' : 'The largest part'} was ${DOING[big.id]}: ${ms(big.ms)} of ${ms(total)}.`,
    parts: parts.map(p => ({...p, name: p.id === 'read' && noWord && done ? 'At the model, without an answer' : NAME[p.id], share: total ? p.ms / total : 0, note: note[p.id]})),
    end: e.finishReason === 'length' ? `The answer was cut off at the limit of ${tokens(j.maxTokens ?? e.outputTokens)}.` : e.finishReason === 'stop' ? 'The model ended the answer by itself.' : ''};
}

/* ---------- the same requests under two rules ---------- */

// a, b: jobs of the same requests in the same order. `near`: closer than this counts as the same.
export function compareTries(a, b, near = 50) {
  const rows = a.map((x, i) => { const y = b[i], f = x?.firstTextMs ?? null, g = y?.firstTextMs ?? null, delta = f === null || g === null ? null : g - f; return {a: f, b: g, delta, verdict: delta === null ? 'none' : Math.abs(delta) < near ? 'same' : delta < 0 ? 'sooner' : 'later'}; });
  const both = rows.filter(r => r.delta !== null), n = v => rows.filter(r => r.verdict === v).length, avg = k => both.length ? both.reduce((s, r) => s + r[k], 0) / both.length : null;
  return {rows, sooner: n('sooner'), later: n('later'), same: n('same'), none: n('none'), meanA: avg('a'), meanB: avg('b')};
}
export const deltaText = d => d === null || d === undefined ? 'no comparison' : Math.abs(d) < 50 ? 'about the same' : `${ms(Math.abs(d))} ${d < 0 ? 'sooner' : 'later'}`;
export function compareTitle(c, name) {
  const part = [c.sooner && `${int(c.sooner)} sooner`, c.later && `${int(c.later)} later`, c.same && `${int(c.same)} at about the same time`].filter(Boolean);
  return part.length ? `With ${name}, first words came ${part.length > 1 ? part.slice(0, -1).join(', ') + ' and ' + part.at(-1) : part[0]}` : 'There is nothing to compare yet';
}

/* ---------- names ---------- */

// "qwen2.5-1.5b-instruct-q4_k_m" is too long for the top bar. The full name stays in the tooltip and on the page.
export const shortModel = id => String(id || 'local model').replace(/\.gguf$/i, '').replace(/[-_.](?:i?q\d\w*|f16|f32|bf16)$/i, '').replace(/[-_](?:instruct|chat|it)$/i, '');
export const ruleName = (label, params, defs) => label + Object.entries(params || {}).filter(([k]) => k === 'cap' || defs?.[k] && params[k] !== defs[k].default).map(([k, v]) => k === 'cap' ? `, limit ${v}` : `, ${k} ${v}`).join('');
export const aboutTokens = text => Math.max(1, Math.ceil(text.length / 4));
