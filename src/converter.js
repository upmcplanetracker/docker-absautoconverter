'use strict';

const fs = require('fs');
const {
  describeError, isAccessError, isTokenRefused, isBookRejection, wasRefused, isAlreadyRunning, isNotFound, isTransient, formatClock, formatDuration,
} = require('./log');
const media = require('./media');
const { ScanCache, SINGLE_FILE, SKIPPED_M4B, ENCODED, PENDING_ENCODES, PENDING_EMBEDS } = require('./scan-cache');

/**
 * Give up on determining an outcome after this many failed checks. Only
 * definite errors count; an unreachable ABS (isTransient) never does.
 */
const MAX_OUTCOME_CHECKS = 3;
/** Fields of a pending entry that only make sense in this process */
const TRANSIENT_PENDING_FIELDS = ['resolving', 'progressStep', 'checkAttempts', 'unwatched'];
/**
 * End a cycle's scan after this many item requests in a row without a usable
 * answer: at HTTP_TIMEOUT_MS each, working through SINGLE_FILE_CHECK_BUDGET
 * books would outlast the health check's cycle limit.
 */
const MAX_UNANSWERED = 3;
/** Books per cycle that pruning looks up to be sure they are gone */
const MAX_PRUNE_LOOKUPS = 25;
/** Clock skew between ABS and this host allowed for in a book's `addedAt` */
const MAX_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;
/**
 * Backstop for library paging: stop after this many pages (100,000 books)
 * even if Audiobookshelf keeps saying there is more, e.g. a server that
 * ignores the page parameter and returns the same full page every time.
 */
const MAX_PAGES = 1000;
/** Scan cache namespaces holding per-book results that pruning may forget */
const PRUNABLE = [SINGLE_FILE, SKIPPED_M4B, ENCODED];
/** Characters of a library ID shown in log labels */
const LIBRARY_ID_CHARS = 8;
/**
 * Progress percentages logged between "Starting" and the completion line, so
 * each book gets four lines: start, 33%, 66%, done.
 */
const PROGRESS_MILESTONES = [33, 66];
const BAR_CELLS = 10;

/**
 * Text progress bar, e.g. "███████░░░ 70%".
 * @param {number} percent 0-100
 */
function progressBar(percent) {
  const filled = Math.round((percent / 100) * BAR_CELLS);
  return `${'█'.repeat(filled)}${'░'.repeat(BAR_CELLS - filled)} ${percent}%`;
}

/**
 * Runs conversion cycles against Audiobookshelf.
 *
 * One cycle:
 *  1. read active tasks (skip the cycle if that fails)
 *  2. resolve outcomes of encodes/embeds started in earlier cycles
 *  3. start multi-file merges for free slots
 *  4. optionally scan single-file books (re-encode / convert / embed)
 *
 * Pending outcomes are in memory and mirrored into the scan cache
 * (PENDING_ENCODES, PENDING_EMBEDS) so a restart can still judge them. A
 * start is recorded and flushed *before* the request is sent (write-ahead),
 * so a kill at any point leaves a record of work ABS may be doing. Failure
 * counts live in the injected FailureTracker and scan results in the
 * injected ScanCache (both optionally persisted). Starts and outcomes are
 * flushed as they happen; "needs nothing" results once per cycle.
 *
 * With DRY_RUN, a cycle only lists what it would start: no requests that
 * change Audiobookshelf, no outcome checks, no pruning, no limits.
 *
 * A backfill cycle (BACKFILL_SLOTS) is the same cycle run when an encode
 * finishes, without pruning and without retrying books that just failed.
 *
 * Outcomes are tallied per batch (everything started since the converter was
 * last idle). When the last pending outcome resolves, one summary line is
 * logged for the whole batch.
 */
class Converter {
  /**
   * @param {{ config: object, client: import('./abs-client').AbsClient, failures: import('./failures').FailureTracker, scanCache?: ScanCache, log: (msg: string) => void, now?: () => Date, notify?: (body: string, type?: string) => void }} deps
   *   scanCache defaults to an in-memory cache; `now` is injectable for tests
   */
  constructor({ config, client, failures, scanCache, log, now, notify }) {
    this.config = config;
    this.notify = notify || (() => {});
    this.now = now || (() => new Date());
    this.client = client;
    this.failures = failures;
    this.log = log;
    /** Encodes/embeds we started whose outcome is not known yet */
    this.pending = new Map();
    /**
     * Items found to need nothing (single-file) or skipped by DO_NOT_MERGE_M4B
     * → updatedAt at that time; items this converter encoded → requested kbps
     */
    this.scanCache = scanCache || new ScanCache({ path: null, fingerprint: '', log });
    /** libraryId → display label; filled by resolveLibraryLabels() */
    this.libraryLabels = new Map();
    this.libraryLabelsResolved = false;
    /** LIBRARY_ID entries without podcast libraries, once those are known */
    this.bookLibraryIds = config.libraryIds;
    /** Outcome tally for the current batch; see recordOutcome() */
    this.batch = emptyBatch();
    /** True while runCycle() runs; the batch summary then waits for its end */
    this.cycleRunning = false;
    /** True during a scheduled cycle; only those count failed outcome checks */
    this.countChecks = false;
    /** Set on shutdown: start nothing more */
    this.stopping = false;
    /** Set when ABS stops answering or refuses access; ends this cycle's scan */
    this.scanHalted = false;
    /** Item requests in a row without a usable answer */
    this.unanswered = 0;
    /** Damaged books → `updatedAt` when last found not restored */
    this.damageChecked = new Map();
    /** Books that failed since the last scheduled cycle; backfill leaves them alone */
    this.recentFailures = new Set();
    /** Books skipped for a standing reason → "<reason>@<updatedAt>" when last logged */
    this.skipNoted = new Map();
    /** EXCLUDE_TAG values, lower-cased */
    this.excludeTags = new Set(config.excludeTags || []);
    /**
     * Earliest end (ms) of a NEW_BOOK_HOLD_MINUTES hold seen in the last
     * cycle, or null; index.js runs a cycle then
     */
    this.nextHoldEnd = null;
    /**
     * True if ABS didn't answer all of the last cycle, so it is worth
     * repeating soon; not set when ABS refused access
     */
    this.incomplete = false;
    /**
     * What went wrong with ABS in the last cycle, for OutageAlert.update();
     * null if it answered and accepted the token
     */
    this.outage = null;
    /** True if ABS accepted a request only admins may make in the last cycle */
    this.adminOk = false;
    /** Books not in LIBRARY_ID's libraries that ABS still has; never pruned */
    this.keptUnlisted = new Set();
    /** libraryId → paths of all its books, read at most once per cycle */
    this.libraryPaths = new Map();
    this.restorePending();
  }

  /**
   * Re-adopt encodes and embeds that were started (or were being started)
   * before a restart and whose outcome was never checked. The next cycle
   * waits for them while Audiobookshelf still lists the task, then judges
   * them like any other, so a failed encode is retried instead of being
   * trusted through its `encoded` record, and a finished embed isn't
   * started again. Malformed entries are dropped.
   */
  restorePending() {
    const restore = (ns, isValid, what) => {
      let restored = 0;
      for (const [itemId, entry] of this.scanCache.entries(ns)) {
        if (!isValid(entry) || this.pending.has(itemId)) {
          this.scanCache.delete(ns, itemId);
          continue;
        }
        // Whatever ABS reported while this process was down is lost
        this.pending.set(itemId, { ...entry, unwatched: true });
        restored++;
      }
      if (restored > 0) this.log(`Resuming outcome checks for ${restored} ${what}(s) started before the restart`);
    };
    restore(PENDING_ENCODES, isRestorablePending, 'encode');
    restore(PENDING_EMBEDS, isRestorableEmbed, 'metadata embed');
  }

  /**
   * Track a start and save it, before or after its request.
   * @param {string} itemId
   * @param {object} entry the live pending entry
   * @returns {boolean} false if the record could not be saved
   */
  trackPending(itemId, entry) {
    this.pending.set(itemId, entry);
    this.scanCache.set(entry.embed ? PENDING_EMBEDS : PENDING_ENCODES, itemId, persistablePending(entry));
    return this.scanCache.flush();
  }

  /**
   * The live feed is down, so ABS may be restarting: an encode or embed in
   * flight that comes to nothing without a reported failure was probably cut
   * off (see wasCutOff).
   */
  markUnwatched() {
    for (const pending of this.pending.values()) pending.unwatched = true;
  }

  /** Forget a start that certainly did not happen. */
  untrackPending(itemId, entry) {
    this.pending.delete(itemId);
    this.scanCache.delete(entry.embed ? PENDING_EMBEDS : PENDING_ENCODES, itemId);
  }

