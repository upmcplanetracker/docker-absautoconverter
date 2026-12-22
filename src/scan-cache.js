'use strict';

const crypto = require('crypto');
const { loadJson, saveJsonAtomic, moveAside } = require('./persist');

/** Single-file books found to need nothing */
const SINGLE_FILE = 'singleFile';
/** Multi-file books skipped by DO_NOT_MERGE_M4B, or with fewer than two included files */
const SKIPPED_M4B = 'skippedM4b';
/**
 * Books this converter encoded → the kbps it requested. Guards against
 * re-encoding a book because Audiobookshelf reports a stale source bitrate.
 */
const ENCODED = 'encoded';
/**
 * Encodes started but not yet judged → the converter's pending entry. Lets a
 * restart in the middle of an encode still check its outcome instead of
 * trusting the `encoded` record blindly.
 */
const PENDING_ENCODES = 'pendingEncodes';
/**
 * Metadata embeds started but not yet judged → the converter's pending
 * entry. ABS doesn't re-read tags after an embed, so without this a restart
 * mid-embed would see the old tags and embed again.
 */
const PENDING_EMBEDS = 'pendingEmbeds';
const NAMESPACES = [SINGLE_FILE, SKIPPED_M4B, ENCODED, PENDING_ENCODES, PENDING_EMBEDS];
/**
 * Namespaces still valid after a settings change: each `encoded` entry carries
 * the kbps it was encoded at, and the guard compares that with the current
 * target; pending work is a fact about Audiobookshelf, not about settings.
 */
const SETTINGS_INDEPENDENT = [ENCODED, PENDING_ENCODES, PENDING_EMBEDS];
/** Namespaces whose values are plain objects; the others hold a number or string */
const OBJECT_VALUED = [PENDING_ENCODES, PENDING_EMBEDS];

const FILE_VERSION = 1;
/**
 * Bumped when what the converter caches as "needs nothing" changes, so caches
 * written by an older release are re-checked once (through the fingerprint,
 * which keeps `encoded` and pending work). 2: books at the failure limit are
 * no longer cached.
 */
const CACHE_RULES = 2;

/**
 * Fingerprint of the settings that decide whether a book "needs nothing".
 * A cache written under different settings must not be trusted: e.g. after
 * lowering BITRATE_CAP, books cached as "within target" need re-checking.
 * @param {object} config result of loadConfig()
 * @returns {string} short hex digest
 */
function scanFingerprint(config) {
  const relevant = {
    cacheRules: CACHE_RULES,
    bitrateSource: config.bitrateSource,
    bitrateKbps: config.bitrateKbps,
    bitrateCapKbps: config.bitrateCapKbps,
    codec: config.codec,
    convertSingleFiles: config.convertSingleFiles,
    convertNonM4b: config.convertNonM4b,
    embedMetadata: config.embedMetadata,
    doNotMergeM4b: config.doNotMergeM4b,
  };
  return crypto.createHash('sha256').update(JSON.stringify(relevant)).digest('hex').slice(0, 16);
}

/**
 * Remembers which books were checked and need nothing, keyed by item id and
 * the item's Audiobookshelf `updatedAt` at check time (`singleFile`,
 * `skippedM4b`), plus which books this converter has encoded (`encoded`,
 * item id → requested kbps). Any change to the book
 * in Audiobookshelf bumps `updatedAt`, so a stale entry never causes a skip.
 *
 * With a path, the cache survives restarts: it is loaded at startup and
 * written atomically by flush() (once per cycle, only when something changed).
 * Without a path it is in-memory only.
 *
 * File layout:
 *   { "version": 1, "fingerprint": "<hex>", "singleFile": { id: updatedAt },
 *     "skippedM4b": { id: updatedAt }, "encoded": { id: kbps },
 *     "pendingEncodes": { id: { title, startedAt, requestedKbps, ... } },
 *     "pendingEmbeds": { id: { title, startedAt, differences, ... } } }
 *
 * Objects are compared by identity in set(), so setting an object always
 * marks the cache dirty; callers store a fresh copy, never a live object.
 */
class ScanCache {
  /**
   * @param {{ path: string | null, fingerprint: string, log: (msg: string) => void, readOnly?: boolean }} options
   *   `readOnly`: load the file but never write it (DRY_RUN)
   */
  constructor({ path, fingerprint, log, readOnly = false }) {
    this.path = path;
    this.readOnly = readOnly;
    this.fingerprint = fingerprint;
    this.log = log;
    /** @type {Record<string, Map<string, number | string>>} */
    this.maps = Object.fromEntries(NAMESPACES.map((ns) => [ns, new Map()]));
    this.dirty = false;
  }

