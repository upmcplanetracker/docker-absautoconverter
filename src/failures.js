'use strict';

const { loadJson, saveJsonAtomic } = require('./persist');

/**
 * Attempts per book that may be cut off by a restart without counting as a
 * failure. Limited, because the book itself may be what brings ABS down.
 */
const MAX_INTERRUPTIONS = 3;

/**
 * Tracks failed conversion/embed attempts per item.
 *
 * Each entry is `{ title, count, metadataKey }`. When the item's metadata in
 * Audiobookshelf changes (different metadataKey), the entry is reset so a
 * fixed book is retried automatically. Successful attempts clear the entry.
 *
 * A damaged book's entry also has `expectedSec`, the length it had before.
 * It ignores metadata changes (ABS's own rescan rewrites metadata from tags)
 * and goes only when the caller finds the book restored and clears it.
 *
 * `interrupted` counts attempts cut off by a restart; see interrupt().
 *
 * With a persist path, state is loaded at startup and saved atomically
 * (temp file + rename) after every change.
 */
class FailureTracker {
  /**
   * @param {{ path: string | null, maxFailures: number, log: (msg: string) => void, readOnly?: boolean, onBlocked?: (msg: string) => void }} options
   *   `onBlocked` is told when a book reaches the failure limit
   *   `readOnly`: load the file but never write it (DRY_RUN)
   */
  constructor({ path, maxFailures, log, readOnly = false, onBlocked = () => {} }) {
    this.onBlocked = onBlocked;
    this.path = path;
    this.readOnly = readOnly;
    this.maxFailures = maxFailures;
    this.log = log;
    /** @type {Map<string, { title: string | null, count: number, metadataKey: string | null, expectedSec?: number, interrupted?: number }>} */
    this.entries = new Map();
    /** True after a failed save, so flush() retries it */
    this.dirty = false;
  }

  /**
   * Load persisted state. A corrupt file is moved aside instead of being silently overwritten.
   * @throws {import('./persist').PersistError} when the file exists but can't be read
   */
  load() {
    const data = loadJson(this.path, this.log, 'failure file');
    if (!data) return;
    for (const [itemId, value] of Object.entries(data)) {
      // Old upstream files stored a plain number instead of an object
      const entry = typeof value === 'number' ? { title: null, count: value } : value;
      if (!entry || typeof entry.count !== 'number') continue;
      this.entries.set(itemId, {
        title: entry.title || null, count: entry.count, metadataKey: entry.metadataKey || null,
        ...(entry.expectedSec > 0 ? { expectedSec: entry.expectedSec } : {}),
        ...(entry.interrupted > 0 ? { interrupted: entry.interrupted } : {}),
      });
    }
    this.log(`Loaded failure counts for ${this.entries.size} item(s) from ${this.path}`);
  }

  /** Persist atomically so a kill mid-write can't leave a truncated file. */
  save() {
    if (!this.path || this.readOnly) return;
    this.dirty = !saveJsonAtomic(this.path, Object.fromEntries(this.entries), this.log, 'failure counts');
  }

  /** Retry a save that failed earlier (e.g. disk full). Cheap when nothing is outstanding. */
  flush() {
    if (this.dirty) this.save();
  }

  /**
   * Whether an item has reached the failure limit. Resets the entry first if
   * the item's metadata changed since the last failure; entries without a
   * stored key (old files) get the current key as their baseline.
   * @param {string} itemId
   * @param {string} metadataKey
   * @param {string} [title]
   * @returns {boolean}
   */
  isBlocked(itemId, metadataKey, title) {
    const entry = this.entries.get(itemId);
    if (!entry) return false;
    if (entry.expectedSec) return true;
    if (metadataKey) {
      if (!entry.metadataKey) {
        entry.metadataKey = metadataKey;
        this.save();
      } else if (entry.metadataKey !== metadataKey) {
        this.entries.delete(itemId);
        this.save();
        this.log(`Metadata changed for "${title || entry.title || itemId}", failure count reset`);
        return false;
      }
    }
    return entry.count >= this.maxFailures;
  }

  /**
   * Record one failed attempt.
   * @param {string} itemId
   * @param {string} title
   * @param {string | null} metadataKey
   * @param {string} [kind]
   */
  record(itemId, title, metadataKey, kind = 'Conversion') {
    const previous = this.entries.get(itemId);
    const count = (previous ? previous.count : 0) + 1;
    this.entries.set(itemId, {
      title, count, metadataKey: metadataKey || (previous && previous.metadataKey) || null,
      ...(previous && previous.interrupted ? { interrupted: previous.interrupted } : {}),
    });
    if (count >= this.maxFailures) {
      const message = `${kind} failed for "${title}" (${count}/${this.maxFailures}) — item will be skipped until its metadata is edited in Audiobookshelf`;
      this.log(`WARNING: ${message}`);
      this.onBlocked(message);
    } else {
      this.log(`${kind} failed for "${title}" (${count}/${this.maxFailures})`);
    }
    this.save();
  }

  /**
   * Note an attempt that a restart cut off, instead of record().
   * @param {string} itemId
   * @param {string} title
   * @param {string | null} metadataKey
   * @returns {boolean} false once MAX_INTERRUPTIONS are used up: record() it
   */
  interrupt(itemId, title, metadataKey) {
    const previous = this.entries.get(itemId) || { count: 0 };
    const interrupted = (previous.interrupted || 0) + 1;
    if (interrupted > MAX_INTERRUPTIONS) return false;
    this.entries.set(itemId, { ...previous, title, metadataKey: metadataKey || previous.metadataKey || null, interrupted });
    this.log(`"${title}" was cut off by a restart, it will be retried (${interrupted}/${MAX_INTERRUPTIONS} not counted as a failure)`);
    this.save();
    return true;
  }

  /**
   * Put an item at the failure limit at once, for a result that retrying
   * would make worse (e.g. an encode that replaced the book with a shorter
   * file). With a known original length the block holds until the book has
   * that length again; otherwise it lifts when the item's metadata is edited,
   * counted from the next scan, as the rescan just made may have changed it.
   * @param {string} itemId
   * @param {string} title
   * @param {number | null | undefined} expectedSec the book's original length
   * @param {string} reason full sentence for the log and notification
   */
  block(itemId, title, expectedSec, reason) {
    const previous = this.entries.get(itemId);
    const count = Math.max(this.maxFailures, previous ? previous.count : 0);
    this.entries.set(itemId, { title, count, metadataKey: null, ...(expectedSec > 0 ? { expectedSec } : {}) });
    const until = expectedSec > 0 ? 'the book is back to its original length' : 'its metadata is edited in Audiobookshelf';
    const message = `${reason} — item will be skipped until ${until}`;
    this.log(`WARNING: ${message}`);
    this.onBlocked(message);
    this.save();
  }

  /**
   * Log label for a retry, e.g. " (Try 2/3)" after one failure; empty for a
   * first attempt, so the usual case stays quiet.
   * @param {string} itemId
   * @returns {string}
   */
  attemptLabel(itemId) {
    const entry = this.entries.get(itemId);
    return entry && entry.count > 0 ? ` (Try ${entry.count + 1}/${this.maxFailures})` : '';
  }

  /**
   * Original length of a book blocked as damaged, or null for any other item.
   * @param {string} itemId
   * @returns {number | null}
   */
  expectedLength(itemId) {
    const entry = this.entries.get(itemId);
    return (entry && entry.expectedSec) || null;
  }

  /** Forget an item's failures (after a success). */
  clear(itemId) {
    if (this.entries.delete(itemId)) this.save();
  }
}

module.exports = { FailureTracker, MAX_INTERRUPTIONS };