  /**
   * Run one cycle, then persist scan results. Never throws for expected API errors.
   * @param {{ backfill?: boolean, outcomesOnly?: boolean }} [options]
   *   `backfill`: only refill free slots; `outcomesOnly`: only judge work
   *   started earlier, start nothing
   * @returns {Promise<boolean>} true if the cycle ended a batch (summary logged)
   */
  async runCycle({ backfill = false, outcomesOnly = false } = {}) {
    const partial = backfill || outcomesOnly;
    this.cycleRunning = true;
    /** Titles this cycle skipped on the scan cache's word */
    this.cachedSkips = [];
    this.nextHoldEnd = null;
    this.scanHalted = false;
    this.unanswered = 0;
    this.incomplete = false;
    this.outage = null;
    this.adminOk = false;
    this.libraryPaths.clear();
    this.countChecks = !partial;
    if (!partial) this.recentFailures.clear();
    try {
      await this.runCycleSteps(backfill, outcomesOnly);
    } finally {
      this.cycleRunning = false;
      this.countChecks = false;
      this.scanCache.flush();
      this.failures.flush();
    }
    return this.maybeFinishBatch();
  }

  /**
   * True if the item is an encode started here whose outcome is still open,
   * i.e. one that holds a slot worth refilling when it finishes.
   * @param {string} itemId
   */
  isPendingEncode(itemId) {
    const pending = this.pending.get(itemId);
    return Boolean(pending && !pending.embed);
  }

  async runCycleSteps(backfill, outcomesOnly) {
    await this.resolveLibraryLabels();
    let tasks;
    try {
      tasks = await this.client.getTasks();
    } catch (error) {
      this.log(`Could not read the Audiobookshelf task list (${describeError(error)}), skipping this cycle`);
      this.noteOutage(error);
      return;
    }

    const { dryRun } = this.config;
    if (!dryRun) await this.processPending(tasks);
    if (outcomesOnly) return;

    // ENCODE_HOURS: outside them no conversion starts; embeds and outcome checks go on
    const hours = this.config.encodeHours;
    const inHours = !hours || hours.contains(this.now());
    // A dry run lists every candidate, not just the first few that fit
    let slots = dryRun ? Infinity : this.config.maxParallelConversions - tasks.activeCount;
    if (!inHours && !dryRun) slots = 0;
    if (!dryRun) {
      const slotText = inHours ? `available slots: ${Math.max(slots, 0)}` : `outside ENCODE_HOURS (${hours.describe()}), not starting conversions`;
      this.log(`${backfill ? 'Backfill: active' : 'Active'} conversions: ${tasks.activeCount}, ${slotText}`);
    } else if (!inHours) {
      this.log(`[dry run] Outside ENCODE_HOURS (${hours.describe()}): conversions listed below would wait for those hours`);
    }

    let started = 0;
    if (slots > 0) {
      const multi = await this.processMultiFile(slots, tasks, backfill);
      slots -= multi;
      started += multi;
    }

    let embedsStarted = 0;
    const wantsSingleConversions = (this.config.convertSingleFiles || this.config.convertNonM4b) && slots > 0;
    if (!this.shouldStop() && (wantsSingleConversions || this.config.embedMetadata)) {
      const result = await this.processSingleFile(slots, tasks, backfill);
      started += result.started;
      embedsStarted = result.embedsStarted;
    }

    const pruned = backfill || dryRun || this.shouldStop() ? 0 : await this.pruneDeleted();
    const pruneText = pruned > 0 ? `pruned ${pruned} deleted book(s)` : '';
    // Books checked and skipped this cycle already logged their reasons above
    if (!backfill) this.logCachedSkips();
    if (dryRun) {
      this.log(`Dry run: ${started} conversion(s) and ${embedsStarted} metadata embed(s) would be started; nothing was changed`);
      return;
    }
    if (started === 0 && embedsStarted === 0) {
      if (backfill) return;
      // Earlier encodes may still be going: don't claim there is nothing to do
      let idle = 'No audiobooks to convert';
      if (!inHours) idle = `No new conversions to start (outside ENCODE_HOURS ${hours.describe()})`;
      else if (tasks.activeCount > 0) idle = `No new conversions to start (${tasks.activeCount} already running)`;
      this.log(pruneText ? `${idle} (${pruneText})` : idle);
      return;
    }
    const embedText = this.config.embedMetadata ? `, ${embedsStarted} metadata embed(s)` : '';
    this.log(`Conversion cycle complete: ${started} conversion(s)${embedText} started${pruneText ? `, ${pruneText}` : ''}`);
  }

  /**
   * Account for books not rechecked because nothing changed since they needed
   * nothing: a count, plus each title with LOG_SKIPS.
   */
  logCachedSkips() {
    if (this.cachedSkips.length === 0) return;
    if (this.config.logSkips) {
      for (const title of this.cachedSkips) this.log(`Skip (unchanged since last check): ${title}`);
    }
    this.log(`${this.cachedSkips.length} book(s) unchanged since they last needed nothing, not rechecked`);
  }

  // ---------------------------------------------------------------- libraries

  /**
   * Look up library names once so log lines can say which library they are
   * about, and leave out podcast libraries: ABS ignores the track filter for
   * those, so every podcast would be requested, and warned about, each cycle.
   * A failed lookup falls back to short IDs and is retried next cycle.
   */
  async resolveLibraryLabels() {
    if (this.libraryLabelsResolved) return;
    let libraries;
    try {
      libraries = await this.client.listLibraries();
    } catch (error) {
      this.log(`Could not read library names (${describeError(error)}), using library IDs in log lines`);
      return;
    }
    this.libraryLabelsResolved = true;
    const names = new Map(libraries.map((l) => [l.id, l.name]));
    for (const libraryId of this.config.libraryIds) {
      const shortId = libraryId.slice(0, LIBRARY_ID_CHARS);
      const name = names.get(libraryId);
      this.libraryLabels.set(libraryId, name ? `${name} ${shortId}` : shortId);
      if (!names.has(libraryId)) {
        this.log(`WARNING: library ${libraryId} was not found, or this API key can't access it; check LIBRARY_ID`);
      }
    }
    const podcasts = new Set(libraries.filter((l) => l.isPodcast).map((l) => l.id));
    this.bookLibraryIds = this.config.libraryIds.filter((id) => !podcasts.has(id));
    for (const libraryId of this.config.libraryIds) {
      if (podcasts.has(libraryId)) this.logFor(libraryId)('WARNING: this library holds podcasts, which can\'t be converted; ignoring it');
    }
    this.log(`Libraries: ${this.config.libraryIds.map((id) => `[${this.libraryLabel(id)}]`).join(', ')}`);
  }

  /** Display label for a library, e.g. "Audiobooks ed02e785". */
  libraryLabel(libraryId) {
    return this.libraryLabels.get(libraryId) || String(libraryId || '?').slice(0, LIBRARY_ID_CHARS);
  }

  /**
   * Logger that prefixes every line with the library label.
   * @param {string} libraryId
   * @returns {(msg: string) => void}
   */
  logFor(libraryId) {
    const prefix = `[${this.libraryLabel(libraryId)}]`;
    return (message) => this.log(`${prefix} ${message}`);
  }

  // ---------------------------------------------------------------- progress

  /**
   * Live progress from Audiobookshelf (task_progress). Only books this
   * converter started are reported, once per PROGRESS_MILESTONES entry crossed.
   * Encode lines carry a rough ETA; embeds take seconds, so theirs don't.
   * @param {string} itemId
   * @param {number} progress 0-100
   */
  reportProgress(itemId, progress) {
    const pending = this.pending.get(itemId);
    if (!pending || typeof progress !== 'number' || !Number.isFinite(progress)) return;
    // Highest milestone reached; updates jump, so a single update can pass several
    const step = PROGRESS_MILESTONES.filter((m) => progress >= m).pop() || 0;
    if (step <= (pending.progressStep || 0)) return;
    pending.progressStep = step;
    const what = pending.embed ? 'Embedding metadata' : 'Encoding';
    const eta = pending.embed ? null : this.describeEta(pending, progress);
    this.logFor(pending.libraryId)(`${what}: ${pending.title} ${progressBar(step)}${eta ? ` (${eta})` : ''}`);
  }

