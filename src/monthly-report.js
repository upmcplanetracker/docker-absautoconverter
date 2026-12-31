'use strict';

const fs = require('fs');
const media = require('./media');
const { describeError } = require('./log');

/** Conversion log entry that says a month's report has been sent */
const REPORT_TYPE = 'monthly-report';

/**
 * Once a month: what was converted the month before and how much space that
 * saved, from the conversion log, to the container log and Apprise.
 *
 * The conversion log also remembers which months were reported (an entry of
 * its own), so a restart doesn't repeat one and no other state is needed.
 * A month without work, or whose entries were deleted, gets no report.
 */
class MonthlyReport {
  /**
   * @param {{ path: string | null, append: (entry: object) => void, log: (msg: string) => void, notify: (body: string, type?: string) => void, now?: () => Date }} deps
   *   `append` adds an entry to the conversion log
   */
  constructor({ path, append, log, notify, now }) {
    this.path = path;
    this.append = append;
    this.log = log;
    this.notify = notify;
    this.now = now || (() => new Date());
    /** Month looked at last, so the file is read once a month and once per start */
    this.checked = null;
  }

  /** Report the previous month if that is still to do. Cheap to call often; never throws. */
  run() {
    const now = this.now();
    const month = monthKey(new Date(now.getFullYear(), now.getMonth() - 1, 1));
    if (!this.path || this.checked === month) return;
    let entries;
    try {
      entries = readEntries(this.path);
    } catch (error) {
      this.log(`Warning: could not read ${this.path} for the monthly report: ${describeError(error)}`);
      return;
    }
    this.checked = month;
    if (entries.some((e) => e.type === REPORT_TYPE && e.month === month)) return;
    const finished = entries.filter((e) => e.type === 'encode' || e.type === 'embed-metadata');
    const inMonth = finished.filter((e) => monthKey(new Date(e.finishedAt)) === month);
    if (inMonth.length === 0) return;
    const text = describeMonth(month, inMonth, finished);
    this.log(text);
    this.notify(text, 'success');
    this.append({ type: REPORT_TYPE, month, sentAt: now.toISOString() });
  }
}

/** @param {Date} date @returns {string} local month, e.g. "2026-12"; "NaN-NaN" for an invalid date */
const monthKey = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;

/** @param {object[]} entries @returns {{ converted: number, embedded: number, wrongLength: number, before: number, after: number }} */
function totals(entries) {
  const sum = { converted: 0, embedded: 0, wrongLength: 0, before: 0, after: 0 };
  for (const entry of entries) {
    if (entry.lengthMatched === false) sum.wrongLength++;
    else if (entry.type === 'embed-metadata') sum.embedded++;
    else {
      sum.converted++;
      const before = entry.before && entry.before.sizeBytes;
      const after = entry.after && entry.after.sizeBytes;
      // Both or neither: one without the other would look like a gain or a loss
      if (before > 0 && after > 0) {
        sum.before += before;
        sum.after += after;
      }
    }
  }
  return sum;
}

/**
 * @param {string} month e.g. "2026-12"
 * @param {object[]} inMonth its entries
 * @param {object[]} all every entry in the log
 */
function describeMonth(month, inMonth, all) {
  const [year, number] = month.split('-').map(Number);
  const name = new Date(year, number - 1, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  const m = totals(inMonth);
  const size = media.describeSizeChange(m.before, m.after);
  const parts = [`${m.converted} converted${size ? ` (${size})` : ''}`];
  if (m.embedded > 0) parts.push(`${m.embedded} metadata embed(s)`);
  if (m.wrongLength > 0) parts.push(`${m.wrongLength} with the wrong length`);
  let text = `${name}: ${parts.join(', ')}`;

  const t = totals(all);
  if (t.converted > m.converted) {
    const saved = t.before - t.after;
    const first = all.map((e) => String(e.finishedAt)).sort()[0].slice(0, 10);
    text += `. Since ${first}: ${t.converted} converted`;
    if (saved !== 0) text += `, ${media.formatBytes(Math.abs(saved))} ${saved > 0 ? 'saved' : 'more'}`;
  }
  return text;
}

/**
 * The conversion log's entries. Lines that aren't JSON objects (cut off by a
 * kill, edited by hand) are left out; a missing file has none.
 * @param {string} path
 */
function readEntries(path) {
  let text;
  try {
    text = fs.readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const entries = [];
  for (const line of text.split('\n')) {
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry === 'object') entries.push(entry);
    } catch { /* not an entry */ }
  }
  return entries;
}

module.exports = { MonthlyReport, REPORT_TYPE };