  /**
   * Load persisted state. A file in an unknown format version (e.g. written
   * by a newer release before a downgrade) is moved aside, not overwritten;
   * one written under different settings keeps only the settings-independent
   * namespaces and is replaced on the next flush.
   * @throws {import('./persist').PersistError} when the file exists but can't be read
   */
  load() {
    const data = loadJson(this.path, this.log, 'scan cache file');
    if (!data) return;
    if (data.version !== FILE_VERSION) {
      moveAside(this.path, 'unsupported', `has unsupported version ${data.version}`, this.log, 'scan cache file');
      return;
    }
    let namespaces = NAMESPACES;
    if (data.fingerprint !== this.fingerprint) {
      this.log('Conversion settings or cache rules changed since the scan cache was written, all books will be re-checked');
      this.dirty = true;
      namespaces = SETTINGS_INDEPENDENT;
    }
    for (const ns of namespaces) {
      const entries = data[ns];
      if (!entries || typeof entries !== 'object') continue;
      for (const [itemId, value] of Object.entries(entries)) {
        if (isValidValue(ns, value)) this.maps[ns].set(itemId, value);
      }
    }
    const counts = NAMESPACES.map((ns) => `${this.maps[ns].size} ${ns}`).join(', ');
    this.log(`Loaded scan cache from ${this.path} (${counts})`);
  }

  /**
   * True if the item was checked at exactly this `updatedAt`. An unknown
   * `updatedAt` is never current: it couldn't tell a changed book apart.
   * @param {string} ns SINGLE_FILE or SKIPPED_M4B
   * @param {string} itemId
   * @param {number | string | null} updatedAt
   */
  isCurrent(ns, itemId, updatedAt) {
    return updatedAt != null && this.maps[ns].get(itemId) === updatedAt;
  }

  /**
   * @param {string} ns a namespace constant
   * @param {string} itemId
   * @returns {number | string | object | undefined}
   */
  get(ns, itemId) {
    return this.maps[ns].get(itemId);
  }

  /**
   * Remember that the item needed nothing at this `updatedAt` (SINGLE_FILE,
   * SKIPPED_M4B), was encoded at this kbps (ENCODED), or has an encode
   * awaiting its outcome (PENDING_ENCODES / PENDING_EMBEDS, a plain object).
   * A null or undefined value (e.g. an item without `updatedAt`) is ignored.
   * @param {string} ns a namespace constant
   * @param {string} itemId
   * @param {number | string | object | null} value
   */
  set(ns, itemId, value) {
    if (value == null || this.maps[ns].get(itemId) === value) return;
    this.maps[ns].set(itemId, value);
    this.dirty = true;
  }

  /**
   * All entries of a namespace.
   * @param {string} ns
   * @returns {Array<[string, number | string | object]>}
   */
  entries(ns) {
    return [...this.maps[ns]];
  }

  /**
   * Forget an item so the next scan inspects it again.
   * @param {string} ns a namespace constant
   * @param {string} itemId
   */
  delete(ns, itemId) {
    if (this.maps[ns].delete(itemId)) this.dirty = true;
  }

  /**
   * Write the cache if it changed since the last flush. Safe to call often.
   * @returns {boolean} false only if a write was needed and failed (it is
   *   retried on the next flush); true when saved, unchanged or in-memory
   */
  flush() {
    if (!this.dirty || !this.path || this.readOnly) return true;
    const data = { version: FILE_VERSION, fingerprint: this.fingerprint };
    for (const ns of NAMESPACES) data[ns] = Object.fromEntries(this.maps[ns]);
    if (!saveJsonAtomic(this.path, data, this.log, 'scan cache')) return false;
    this.dirty = false;
    return true;
  }
}

/**
 * Whether a value read from the cache file fits its namespace.
 * @param {string} ns
 * @param {unknown} value
 */
function isValidValue(ns, value) {
  if (OBJECT_VALUED.includes(ns)) return !!value && typeof value === 'object' && !Array.isArray(value);
  return typeof value === 'number' || typeof value === 'string';
}

module.exports = { ScanCache, scanFingerprint, SINGLE_FILE, SKIPPED_M4B, ENCODED, PENDING_ENCODES, PENDING_EMBEDS };