  /**
   * Linear estimate of an encode's remaining time: the time so far, scaled to
   * the share still to do. ffmpeg's rate is steady, but the estimate leaves
   * out the m4b being moved into place after 100%, and encodes speed up when
   * parallel ones finish, so it's only a rough guide.
   * @param {{ startedAt: string }} pending
   * @param {number} progress 0-100, the actual value (not the milestone)
   * @returns {string | null} e.g. "~3m 10s left, ETA 12:12"; null if unknowable
   */
  describeEta(pending, progress) {
    const now = this.now();
    const elapsedMs = now.getTime() - Date.parse(pending.startedAt);
    if (!(elapsedMs > 0) || !(progress > 0) || progress >= 100) return null;
    const remainingMs = elapsedMs * (100 - progress) / progress;
    return `~${formatDuration(remainingMs)} left, ETA ${formatClock(new Date(now.getTime() + remainingMs), now)}`;
  }

  /**
   * Audiobookshelf reported a task finished (task_finished socket event).
   * For an encode or metadata embed this converter started, check the outcome
   * now, so the completion line and conversion log entry appear when the book
   * is done instead of on the next cron cycle (and can't be lost to a restart
   * in between). Unknown items, and tasks of another kind for a known item,
   * are ignored.
   * @param {string} itemId
   * @param {{ isFailed?: boolean, error?: string | null }} [task] the task as ABS sent it
   * @param {{ deferSummary?: boolean }} [options] `deferSummary`: a backfill
   *   cycle follows and may add to this batch, so leave the summary to it
   * @returns {Promise<boolean>} true if this resolved the last pending outcome
   *   of a batch (its summary has been logged)
   */
  async handleTaskFinished(itemId, task = {}, { deferSummary = false } = {}) {
    const pending = this.pending.get(itemId);
    // A dry run only observes; checking an outcome would rescan the item
    if (this.config.dryRun || !pending) return false;
    if (typeof task.action === 'string') {
      // Another task naming the item (an embed started in the ABS UI, say)
      // says nothing about the work pending here: judging now would call a
      // running encode failed
      if (!task.action.includes(pending.embed ? 'embed-metadata' : 'encode-m4b')) return false;
      // ABS ran it, so a start whose request got no answer did happen and
      // its failure counts like any other
      if (pending.uncertain) {
        pending.uncertain = false;
        this.trackPending(itemId, pending);
      }
    }
    if (task.isFailed) {
      pending.reportedFailed = true;
      const what = pending.embed ? 'metadata embed' : 'encode';
      this.logFor(pending.libraryId)(`Audiobookshelf reported the ${what} of "${pending.title}" as failed${task.error ? `: ${task.error}` : ''}`);
    }
    // A cycle is judging it already, with what was just noted above
    if (pending.resolving) return false;
    try {
      if (pending.embed) await this.checkEmbedOutcome(itemId, pending);
      else await this.checkEncodeOutcome(itemId, pending);
    } finally {
      this.scanCache.flush();
    }
    return deferSummary ? false : this.maybeFinishBatch();
  }

  // ------------------------------------------------------------ batch summary

  /**
   * Remove a resolved item from `pending` and count its result.
   * @param {string} itemId
   * @param {'converted' | 'embedded' | 'failed' | 'interrupted' | 'unknown' | 'wrongLength'} result
   * @param {{ beforeBytes?: number | null, afterBytes?: number | null }} [sizes] for conversions
   */
  recordOutcome(itemId, result, sizes = {}) {
    this.pending.delete(itemId);
    this.scanCache.delete(PENDING_ENCODES, itemId);
    this.scanCache.delete(PENDING_EMBEDS, itemId);
    // Save now: a kill before the cycle's flush would otherwise re-judge it
    this.scanCache.flush();
    const batch = this.batch;
    batch[result]++;
    if (result === 'converted') {
      if (sizes.beforeBytes > 0 && sizes.afterBytes > 0) {
        batch.beforeBytes += sizes.beforeBytes;
        batch.afterBytes += sizes.afterBytes;
      } else {
        batch.sizesComplete = false;
      }
    }
  }

  /**
   * Log the batch summary once nothing is pending. Inside a cycle this waits
   * for the cycle's end, which may start new work that joins the same batch.
   * @returns {boolean} whether a summary was logged
   */
  maybeFinishBatch() {
    if (this.cycleRunning || this.pending.size > 0) return false;
    const b = this.batch;
    if (b.converted + b.embedded + b.failed + b.interrupted + b.unknown + b.wrongLength === 0) return false;
    const parts = [];
    if (b.converted > 0) {
      const sizeText = b.sizesComplete ? media.describeSizeChange(b.beforeBytes, b.afterBytes) : null;
      parts.push(`${b.converted} converted${sizeText ? ` (${sizeText})` : ''}`);
    }
    if (b.embedded > 0) parts.push(`${b.embedded} metadata embed(s)`);
    parts.push(`${b.failed} failed`);
    if (b.interrupted > 0) parts.push(`${b.interrupted} cut off by a restart`);
    if (b.wrongLength > 0) parts.push(`${b.wrongLength} with the wrong length`);
    if (b.lostChapters > 0) parts.push(`${b.lostChapters} converted with chapters missing`);
    if (b.unknown > 0) parts.push(`${b.unknown} with unknown outcome`);
    const summary = `All work finished: ${parts.join(', ')}`;
    this.log(summary);
    this.notify(summary, b.failed + b.interrupted + b.unknown + b.wrongLength + b.lostChapters > 0 ? 'warning' : 'success');
    this.batch = emptyBatch();
    return true;
  }

  /**
   * Log a standing skip (failure limit, EXCLUDE_TAG) once per book version,
   * not every cycle; a changed `updatedAt` or reason logs it again.
   * @param {{ id: string, updatedAt: number | string | null }} item
   * @param {string} reason short key, e.g. "blocked"
   * @param {() => void} logLine writes the line
   */
  noteSkipOnce(item, reason, logLine) {
    const key = `${reason}@${item.updatedAt}`;
    if (this.skipNoted.get(item.id) === key) return;
    this.skipNoted.set(item.id, key);
    logLine();
  }

  /**
   * True if the book carries an EXCLUDE_TAG tag and must be left alone.
   * @param {{ tags?: string[] }} item
   */
  isExcluded(item) {
    return this.excludeTags.size > 0 && Array.isArray(item.tags) && item.tags.some((t) => this.excludeTags.has(t));
  }

  /**
   * NEW_BOOK_HOLD_MINUTES: if the book was added to ABS too recently to be
   * touched, log it (once per version), remember the hold's end and return
   * true. A book with no `addedAt` is not held.
   * @param {{ id: string, title: string, addedAt?: number | null, updatedAt: number | string | null }} item
   * @param {(msg: string) => void} log
   * @param {string} prefix start of the log line, e.g. "Single-file skip"
   */
  isHeld(item, log, prefix) {
    const holdMs = (this.config.newBookHoldMinutes || 0) * 60 * 1000;
    if (holdMs === 0 || !(item.addedAt > 0)) return false;
    const now = this.now();
    // Added "in the future" (ABS's clock was wrong): no usable add time
    if (item.addedAt > now.getTime() + MAX_CLOCK_SKEW_MS) return false;
    const end = item.addedAt + holdMs;
    if (end <= now.getTime()) return false;
    if (this.nextHoldEnd === null || end < this.nextHoldEnd) this.nextHoldEnd = end;
    this.noteSkipOnce(item, 'held', () => log(`${prefix}: ${item.title} — new book, held until ${formatClock(new Date(end), now)} (NEW_BOOK_HOLD_MINUTES)`));
    return true;
  }

  /**
   * True if ABS marks the book missing or invalid, e.g. while a share is
   * unmounted: a start would be refused. Logged once per version.
   * @param {{ id: string, title: string, isMissing?: boolean, updatedAt: number | string | null }} item
   * @param {(msg: string) => void} log
   * @param {string} prefix start of the log line, e.g. "Single-file skip"
   */
  isUnavailable(item, log, prefix) {
    if (!item.isMissing) return false;
    this.noteSkipOnce(item, 'missing', () => log(`${prefix}: ${item.title} — Audiobookshelf marks it missing or invalid`));
    return true;
  }

  /**
   * Whether a book blocked as damaged must still be left alone. Looks at the
   * book once per version; when it has its original length again (restored
   * from a backup), the block and the record of the encode are dropped.
   * @param {{ id: string, title: string, updatedAt: number | string | null }} item
   * @param {(msg: string) => void} log
   * @returns {Promise<boolean>} false if the book isn't blocked as damaged (any more)
   */
  async isStillDamaged(item, log) {
    const expectedSec = this.failures.expectedLength(item.id);
    if (!expectedSec) return false;
    if (item.updatedAt != null && this.damageChecked.get(item.id) === item.updatedAt) return true;
    const details = await this.fetchForScan(item, log);
    if (!details) return true;
    if (media.lengthMatches(expectedSec, media.totalDurationSec(details.files)) !== true) {
      this.damageChecked.set(item.id, item.updatedAt);
      return true;
    }
    log(`"${item.title}" is back to its original length, no longer blocked`);
    this.damageChecked.delete(item.id);
    this.scanCache.delete(ENCODED, item.id);
    this.failures.clear(item.id);
    return false;
  }

