'use strict';

const pad = (n) => String(n).padStart(2, '0');

/**
 * Local-time timestamp `YYYY-MM-DD HH:MM:SS`, honouring the container's TZ.
 * @param {Date} date
 * @returns {string}
 */
function formatTimestamp(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * Local time of day `HH:MM`, with the date in front when `date` falls on a
 * different day than `reference` (e.g. an ETA past midnight).
 * @param {Date} date
 * @param {Date} reference
 * @returns {string}
 */
function formatClock(date, reference) {
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const sameDay = date.getFullYear() === reference.getFullYear()
    && date.getMonth() === reference.getMonth()
    && date.getDate() === reference.getDate();
  return sameDay ? time : `${formatTimestamp(date).slice(0, 10)} ${time}`;
}

/**
 * Short duration: `45s`, `4m 29s`, `1h 20m`.
 * @param {number} ms
 * @returns {string}
 */
function formatDuration(ms) {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m ${totalSeconds % 60}s`;
  return `${Math.floor(totalMinutes / 60)}h ${totalMinutes % 60}m`;
}

/** Control characters, line and paragraph separators, halves of a character */
const UNPRINTABLE = /[\p{Cc}\p{Zl}\p{Zp}\p{Cs}]+/gu;
/** Invisible formatting such as direction marks, but not the joiners some scripts and emoji need */
const INVISIBLE = /(?![\u200c\u200d])\p{Cf}/gu;

/**
 * Text as one harmless line. Titles come from file tags and metadata
 * providers: a line break in one could fake a log line, and a terminal escape
 * clear or rewrite the screen of whoever reads the log.
 * @param {unknown} text
 * @returns {string}
 */
function oneLine(text) {
  return String(text).replace(UNPRINTABLE, ' ').replace(INVISIBLE, '');
}

/** performance.now() of the last line written; monotonic, so clock steps don't count */
let lastLogAt = performance.now();

/**
 * Write one line to stdout prefixed with a local-time timestamp.
 * @param {string} message
 */
function log(message) {
  lastLogAt = performance.now();
  console.log(`[${formatTimestamp(new Date())}] ${oneLine(message)}`);
}

/** Milliseconds since log() last wrote a line (or since startup). */
function msSinceLastLog() {
  return performance.now() - lastLogAt;
}

/**
 * Line logged when the log has been quiet for a while. log() adds the date/time.
 * @param {{ now: Date, next: Date | null, runningMs: number | null }} state
 *   `next` is the next scheduled check; `runningMs` is how long the current
 *   cycle has been running, or null when idle
 * @returns {string}
 */
function heartbeatMessage({ now, next, runningMs }) {
  const activity = runningMs === null ? 'idle' : `cycle running for ${formatDuration(runningMs)}`;
  const upcoming = next ? ` Next check: ${formatTimestamp(next)} (in ${formatDuration(next - now)})` : '';
  return `Heartbeat: ${activity}.${upcoming}`;
}

const MAX_BODY_CHARS = 200;

/**
 * Turn an axios (or any) error into a one-line description that includes the
 * HTTP status and a trimmed response body when available. Never includes the
 * request URL or headers, so credentials can't leak into the log.
 * @param {unknown} error
 * @returns {string}
 */
function describeError(error) {
  if (!error || typeof error !== 'object') return String(error);
  const response = error.response;
  if (response) {
    let body = '';
    if (response.data != null && response.data !== '') {
      body = typeof response.data === 'string' ? response.data : JSON.stringify(response.data);
      body = body.replace(/\s+/g, ' ').trim();
      if (body.length > MAX_BODY_CHARS) body = body.slice(0, MAX_BODY_CHARS) + '…';
    }
    const status = `HTTP ${response.status}${response.statusText ? ' ' + response.statusText : ''}`;
    return body ? `${status}: ${body}` : status;
  }
  if (error.code) return `${error.code}: ${error.message}`;
  return error.message || String(error);
}

/**
 * Statuses about the caller, not the book: bad, revoked or non-admin API key
 * (ABS hides encode tasks from non-admins and answers their starts with 403),
 * proxy login, request timeout, rate limit.
 */
const ACCESS_STATUSES = new Set([401, 403, 407, 408, 429]);

/**
 * True when ABS (or a proxy) turned the caller away, so every other request
 * of this cycle would fare the same.
 * @param {unknown} error
 * @returns {boolean}
 */
function isAccessError(error) {
  return ACCESS_STATUSES.has(statusOf(error));
}

/**
 * True when it is the API token that was turned away, not one request too
 * many (429) or too slow (408).
 * @param {unknown} error
 * @returns {boolean}
 */
function isTokenRefused(error) {
  return [401, 403, 407].includes(statusOf(error));
}

/**
 * True when ABS rejected this particular book: a 4xx that is neither an
 * access problem nor a 404, which ABS also answers for a book whose files
 * are missing at the moment (an unmounted share).
 * @param {unknown} error
 * @returns {boolean}
 */
function isBookRejection(error) {
  const status = statusOf(error);
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 404 && !isAccessError(error);
}

/** HTTP status of an axios error, or undefined when there was no response. */
function statusOf(error) {
  return error && error.response ? error.response.status : undefined;
}

/**
 * True for a status a reverse proxy answers with when it got no answer from
 * ABS: 502-504, and Cloudflare's 520-530. ABS itself sends no 5xx but 500.
 * The request may still have reached ABS, so it means "unknown", not "refused".
 * @param {number} status
 */
const isGatewayStatus = (status) => status >= 502;

/** Network errors raised before the request was sent: ABS never saw it. */
const NOT_SENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ERR_INVALID_URL']);

/**
 * True when a start request (encode, embed) certainly did not start a job:
 * ABS itself answered with an error (3xx with redirects off, 4xx, or 500,
 * which ABS returns from its own checks), or the connection never opened.
 * Anything else (timeout, reset, gateway status) may have started it.
 * @param {unknown} error
 * @returns {boolean}
 */
function wasRefused(error) {
  const status = statusOf(error);
  if (typeof status === 'number') return !isGatewayStatus(status);
  return !!error && NOT_SENT_CODES.has(error.code);
}

/**
 * True when ABS refused a start because the item already has an encode or
 * embed running or queued (`400 "Audiobook is already processing"`,
 * `400 "... already in queue or processing"`). Not a failure of the book.
 * @param {unknown} error
 * @returns {boolean}
 */
function isAlreadyRunning(error) {
  if (statusOf(error) !== 400) return false;
  const data = error.response.data;
  const body = typeof data === 'string' ? data : JSON.stringify(data || '');
  return /already (?:processing|in queue)/i.test(body);
}

/**
 * True when a request certainly wasn't handled and sending it again can't
 * duplicate it: the connection never opened, or a gateway or rate limit
 * answered. A timeout or reset may have been delivered, so it doesn't count.
 * @param {unknown} error
 * @returns {boolean}
 */
function isSafeToResend(error) {
  const status = statusOf(error);
  if (status !== undefined) return status === 429 || status === 502 || status === 503;
  return !!error && NOT_SENT_CODES.has(error.code);
}

/** True for HTTP 404: the item no longer exists in ABS. */
function isNotFound(error) {
  return statusOf(error) === 404;
}

/**
 * True when a read got no usable answer and should simply be retried later:
 * a network error with no response (timeout, refused, reset), a gateway
 * status, an access problem (isAccessError), or a body of the wrong shape
 * (`EBADRESPONSE` from AbsClient).
 * These must not count as a failed check: an ABS outage says nothing about
 * the book. A plain Error without a code (a bug, not the network) is not
 * transient, so it still ends in "giving up" instead of retrying forever.
 * @param {unknown} error
 * @returns {boolean}
 */
function isTransient(error) {
  if (!error || typeof error !== 'object') return false;
  if (error.code === 'EBADRESPONSE') return true;
  const status = statusOf(error);
  if (status !== undefined) return isGatewayStatus(status) || isAccessError(error);
  return error.isAxiosError === true || typeof error.code === 'string';
}

module.exports = {
  log, oneLine, msSinceLastLog, heartbeatMessage, formatTimestamp, formatClock, formatDuration, describeError,
  isAccessError, isTokenRefused, isBookRejection, isSafeToResend, wasRefused, isAlreadyRunning, isNotFound, isTransient,
};