  /** True once this cycle must not start or look up anything more. */
  shouldStop() {
    return this.stopping || this.scanHalted;
  }

  /**
   * Note that ABS gave no answer or refused the token. No answer makes the
   * cycle worth repeating; a refused token is refused again.
   * @param {unknown} error
   * @param {{ admin?: boolean }} [options] `admin`: the request needs an admin user
   */
  noteOutage(error, { admin = false } = {}) {
    if (!isTransient(error)) return;
    if (!isAccessError(error)) this.incomplete = true;
    const refused = isTokenRefused(error);
    // A refusal says more than a missing answer
    if (this.outage && !refused) return;
    this.outage = { kind: refused ? 'refused' : 'unreachable', admin: refused && admin, detail: describeError(error) };
  }

  /**
   * Note whether ABS answered an item request, and end the scan when it
   * refuses access or left MAX_UNANSWERED in a row without a usable answer.
   * An odd body (EBADRESPONSE) is an answer: every item of a podcast library
   * gets one, and that must not keep the other libraries from being scanned.
   * @param {unknown} [error] the request's error; none for an answer
   * @param {{ admin?: boolean }} [options] as for noteOutage()
   */
  noteAnswer(error, options) {
    if (!error || !isTransient(error) || error.code === 'EBADRESPONSE') {
      this.unanswered = 0;
      return;
    }
    this.unanswered++;
    if (this.scanHalted || (!isAccessError(error) && this.unanswered < MAX_UNANSWERED)) return;
    this.scanHalted = true;
    this.noteOutage(error, options);
    this.log(isAccessError(error)
      ? `WARNING: Audiobookshelf refused access (${describeError(error)}), ending this cycle's scan; the API key must belong to an admin user`
      : `Audiobookshelf is not answering (${describeError(error)}), ending this cycle's scan`);
  }

  /**
   * Item details for a scan; a failure is logged and the book left for the
   * next cycle.
   * @param {{ id: string, title: string }} item
   * @param {(msg: string) => void} log
   * @returns {Promise<object | null>}
   */
  async fetchForScan(item, log) {
    try {
      const details = await this.client.getItemDetails(item.id);
      this.noteAnswer();
      return details;
    } catch (error) {
      log(`Warning: failed to fetch "${item.title}", retrying next cycle: ${describeError(error)}`);
      this.noteAnswer(error);
      return null;
    }
  }

  /** True if the item has a running/queued task or an unresolved outcome. */
  isBusy(itemId, tasks) {
    return tasks.activeItemIds.has(itemId) || tasks.embedBusyItemIds.has(itemId) || this.pending.has(itemId);
  }

  // ---------------------------------------------------------------- outcomes

  /**
   * An outcome check could not reach a usable answer. A transient error
   * (ABS unreachable, timeout, gateway error, odd body) just waits for the
   * next cycle; a 404 means the item is gone, once confirmed; anything else
   * counts towards MAX_OUTCOME_CHECKS.
   * @param {string} itemId
   * @param {object} pending
   * @param {'conversion' | 'metadata embed'} what
   * @param {string} step e.g. "rescan", for the log line
   * @param {unknown} error
   */
  async outcomeCheckFailed(itemId, pending, what, step, error) {
    const log = this.logFor(pending.libraryId);
    if (isNotFound(error)) {
      if (!await this.isGone(itemId)) {
        log(`Warning: could not ${step} "${pending.title}" to check its ${what} (${describeError(error)}, but Audiobookshelf doesn't confirm the book is gone), checking again next cycle`);
        return;
      }
      log(`"${pending.title}" is no longer in Audiobookshelf, dropping its ${what} check`);
      for (const ns of [ENCODED, SINGLE_FILE, SKIPPED_M4B]) this.scanCache.delete(ns, itemId);
      this.failures.clear(itemId);
      this.recordOutcome(itemId, 'unknown');
      return;
    }
    if (isTransient(error)) {
      if (isTokenRefused(error)) this.noteOutage(error, { admin: step === 'rescan' });
      log(`Warning: could not ${step} "${pending.title}" to check its ${what} (${describeError(error)}), checking again next cycle`);
      return;
    }
    log(`Warning: failed to ${step} "${pending.title}" to check its ${what}: ${describeError(error)}`);
    this.retryOutcomeCheck(itemId, pending, what, { hold: true });
  }

  /**
   * True if ABS itself says the item doesn't exist. A single 404 can come
   * from a proxy whose route to ABS is down (Traefik answers 404 while the
   * container restarts), so ABS must first answer a request only it can.
   * @param {string} itemId
   */
  async isGone(itemId) {
    try {
      await this.client.getTasks();
      return !await this.client.itemExists(itemId);
    } catch {
      return false;
    }
  }

  /**
   * Count a failed outcome check; stop tracking after a few attempts. Only
   * scheduled cycles count: task_finished and backfill checks can come
   * seconds apart, while ABS's file watcher hides new files for about 10 s.
   *
   * `hold`: ABS shows nothing to judge, so the book may have lost audio.
   * Giving up then blocks it until ABS shows its original length, which a
   * good result has too: the next scan lifts the block by itself.
   * @param {string} itemId
   * @param {object} pending
   * @param {'conversion' | 'metadata embed'} what
   * @param {{ hold?: boolean }} [options]
   */
  retryOutcomeCheck(itemId, pending, what, { hold = false } = {}) {
    if (!this.countChecks) return;
    pending.checkAttempts = (pending.checkAttempts || 0) + 1;
    if (pending.checkAttempts < MAX_OUTCOME_CHECKS) return;
    const expectedSec = pending.before && pending.before.durationSec;
    if (hold && expectedSec > 0) {
      this.failures.block(itemId, pending.title, expectedSec,
        `[${this.libraryLabel(pending.libraryId)}] Could not determine the ${what} outcome for "${pending.title}": Audiobookshelf shows no usable audio files. Check that its files are there`);
    } else {
      this.logFor(pending.libraryId)(`Warning: could not determine ${what} outcome for "${pending.title}", giving up`);
    }
    this.recordOutcome(itemId, 'unknown');
  }

  async processPending(tasks) {
    for (const [itemId, pending] of [...this.pending]) {
      // Resolved or being checked via task_finished since the snapshot was taken
      if (this.pending.get(itemId) !== pending || pending.resolving) continue;
      if (pending.embed) {
        // Queued embeds are not in the task list yet, so check the queue too
        if (!tasks.embedBusyItemIds.has(itemId)) await this.checkEmbedOutcome(itemId, pending);
        continue;
      }
      if (tasks.activeItemIds.has(itemId)) continue; // still running
      await this.checkEncodeOutcome(itemId, pending);
    }
  }

  /**
   * Judge a finished encode from the item's files.
   *
   * ABS writes the new m4b over the original file in place and does not
   * rescan the item afterwards, so its stored bitrate and size can still
   * describe the old file and make a good encode look failed. Asking for a
   * rescan first makes ABS re-probe files whose mtime/size changed. A rescan
   * error is not fatal (ABS can't rescan items stored directly in the
   * library root); the check then uses whatever ABS has.
   */
  async checkEncodeOutcome(itemId, pending) {
    // Two callers (the cycle and task_finished) can reach this; the flag is
    // set before the first await, so the second caller always sees it
    pending.resolving = true;
    try {
      await this.resolveEncodeOutcome(itemId, pending);
    } finally {
      pending.resolving = false;
    }
  }

  /**
   * Body of checkEncodeOutcome. A rescan that got no answer defers the
   * check: judging stale data would call a good encode failed and redo it.
   * A rescan ABS refused (500 for items in the library root) falls through to
   * its current data; if that shows no change, it says nothing about the
   * encode, so the check is repeated rather than counted as a failure.
   */
  async resolveEncodeOutcome(itemId, pending) {
    let rescanned = true;
    try {
      await this.client.scanItem(itemId);
      this.adminOk = true;
    } catch (error) {
      if (isNotFound(error) || isTransient(error)) {
        await this.outcomeCheckFailed(itemId, pending, 'conversion', 'rescan', error);
        return;
      }
      rescanned = false;
    }

    let details;
    try {
      details = await this.client.getItemDetails(itemId);
    } catch (error) {
      await this.outcomeCheckFailed(itemId, pending, 'conversion', 'fetch', error);
      return;
    }

    const files = details.files;
    if (files.length === 0) {
      this.logFor(pending.libraryId)(`Warning: "${pending.title}" shows no audio files, cannot determine conversion outcome yet`);
      this.retryOutcomeCheck(itemId, pending, 'conversion', { hold: true });
      return;
    }

    const { succeeded, bitrateMatched, lengthMatched } = media.evaluateEncodeOutcome(pending, files);
    if (succeeded ? lengthMatched === false : media.isDamaged(pending.before, files)) {
      this.recordWrongLength(itemId, pending, files);
      return;
    }
    if (!succeeded && !rescanned && !pending.reportedFailed && media.isUnchanged(pending.before, files)) {
      this.logFor(pending.libraryId)(`Audiobookshelf can't rescan "${pending.title}" and still shows its old file, cannot determine conversion outcome yet`);
      this.retryOutcomeCheck(itemId, pending, 'conversion');
      return;
    }
    if (succeeded) {
      const after = media.summarizeAudioFiles(files);
      const before = pending.before;
      const beforeText = before ? `${before.fileCount} file(s), ${before.codec || '?'} @ ${before.bitrate || '?'}` : 'unknown source';
      const finishedAt = this.now();
      const extras = [
        media.describeSizeChange(before && before.sizeBytes, after.sizeBytes),
        `took ${formatDuration(finishedAt.getTime() - Date.parse(pending.startedAt))}`,
      ].filter(Boolean);
      this.logFor(pending.libraryId)(`Conversion completed: ${pending.title} (${beforeText} -> ${after.codec || '?'} @ ${after.bitrate || '?'}), ${extras.join(', ')}`);
      if (bitrateMatched === false) {
        this.logFor(pending.libraryId)(`WARNING: "${pending.title}" was encoded at ${after.bitrate} but ${pending.requestedKbps}k was requested`);
      }
      const chaptersMatched = media.hasAllChapters(pending.chaptersBefore, files);
      if (chaptersMatched === false) this.reportLostChapters(itemId, pending, details);
      // The converted file is a new state; let the single-file scan look again
      this.scanCache.delete(SINGLE_FILE, itemId);
      this.failures.clear(itemId);
      this.writeConversionLog({
        type: 'encode',
        title: pending.title,
        itemId,
        startedAt: pending.startedAt,
        finishedAt: finishedAt.toISOString(),
        requestedBitrate: `${pending.requestedKbps}k`,
        bitrateMatched,
        lengthMatched,
        chaptersMatched,
        ...(pending.chaptersBefore == null ? {} : { chapters: { before: pending.chaptersBefore, after: files[0].chapterCount } }),
        before,
        after,
      });
      this.recordOutcome(itemId, 'converted', { beforeBytes: before && before.sizeBytes, afterBytes: after.sizeBytes });
    } else {
      // Not encoded after all: let the scan retry it (subject to the failure limit)
      this.scanCache.delete(ENCODED, itemId);
      this.recentFailures.add(itemId);
      if (pending.uncertain) {
        // The start request got no answer, so ABS may never have received it
        this.logFor(pending.libraryId)(`"${pending.title}" was not converted (the start request got no answer), it will be retried`);
      } else if (this.wasCutOff(itemId, pending, files)) {
        this.recordOutcome(itemId, 'interrupted');
        return;
      } else {
        this.failures.record(itemId, pending.title, pending.metadataKey);
      }
      this.recordOutcome(itemId, 'failed');
    }
  }

  /**
   * A finished encode has fewer chapters than the book had. The audio is
   * complete, so nothing is blocked or repeated; the message says how to get
   * them back. Logged, notified and counted in the batch summary.
   * @param {string} itemId
   * @param {object} pending
   * @param {{ chapterCount: number | null, files: Array<{ chapterCount: number | null }> }} details the item now
   */
  reportLostChapters(itemId, pending, details) {
    const [{ chapterCount }] = details.files;
    const help = details.chapterCount >= pending.chaptersBefore
      ? 'Audiobookshelf itself still has them: "Embed Metadata" in the book\'s tools writes them into the file'
      : `the original files may still be in Audiobookshelf's metadata folder, cache/items/${itemId}, until that cache is purged`;
    const message = `[${this.libraryLabel(pending.libraryId)}] "${pending.title}" was converted, but the new file has ${chapterCount} chapter(s) instead of ${pending.chaptersBefore}. The audio is complete; ${help}`;
    this.log(`WARNING: ${message}`);
    this.notify(message, 'warning');
    this.batch.lostChapters++;
  }

  /**
   * Whether work that came to nothing was cut off by a restart rather than
   * failed: ABS keeps its tasks in memory only. True when the files are
   * untouched, ABS reported no failure, and its live feed was down at some
   * point meanwhile. That can't tell a failure reported during the gap, or a
   * book that brings ABS down, so only a few per book pass
   * (MAX_INTERRUPTIONS), which are then noted.
   * @param {string} itemId
   * @param {object} pending
   * @param {Array<object>} files the item's files now
   */
  wasCutOff(itemId, pending, files) {
    return !!pending.unwatched && !pending.reportedFailed && media.isUnchanged(pending.before, files)
      && this.failures.interrupt(itemId, pending.title, pending.metadataKey);
  }

  /**
   * An encode or embed ended (or was cut off) with the book's length changed
   * (see media.isDamaged). The original was overwritten in place, so the
   * book is blocked at once: encoding what is left would hide the loss, pass
   * the next length check, and overwrite the originals ABS still has in its
   * cache. The `encoded` record stays, so the single-file scan doesn't pick
   * the file up either. Logged, notified and written to the conversion log.
   * @param {string} itemId
   * @param {object} pending
   * @param {Array<object>} files the item's files now
   */
  recordWrongLength(itemId, pending, files) {
    const before = pending.before;
    const after = media.summarizeAudioFiles(files);
    const describe = (s) => (before.durationSec && after.durationSec
      ? formatDuration(s.durationSec * 1000)
      : `${s.fileCount} file(s) of unknown length`);
    // Embeds run without ABS's backup option, so only encodes leave a copy
    const cached = pending.embed ? '' : ` (Audiobookshelf may still have it in its metadata folder, cache/items/${itemId}, until that cache is purged)`;
    this.failures.block(itemId, pending.title, after.durationSec ? before.durationSec : null,
      `[${this.libraryLabel(pending.libraryId)}] ${pending.embed ? 'Metadata embed' : 'Conversion'} of "${pending.title}" has the wrong length: `
      + `${describe(before)} before, ${describe(after)} after. Audiobookshelf replaced the original in place${cached}; restore it from a backup`);
    this.writeConversionLog({
      type: pending.embed ? 'embed-metadata' : 'encode',
      title: pending.title,
      itemId,
      startedAt: pending.startedAt,
      finishedAt: this.now().toISOString(),
      ...(pending.embed ? {} : { requestedBitrate: `${pending.requestedKbps}k` }),
      lengthMatched: false,
      before,
      after,
    });
    this.recordOutcome(itemId, 'wrongLength');
  }

  /**
   * Judge a finished metadata embed. Like checkEncodeOutcome, it can be
   * reached from both the cycle and task_finished; `resolving` makes the
   * second caller skip it.
   */
  async checkEmbedOutcome(itemId, pending) {
    pending.resolving = true;
    try {
      await this.resolveEmbedOutcome(itemId, pending);
    } finally {
      pending.resolving = false;
    }
  }

  // ABS doesn't re-read tags after embedding, so rescan the item first and
  // then compare against ABS again.
  async resolveEmbedOutcome(itemId, pending) {
    let details;
    let step = 'rescan';
    try {
      await this.client.scanItem(itemId);
      this.adminOk = true;
      step = 'fetch';
      details = await this.client.getItemDetails(itemId);
    } catch (error) {
      await this.outcomeCheckFailed(itemId, pending, 'metadata embed', step, error);
      return;
    }
    // A cut-off embed leaves a truncated file, and its temp copy beside it
    if (details.files.length > 0 && media.isDamaged(pending.before, details.files)) {
      this.recordWrongLength(itemId, pending, details.files);
      return;
    }
    if (details.files.length !== 1) {
      this.retryOutcomeCheck(itemId, pending, 'metadata embed', { hold: details.files.length === 0 });
      return;
    }

    const remaining = media.getMetadataDifferences(details.metadata, details.files[0].metaTags);
    if (remaining.length === 0) {
      this.logFor(pending.libraryId)(`Metadata embedded: ${pending.title} (updated: ${pending.differences.join(', ')})`);
      this.scanCache.set(SINGLE_FILE, itemId, details.updatedAt);
      this.failures.clear(itemId);
      this.writeConversionLog({
        type: 'embed-metadata',
        title: pending.title,
        itemId,
        startedAt: pending.startedAt,
        finishedAt: this.now().toISOString(),
        updatedFields: pending.differences,
      });
      this.recordOutcome(itemId, 'embedded');
    } else if (!pending.uncertain && this.wasCutOff(itemId, pending, details.files)) {
      this.recentFailures.add(itemId);
      this.recordOutcome(itemId, 'interrupted');
    } else {
      this.logFor(pending.libraryId)(`Metadata embed for "${pending.title}" did not apply, still differs in: ${remaining.join(', ')}`);
      if (!pending.uncertain) this.failures.record(itemId, pending.title, pending.metadataKey, 'Metadata embed');
      this.recordOutcome(itemId, 'failed');
    }
  }

  /**
   * Append one JSON line. If the file doesn't end in a newline (a write cut
   * off by a kill, or a `copytruncate` race), a newline goes first so the
   * torn line doesn't swallow this entry.
   */
  writeConversionLog(entry) {
    const path = this.config.conversionLogPath;
    if (!path) return;
    try {
      const prefix = endsWithoutNewline(path) ? '\n' : '';
      fs.appendFileSync(path, prefix + JSON.stringify(entry) + '\n', 'utf8');
    } catch (error) {
      this.log(`Warning: failed to write conversion log to ${path}: ${error.message}`);
    }
  }

  // ---------------------------------------------------------------- starting

  /**
   * Leading words of a start line.
   * @param {string} verb used when the start really happens
   */
  startVerb(verb) {
    return this.config.dryRun ? '[dry run] Would start' : verb;
  }

  /**
   * Target of an encode for log lines: "m4b @ 64k", "m4b @ 64k mono", or "m4b
   * (stream copy)" with CODEC=copy, where the bitrate is not applied.
   * @param {number} kbps
   * @param {Array<object>} files the item's files
   */
  describeTarget(kbps, files) {
    if (this.config.codec === 'copy') return 'm4b (stream copy)';
    return `m4b @ ${kbps}k${media.isMono(files) ? ' mono' : ''}`;
  }

  /**
   * Start an encode and track it.
   *
   * Write-ahead: the pending entry and the `encoded` record (book encoded at
   * `kbps`, so a stale ABS bitrate can't trigger a re-encode) are saved
   * *before* the request, marked `uncertain`. A kill at any later point
   * leaves a record that the next start judges. If the record can't be
   * saved, the encode is not started. See sendStart() for how the answer
   * is handled.
   * @returns {Promise<boolean>} whether the encode was (or may have been)
   *   started; either way it uses a slot
   */
  async startEncode(libraryId, item, kbps, { files, chapterCount }, singleFile) {
    if (this.config.dryRun) return true;
    const entry = {
      libraryId,
      title: item.title,
      metadataKey: item.metadataKey,
      startedAt: this.now().toISOString(),
      requestedKbps: kbps,
      codec: this.config.codec,
      before: media.summarizeAudioFiles(files),
      chaptersBefore: chapterCount,
      singleFile,
      uncertain: true,
    };
    const previousKbps = this.scanCache.get(ENCODED, item.id);
    this.scanCache.set(ENCODED, item.id, kbps);
    return this.sendStart(libraryId, item, entry, 'conversion', () => this.client.encodeM4b(item.id, kbps, this.config.codec, { mono: media.isMono(files) }), () => {
      if (previousKbps === undefined) this.scanCache.delete(ENCODED, item.id);
      else this.scanCache.set(ENCODED, item.id, previousKbps);
    });
  }

  /**
   * Start a metadata embed and track it, write-ahead like startEncode.
   * @param {Array<object>} files the item's files, for the length check afterwards
   * @returns {Promise<boolean>} whether the embed was (or may have been) queued
   */
  async startEmbed(libraryId, item, differences, files) {
    if (this.config.dryRun) return true;
    const entry = {
      libraryId,
      title: item.title,
      metadataKey: item.metadataKey,
      startedAt: this.now().toISOString(),
      embed: true,
      before: media.summarizeAudioFiles(files),
      differences,
      uncertain: true,
    };
    return this.sendStart(libraryId, item, entry, 'metadata embed', () => this.client.embedMetadata(item.id), () => {});
  }

  /**
   * Shared start logic: save the intent, send the request, then act on the
   * answer.
   * - 2xx: started; the entry stops being uncertain.
   * - 400 "already processing": ABS is busy with this item; tracked (still
   *   uncertain), not a failure.
   * - definite refusal (4xx, 500, 3xx, connection never opened): nothing
   *   started; the intent is dropped. A 4xx about the book counts as a
   *   failed attempt; one about access (401, 403, 429) ends the scan.
   * - no answer (timeout, reset, 502-504): ABS may have started it; tracked
   *   as uncertain and judged later without counting a failure if it didn't.
   * @param {string} libraryId
   * @param {{ title: string, metadataKey: string, id: string }} item
   * @param {object} entry pending entry, `uncertain: true`
   * @param {'conversion' | 'metadata embed'} what
   * @param {() => Promise<void>} send the start request
   * @param {() => void} undo reverts cache changes made for this start
   * @returns {Promise<boolean>} true unless the start certainly didn't happen
   */
  async sendStart(libraryId, item, entry, what, send, undo) {
    const log = this.logFor(libraryId);
    if (!this.trackPending(item.id, entry)) {
      this.untrackPending(item.id, entry);
      undo();
      log(`Not starting ${what} for "${item.title}": its record could not be saved to ${this.scanCache.path}, so a restart could repeat it`);
      return false;
    }
    try {
      await send();
    } catch (error) {
      if (isAlreadyRunning(error)) {
        log(`Audiobookshelf is already processing "${item.title}", waiting for it`);
        return true;
      }
      if (wasRefused(error)) {
        log(`Error starting ${what} for "${item.title}": ${describeError(error)}`);
        this.untrackPending(item.id, entry);
        undo();
        this.recentFailures.add(item.id);
        this.scanCache.flush();
        const kind = what === 'conversion' ? 'Starting conversion' : 'Starting metadata embed';
        if (isBookRejection(error)) this.failures.record(item.id, item.title, item.metadataKey, kind);
        this.noteAnswer(error, { admin: true });
        return false;
      }
      log(`No answer starting ${what} for "${item.title}" (${describeError(error)}); Audiobookshelf may have started it, its outcome will be checked`);
      this.noteAnswer(error);
      return true;
    }
    this.noteAnswer();
    this.adminOk = true;
    entry.uncertain = false;
    // task_finished can resolve the work before this answer arrives (a slow
    // proxy, a short embed); re-tracking it then would judge and log it twice
    if (this.pending.get(item.id) === entry) this.trackPending(item.id, entry);
    return true;
  }

  // ----------------------------------------------------------------- paging

  /**
   * Pages of a library's items, fetched lazily: breaking out of the
   * `for await` loop stops further requests. Ends after the last page, on a
   * fetch error (logged; the next cycle retries) or after MAX_PAGES. Scan
   * results are saved after each page, so a killed cycle keeps them.
   * @param {string} libraryId
   * @param {'single' | 'multi'} tracks
   * @param {(msg: string) => void} log
   * @returns {AsyncGenerator<{ page: number, items: Array<object> }>}
   */
  async *libraryPages(libraryId, tracks, log) {
    for (let page = 0; page < MAX_PAGES; page++) {
      let result;
      try {
        result = await this.client.listItems(libraryId, tracks, page);
      } catch (error) {
        log(`Error fetching ${tracks}-file items: ${describeError(error)}`);
        this.noteOutage(error);
        return;
      }
      yield { page, items: result.items };
      this.scanCache.flush();
      if (!result.hasMore) return;
    }
    log(`Warning: stopped after ${MAX_PAGES} pages of ${tracks}-file items; is Audiobookshelf ignoring the page parameter?`);
  }

  // ------------------------------------------------------------------ prune

  /**
   * Every item ID and path in a library, or null if the listing could not be
   * completed (an error, the page backstop, or the library changing while
   * it was paged): a partial list must never make books look deleted.
   *
   * Pages are offsets, so a book deleted mid-listing shifts a live book onto
   * a page already read. When ABS reports a total, every page must report
   * the same one and the IDs must cover it.
   * @param {string} libraryId
   * @param {(msg: string) => void} log
   * @param {string} purpose for the log lines
   * @returns {Promise<{ ids: string[], paths: Set<string> } | null>}
   */
  async listAllItems(libraryId, log, purpose) {
    const ids = new Set();
    const paths = new Set();
    let total;
    for (let page = 0; page < MAX_PAGES; page++) {
      let result;
      try {
        result = await this.client.listItemIds(libraryId, page);
      } catch (error) {
        log(`Warning: could not list the library to ${purpose} (${describeError(error)}), trying next cycle`);
        return null;
      }
      const pageTotal = typeof result.total === 'number' ? result.total : null;
      if (page === 0) total = pageTotal;
      else if (pageTotal !== total) {
        log(`Library changed while listing it to ${purpose}, trying next cycle`);
        return null;
      }
      for (const id of result.ids) ids.add(id);
      for (const path of result.paths || []) paths.add(path);
      if (!result.hasMore) {
        if (total != null && ids.size < total) {
          log(`Listed ${ids.size} of ${total} books to ${purpose}, trying next cycle`);
          return null;
        }
        return { ids: [...ids], paths };
      }
    }
    log(`Warning: stopped after ${MAX_PAGES} pages listing the library to ${purpose}; is Audiobookshelf ignoring the page parameter?`);
    return null;
  }

  /**
   * PRUNE_DELETED: forget cache and failure entries for books deleted from
   * ABS. Runs at the end of every cycle (a few list requests); skipped
   * whenever the full listing couldn't be read, when it came back empty (more
   * likely a glitch than a library with no books), and for books with work in
   * flight, whose outcome checks clean up after themselves. Entries for books
   * ABS only marks as missing stay: those books are still listed.
   *
   * Not being listed isn't proof: the library may have been taken out of
   * LIBRARY_ID, and forgetting a book blocked for lost audio would convert
   * what is left once the library is back. So ABS is asked about each such
   * book, up to MAX_PRUNE_LOOKUPS per cycle, and only a 404 forgets it.
   * @returns {Promise<number>} books forgotten
   */
  async pruneDeleted() {
    if (!this.config.pruneDeleted) return 0;
    const live = new Set();
    for (const libraryId of this.bookLibraryIds) {
      const listed = await this.listAllItems(libraryId, this.logFor(libraryId), 'prune deleted books');
      if (!listed) return 0;
      for (const id of listed.ids) live.add(id);
    }
    if (live.size === 0) return 0;

    const known = new Set([...this.failures.entries.keys()]);
    for (const ns of PRUNABLE) for (const [id] of this.scanCache.entries(ns)) known.add(id);
    const unlisted = [...known].filter((id) => !live.has(id) && !this.pending.has(id) && !this.keptUnlisted.has(id));
    let pruned = 0;
    for (const id of unlisted.slice(0, MAX_PRUNE_LOOKUPS)) {
      if (this.stopping) break;
      try {
        if (await this.client.itemExists(id)) {
          this.keptUnlisted.add(id);
          continue;
        }
      } catch (error) {
        this.log(`Warning: could not look up a book to prune (${describeError(error)}), trying next cycle`);
        break;
      }
      for (const ns of PRUNABLE) this.scanCache.delete(ns, id);
      this.failures.clear(id);
      pruned++;
    }
    return pruned;
  }

  // ------------------------------------------------- files ABS would overwrite

  /**
   * Whether encoding this book would make ABS overwrite a file that isn't
   * part of it. ABS renames the finished m4b into place without looking:
   * a file of that name the encode leaves out (excluded in ABS, say), or for
   * a file in the library root another book, would be gone without a backup.
   * Logged once per version.
   * @param {string} libraryId
   * @param {{ id: string, title: string, isFile: boolean, updatedAt: number | string | null }} item
   * @param {{ files: Array<{ path: string | null }>, targetPath?: string | null, overwrites?: string | null }} details
   * @param {(msg: string) => void} log
   * @returns {Promise<boolean>} also true when the library couldn't be listed
   */
  async wouldOverwrite(libraryId, item, details, log) {
    const { targetPath } = details;
    let victim = details.overwrites || null;
    if (!victim && item.isFile && targetPath && !details.files.some((f) => f.path === targetPath)) {
      if (!this.libraryPaths.has(libraryId)) {
        this.libraryPaths.set(libraryId, await this.listAllItems(libraryId, log, 'check for files an encode would overwrite'));
      }
      const listed = this.libraryPaths.get(libraryId);
      if (!listed) return true;
      if (listed.paths.has(targetPath)) victim = targetPath;
    }
    if (!victim) return false;
    this.noteSkipOnce({ id: `overwrite:${item.id}`, updatedAt: item.updatedAt }, 'overwrite',
      () => log(`WARNING: not converting "${item.title}": Audiobookshelf would overwrite ${victim}, which is not part of this conversion; rename or remove that file`));
    return true;
  }

  // -------------------------------------------------------------- multi-file

  /**
   * Merge multi-file books into m4b, paging through each library until the
   * slots are used up.
   * @returns {Promise<number>} conversions started
   */
  async processMultiFile(slots, tasks, backfill = false) {
    let started = 0;

    for (const libraryId of this.bookLibraryIds) {
      const log = this.logFor(libraryId);
      let busy = 0;
      let blocked = 0;
      for await (const { items } of this.libraryPages(libraryId, 'multi', log)) {

        for (const item of items) {
          if (slots <= 0 || this.shouldStop()) break;
          if (this.isExcluded(item)) {
            this.noteSkipOnce(item, 'excluded', () => log(`Skipping (EXCLUDE_TAG): ${item.title}`));
            continue;
          }
          if (this.isHeld(item, log, 'Skipping') || this.isUnavailable(item, log, 'Skipping')) continue;
          if (this.scanCache.isCurrent(SKIPPED_M4B, item.id, item.updatedAt)) {
            this.cachedSkips.push(item.title);
            continue;
          }
          if (this.isBusy(item.id, tasks)) { busy++; continue; }
          if (await this.isStillDamaged(item, log)) { blocked++; continue; }
          if (this.failures.isBlocked(item.id, item.metadataKey, item.title)) { blocked++; continue; }
          if (backfill && this.recentFailures.has(item.id)) continue;

          const details = await this.fetchForScan(item, log);
          if (!details) continue;
          const files = details.files;

          if (files.length < 2) {
            // ABS lists by all files, including ones excluded in ABS
            log(`Skipping: ${item.title} — fewer than two audio files are included, nothing to merge`);
            this.scanCache.set(SKIPPED_M4B, item.id, item.updatedAt);
            continue;
          }

          if (this.config.doNotMergeM4b && files.some((f) => media.isM4bPath(f.path))) {
            log(`Skipping (contains an m4b file): ${item.title} (${files.length} files, ${media.describeTotalSize(files) || 'size unknown'})`);
            this.scanCache.set(SKIPPED_M4B, item.id, item.updatedAt);
            continue;
          }

          if (await this.wouldOverwrite(libraryId, item, details, log)) continue;

          const sourceKbps = media.sourceKbpsOf(files);
          const kbps = media.multiFileBitrate(this.config, sourceKbps);
          const totalSize = media.describeTotalSize(files) || 'size unknown';
          log(`${this.startVerb('Starting')} conversion${this.failures.attemptLabel(item.id)}: ${item.title} (${files.length} files, ${totalSize}, source ${sourceKbps ? sourceKbps + 'k' : 'unknown'} -> ${this.describeTarget(kbps, files)})`);
          if (await this.startEncode(libraryId, item, kbps, details, false)) {
            slots--;
            started++;
          }
        }

        if (slots <= 0 || this.shouldStop()) break;
      }
      if (busy > 0 && !backfill) log(`Skipped ${busy} multi-file book(s) already converting or awaiting outcome`);
      if (blocked > 0 && !backfill) log(`Skipped ${blocked} multi-file book(s) with too many failures or a changed length (see the earlier warnings)`);
      if (slots <= 0 || this.shouldStop()) break;
    }
    return started;
  }

  // ------------------------------------------------------------- single-file

  /**
   * Single-file books: CONVERT_SINGLE_FILES re-encodes books more than 10%
   * above target, CONVERT_NON_M4B converts non-m4b books, EMBED_METADATA
   * embeds ABS metadata where tags differ. Conversions use leftover slots;
   * embeds are limited by MAX_PENDING_EMBEDS. Expanded item fetches are
   * capped per cycle by SINGLE_FILE_CHECK_BUDGET.
   * @returns {Promise<{ started: number, embedsStarted: number }>}
   */
  async processSingleFile(slots, tasks, backfill = false) {
    const { config } = this;
    let budget = config.singleFileCheckBudget;
    let totalStarted = 0;
    let totalEmbedsStarted = 0;
    let embedsInFlight = [...this.pending.values()].filter((p) => p.embed).length;
    const canEmbed = () => config.embedMetadata && (config.dryRun || embedsInFlight < config.maxPendingEmbeds);
    const hasCapacity = () => !this.shouldStop() && budget > 0 && (slots > 0 || canEmbed());

    for (const libraryId of this.bookLibraryIds) {
      if (!hasCapacity()) break;
      const log = this.logFor(libraryId);
      let started = 0;
      let embedsStarted = 0;
      let checked = 0;
      for await (const { items } of this.libraryPages(libraryId, 'single', log)) {
        for (const item of items) {
          if (!hasCapacity()) break;
          // Not cached: removing the tag makes the book eligible at once
          if (this.isExcluded(item)) {
            this.noteSkipOnce(item, 'excluded', () => log(`Single-file skip: ${item.title} — EXCLUDE_TAG`));
            continue;
          }
          if (this.isHeld(item, log, 'Single-file skip') || this.isUnavailable(item, log, 'Single-file skip')) continue;
          if (this.scanCache.isCurrent(SINGLE_FILE, item.id, item.updatedAt)) {
            this.cachedSkips.push(item.title);
            continue;
          }
          if (this.isBusy(item.id, tasks)) continue;
          if (backfill && this.recentFailures.has(item.id)) continue;
          if (await this.isStillDamaged(item, log) || this.failures.isBlocked(item.id, item.metadataKey, item.title)) {
            // Not cached: clearing the failure entry (or raising the limit)
            // must make the book eligible again, as for multi-file books.
            // The check is in memory and costs no budget; log once per version
            this.noteSkipOnce(item, 'blocked', () => log(`Single-file skip: ${item.title} — ${this.failures.expectedLength(item.id) ? 'blocked, its length changed (see the earlier warning)' : 'too many failed attempts'}`));
            continue;
          }
          this.skipNoted.delete(item.id);

          budget--;
          checked++;
          const details = await this.fetchForScan(item, log);
          if (!details) continue;
          const files = details.files;
          if (files.length !== 1) {
            log(`Single-file skip: ${item.title} — item no longer has exactly one audio file`);
            this.scanCache.set(SINGLE_FILE, item.id, item.updatedAt);
            continue;
          }

          const file = files[0];
          const codec = file.codec || 'unknown codec';
          const sourceText = describeSourceBitrate(file);
          const encodedKbps = this.scanCache.get(ENCODED, item.id);
          const decision = media.singleFileDecision(config, file, encodedKbps);
          if (decision.encodedRecordStale) {
            // The encoder only writes m4b, so this file was never replaced
            log(`Ignoring the record that "${item.title}" was encoded at ${encodedKbps}k: it is still ${file.path}, so that encode never landed`);
            this.scanCache.delete(ENCODED, item.id);
          }

          if (decision.convert) {
            if (slots <= 0) continue; // no free slot, pick it up next cycle
            if (await this.wouldOverwrite(libraryId, item, details, log)) continue;
            const kbps = media.singleFileBitrate(config, file.bitrateKbps);
            const totalSize = media.describeTotalSize(files) || 'size unknown';
            log(`${this.startVerb('Starting')} single-file conversion${this.failures.attemptLabel(item.id)}: ${item.title} (${codec} @ ${sourceText}, ${totalSize} -> ${this.describeTarget(kbps, files)})`);
            if (await this.startEncode(libraryId, item, kbps, details, true)) {
              slots--;
              started++;
            }
            continue;
          }

          const differences = config.embedMetadata ? media.getMetadataDifferences(details.metadata, file.metaTags) : [];
          if (differences.length > 0) {
            if (item.isFile) {
              // ABS can't rescan items stored directly in the library folder,
              // so the embed could never be verified
              log(`Single-file skip: ${item.title} — metadata differs (${differences.join(', ')}) but the file is not in its own folder, so the embed can't be verified`);
              this.scanCache.set(SINGLE_FILE, item.id, item.updatedAt);
              continue;
            }
            if (!canEmbed()) continue; // embed queue full, pick it up next cycle
            log(`${this.startVerb('Starting')} metadata embed${this.failures.attemptLabel(item.id)}: ${item.title} (differs in: ${differences.join(', ')})`);
            if (await this.startEmbed(libraryId, item, differences, files)) {
              embedsInFlight++;
              embedsStarted++;
            }
            continue;
          }

          const reasons = ['single audio file'];
          if (decision.alreadyEncoded) reasons.push(`already encoded at ${this.scanCache.get(ENCODED, item.id)}k by this converter`);
          if (config.convertNonM4b && decision.isM4b) reasons.push('already m4b');
          if (config.convertSingleFiles && decision.targetKbps) {
            if (!file.bitrateKbps) reasons.push('bitrate unknown');
            else if (!decision.aboveTarget) reasons.push(`within target ${decision.targetKbps}k (+10% tolerance)`);
          }
          if (config.embedMetadata) reasons.push('embedded tags match Audiobookshelf');
          log(`Single-file skip: ${item.title} (${codec} @ ${sourceText}) — ${reasons.join(', ')}, nothing to do`);
          this.scanCache.set(SINGLE_FILE, item.id, item.updatedAt);
        }

        if (!hasCapacity()) break;
      }

      // Books checked in earlier cycles are cached, so a quiet cycle after the
      // initial scan is expected
      if (!config.dryRun && (checked > 0 || started > 0 || embedsStarted > 0)) {
        const embedText = config.embedMetadata ? `, ${embedsStarted} metadata embed(s)` : '';
        log(`Single-file scan: checked ${checked} book(s) this cycle, started ${started} conversion(s)${embedText}`);
      }
      totalStarted += started;
      totalEmbedsStarted += embedsStarted;
    }
    return { started: totalStarted, embedsStarted: totalEmbedsStarted };
  }
}

/**
 * Fields every restored pending entry needs.
 * @param {unknown} entry
 */
function hasPendingBasics(entry) {
  return !!entry && typeof entry === 'object'
    && typeof entry.title === 'string'
    && typeof entry.libraryId === 'string'
    && typeof entry.startedAt === 'string' && Number.isFinite(Date.parse(entry.startedAt));
}

/**
 * Whether a pending encode read back from the scan cache has the fields the
 * outcome check needs.
 * @param {unknown} entry
 */
function isRestorablePending(entry) {
  return hasPendingBasics(entry) && !entry.embed
    && typeof entry.requestedKbps === 'number' && entry.requestedKbps > 0;
}

/**
 * Whether a pending embed read back from the scan cache is usable.
 * @param {unknown} entry
 */
function isRestorableEmbed(entry) {
  return hasPendingBasics(entry) && entry.embed === true
    && Array.isArray(entry.differences) && entry.differences.every((d) => typeof d === 'string');
}

/**
 * Copy of a pending entry without the fields that only make sense in this
 * process, for the scan cache. Always a fresh object (ScanCache.set
 * compares by identity).
 * @param {object} entry
 */
function persistablePending(entry) {
  const copy = { ...entry };
  for (const field of TRANSIENT_PENDING_FIELDS) delete copy[field];
  return copy;
}

/**
 * True if the file exists, is not empty, and its last byte isn't a newline.
 * @param {string} path
 */
function endsWithoutNewline(path) {
  let fd;
  try {
    fd = fs.openSync(path, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  try {
    const { size } = fs.fstatSync(fd);
    if (size === 0) return false;
    const last = Buffer.alloc(1);
    fs.readSync(fd, last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } finally {
    fs.closeSync(fd);
  }
}

/** Fresh per-batch outcome tally; sizesComplete turns false if any conversion lacked sizes */
function emptyBatch() {
  return { converted: 0, embedded: 0, failed: 0, interrupted: 0, unknown: 0, wrongLength: 0, lostChapters: 0, beforeBytes: 0, afterBytes: 0, sizesComplete: true };
}

/**
 * Source bitrate for log lines, noting when Audiobookshelf's stored value
 * disagrees with the size-based figure by more than 10%.
 * @param {{ bitrateKbps: number | null, reportedKbps?: number | null }} file
 * @returns {string}
 */
function describeSourceBitrate(file) {
  if (!file.bitrateKbps) return 'unknown';
  const { bitrateKbps, reportedKbps } = file;
  if (reportedKbps && reportedKbps > bitrateKbps * media.SINGLE_FILE_TOLERANCE) {
    return `${bitrateKbps}k (Audiobookshelf reports ${reportedKbps}k)`;
  }
  return `${bitrateKbps}k`;
}

module.exports = { Converter, MAX_OUTCOME_CHECKS, MAX_PAGES, describeSourceBitrate, progressBar };
