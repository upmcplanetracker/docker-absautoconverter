'use strict';

const cron = require('node-cron');
const { loadConfig, describeConfig, ConfigError } = require('./src/config');
const { AbsClient } = require('./src/abs-client');
const { FailureTracker } = require('./src/failures');
const { ScanCache, scanFingerprint } = require('./src/scan-cache');
const { ProgressFeed } = require('./src/progress-feed');
const { CycleRetry } = require('./src/cycle-retry');
const { MonthlyReport } = require('./src/monthly-report');
const { OutageAlert, ALERT_AFTER_MS } = require('./src/outage-alert');
const { InstanceLock, acquireLocks, REFRESH_MS } = require('./src/instance-lock');
const { Converter } = require('./src/converter');
const { createNotifier } = require('./src/notify');
const { log, msSinceLastLog, heartbeatMessage, formatTimestamp, formatDuration, describeError } = require('./src/log');
const { saveJsonAtomic, assertWritable, PersistError } = require('./src/persist');

const HEARTBEAT_INTERVAL_MS = 30 * 1000;
const SHUTDOWN_GRACE_MS = 20 * 1000;
/** runCycle() reason for the NEW_BOOK_HOLD_MINUTES timer */
const HOLD_ENDED = 'hold ended';
/** runCycle() reason for an ENCODE_HOURS range opening */
const HOURS_OPENED = 'encode hours opened';
/** runCycle() reasons that run only part of a cycle → Converter.runCycle() options */
const PARTIAL_CYCLES = {
  backfill: { backfill: true },
  // Judge work started before a restart or an outage, start nothing
  resume: { outcomesOnly: true },
};
/**
 * Waits before looking again at an outcome that couldn't be judged when ABS
 * reported the task finished. ABS's file watcher hides a just-written file
 * from rescans for about 10 s; without this the book waits for the next cycle.
 */
const RECHECK_DELAYS_MS = [15 * 1000, 60 * 1000];
/** Longest delay Node timers accept; a longer one fires at once */
const MAX_TIMER_MS = 2 ** 31 - 1;

let config;
try {
  const loaded = loadConfig(process.env);
  config = loaded.config;
  describeConfig(config).forEach(log);
  loaded.warnings.forEach((w) => log(`Warning: ${w}`));
} catch (error) {
  if (error instanceof ConfigError) {
    error.message.split('\n').forEach(log);
    process.exit(1);
  }
  throw error;
}

/**
 * Refuse to start rather than run without the state the settings ask for:
 * an unwritable /data, or a state file that exists but can't be read, would
 * otherwise mean silently redoing work after the next restart.
 * @param {() => void} step
 */
function orExit(step) {
  try {
    step();
  } catch (error) {
    if (!(error instanceof PersistError)) throw error;
    log(`ERROR: ${error.message}`);
    process.exit(1);
  }
}

orExit(() => {
  for (const [name, path] of [
    ['FAILURE_PERSIST_PATH', config.failurePersistPath],
    ['SCAN_CACHE_PATH', config.scanCachePath],
    ['CONVERSION_LOG_PATH', config.conversionLogPath],
    ['HEALTH_FILE', config.healthFile],
  ]) {
    if (path) assertWritable(path, name);
  }
});

// Early: with none installed, SIGTERM does nothing to PID 1. One that arrives
// while startup waits for a lock is handled as soon as startup is through
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

/** One per state file; a dry run writes none, so it may run beside the real one */
const locks = config.dryRun ? [] : [config.failurePersistPath, config.scanCachePath].filter(Boolean)
  .map((path) => new InstanceLock(path, { log }));
process.on('exit', () => locks.forEach((lock) => lock.release()));
orExit(() => acquireLocks(locks, { log }));
if (locks.length > 0) {
  setInterval(() => {
    if (locks.map((lock) => lock.refresh()).every(Boolean)) return;
    log('ERROR: another instance has taken over the state files while this one was suspended, stopping without saving');
    process.exit(1);
  }, REFRESH_MS);
}

const notify = createNotifier(config, log);
const failures = new FailureTracker({ path: config.failurePersistPath, maxFailures: config.maxConversionFailures, log, readOnly: config.dryRun, onBlocked: (msg) => notify(msg, 'failure') });
orExit(() => failures.load());
const scanCache = new ScanCache({ path: config.scanCachePath, fingerprint: scanFingerprint(config), log, readOnly: config.dryRun });
orExit(() => scanCache.load());
const converter = new Converter({ config, client: new AbsClient(config), failures, scanCache, log, notify });
const monthlyReport = new MonthlyReport({
  path: config.monthlyReport && !config.dryRun ? config.conversionLogPath : null,
  append: (entry) => converter.writeConversionLog(entry),
  log,
  notify,
});

// BACKFILL_SLOTS relies on the same feed's task_finished events
const progressFeed = config.logProgress || config.backfillSlots
  ? new ProgressFeed({
    domain: config.domain,
    token: config.token,
    log,
    onProgress: (itemId, pct) => {
      if (config.logProgress) converter.reportProgress(itemId, pct);
    },
    // Resolve a finished encode or embed right away so its completion line
    // isn't deferred to the next cron cycle; after the batch summary, say
    // when the next cycle runs
    onFinished: (itemId, finishedTask) => resolveFinished(itemId, finishedTask),
    // Finished events were missed, or ABS restarted and its encodes are gone
    onReconnected: () => {
      clearTimeout(outageCheck);
      alert.unsuspect();
      // With an alert open, a cycle must confirm that ABS is back
      if (!retry.runNow() && !resumePending() && alert.open) runCycle('resume');
    },
    onOutage: () => {
      converter.markUnwatched();
      alert.suspect();
      // The next cycle may be hours away: ask ABS itself by then
      clearTimeout(outageCheck);
      outageCheck = setTimeout(() => runCycle('resume'), ALERT_AFTER_MS + 1000);
    },
    // Is it the token, or only the feed?
    onRefused: () => runCycle('resume'),
  })
  : null;
/** Repeats a cycle that ABS didn't answer */
const retry = new CycleRetry({ run: runCycle });
/** Reports a refused token or a silent ABS, once per outage */
const alert = new OutageAlert({
  notify,
  log,
  // A refused feed has stopped for good; a token enabled again revives it
  onRecovered: () => { if (progressFeed && progressFeed.stopped && !shuttingDown) progressFeed.start(); },
});
/** Timer that has ABS checked when the live feed stays down */
let outageCheck = null;

/**
 * Judge a finished task, refill its slot (BACKFILL_SLOTS), and look again
 * shortly (RECHECK_DELAYS_MS) if ABS couldn't show the result yet.
 * @param {string} itemId
 * @param {object} finishedTask task JSON from ABS
 * @param {number} [attempt] rechecks done so far
 */
function resolveFinished(itemId, finishedTask, attempt = 0) {
  if (shuttingDown) return;
  const entry = converter.pending.get(itemId);
  const backfill = config.backfillSlots && converter.isPendingEncode(itemId);
  converter.handleTaskFinished(itemId, finishedTask, { deferSummary: backfill })
    .then((batchDone) => {
      if (entry && converter.pending.get(itemId) === entry && attempt < RECHECK_DELAYS_MS.length) {
        setTimeout(() => {
          // Already judged by a cycle (and perhaps started again) meanwhile
          if (converter.pending.get(itemId) !== entry) return;
          // The failure itself has been logged; only the outcome is open
          resolveFinished(itemId, { action: finishedTask.action }, attempt + 1);
        }, RECHECK_DELAYS_MS[attempt]);
      }
      if (backfill) runCycle('backfill');
      else if (batchDone) logNextRun();
    })
    .catch((error) => log(`Error checking finished task for item ${itemId}: ${describeError(error)}`));
}

/** Start time of the running cycle, or null when idle. */
let cycleStartedAt = null;
/** monotonicMs() when the running cycle started, or null when idle. */
let cycleStartedMono = null;
/** Promise of the running cycle, so shutdown can wait for it. */
let currentCycle = null;
let shuttingDown = false;
/** Partial cycle (PARTIAL_CYCLES) that came due while a cycle was running; run once it ends */
let partialWanted = null;
/** Reason of a one-off run (hold ended, hours opened) that came due while a cycle was running; run once it ends */
let queuedReason = null;
/** One-shot timer for the earliest hold end, and that end (ms) */
let holdTimer = null;
let holdTimerAt = null;

/**
 * Run one cycle unless one is already running (single-flight), so a slow
 * cycle can never overlap the next scheduled one and start duplicate encodes.
 * @param {string} reason
 */
function runCycle(reason) {
  if (shuttingDown) return Promise.resolve();
  const partial = PARTIAL_CYCLES[reason] ? reason : null;
  if (currentCycle) {
    if (partial) {
      // A backfill judges outcomes too
      if (partialWanted !== 'backfill') partialWanted = partial;
      return currentCycle;
    }
    // Neither comes round again soon: skipping one could cost a whole night's hours
    if (reason === HOLD_ENDED || reason === HOURS_OPENED) {
      queuedReason = reason;
      return currentCycle;
    }
    log(`Previous cycle still running (started ${cycleStartedAt.toISOString()}), skipping ${reason} run`);
    return currentCycle;
  }
  cycleStartedAt = new Date();
  cycleStartedMono = monotonicMs();
  currentCycle = converter.runCycle(PARTIAL_CYCLES[reason])
    .then((batchDone) => {
      if (shuttingDown) return;
      monthlyReport.run();
      scheduleHoldEnd();
      alert.update(converter.outage, converter.adminOk);
      if (converter.incomplete) {
        const waitMs = retry.incomplete(partial);
        if (waitMs !== null) log(`Trying again in ${formatDuration(waitMs)}`);
      } else {
        retry.complete(partial);
      }
      if (!partial || batchDone) logNextRun();
    })
    .catch((error) => log(`Unhandled error in conversion cycle: ${describeError(error)}`))
    .finally(() => {
      cycleStartedAt = null;
      cycleStartedMono = null;
      currentCycle = null;
      writeHeartbeat();
      // A full cycle covers a wanted partial one
      const next = queuedReason || partialWanted;
      queuedReason = null;
      partialWanted = null;
      if (next) runCycle(next);
    });
  return currentCycle;
}

/**
 * Judge work that was in flight before a restart or an outage now, not at
 * the next scheduled run, which can be hours away. With BACKFILL_SLOTS its
 * finished event would also have refilled the slots, so do that too.
 * @returns {boolean} whether there was any
 */
function resumePending() {
  if (config.dryRun || converter.pending.size === 0) return false;
  runCycle(config.backfillSlots ? 'backfill' : 'resume');
  return true;
}

/**
 * NEW_BOOK_HOLD_MINUTES: run a cycle when the earliest hold seen ends, so a
 * sparse CRON_SETTING doesn't stretch the hold. The timer only ever moves
 * earlier: a cycle that stopped before reaching a held book (slots full)
 * reports no hold, which must not cancel one already set.
 */
function scheduleHoldEnd() {
  const end = converter.nextHoldEnd;
  if (shuttingDown || end === null) return;
  if (holdTimer && holdTimerAt <= end) return;
  clearTimeout(holdTimer);
  holdTimerAt = end;
  // A second past the end, so the book is no longer held when the cycle looks
  holdTimer = setTimeout(() => {
    holdTimer = null;
    holdTimerAt = null;
    runCycle(HOLD_ENDED);
  }, Math.min(Math.max(end - Date.now(), 0) + 1000, MAX_TIMER_MS));
}

/**
 * CLOCK_MONOTONIC in ms. It is system-wide on Linux, so healthcheck.js (a
 * separate process in the same container) can compare against it, and NTP
 * steps of the wall clock don't move it.
 */
function monotonicMs() {
  return Number(process.hrtime.bigint() / 1000000n);
}

/**
 * Heartbeat for healthcheck.js: proves the event loop is alive and exposes
 * how long the current cycle has been running. Written atomically (temp file
 * + rename), so the health check never reads a half-written file; not
 * fsynced, since it lives on tmpfs and is rewritten every 30 s. `mono` and
 * `cycleStartedMono` are monotonic; `ts`/`cycleStartedAt` are wall-clock,
 * for humans and older health checks.
 */
function writeHeartbeat() {
  saveJsonAtomic(config.healthFile, {
    ts: Date.now(),
    mono: monotonicMs(),
    cycleStartedAt: cycleStartedAt ? cycleStartedAt.getTime() : null,
    cycleStartedMono,
    maxCycleMs: config.healthMaxCycleMinutes * 60 * 1000,
  }, log, 'health file', { durable: false });
}

writeHeartbeat();
const heartbeat = setInterval(() => {
  writeHeartbeat();
  logQuietHeartbeat();
}, HEARTBEAT_INTERVAL_MS);

const task = cron.schedule(config.cronSetting, () => runCycle('scheduled'), { name: 'abs-autoconverter', noOverlap: true });
// ENCODE_HOURS: also run a cycle as each range opens, so the window isn't
// wasted when no CRON_SETTING time falls inside it
const windowTasks = config.encodeHours
  ? config.encodeHours.openingHours().map((hour) => cron.schedule(`0 ${hour} * * *`, () => runCycle(HOURS_OPENED), { name: `abs-autoconverter-hours-${hour}`, noOverlap: true }))
  : [];
log('Scheduler started');

/**
 * Earliest of the schedule, any ENCODE_HOURS opening, a hold ending and a retry.
 * @returns {Date | null}
 */
function nextRunAt() {
  return [...[task, ...windowTasks].map((t) => t.getNextRun()), holdTimerAt ? new Date(holdTimerAt + 1000) : null, retry.at ? new Date(retry.at) : null].filter(Boolean)
    .reduce((earliest, d) => (!earliest || d < earliest ? d : earliest), null);
}

/** Log when the next scheduled cycle runs (local time, same format as log lines). */
function logNextRun() {
  if (shuttingDown) return;
  const next = nextRunAt();
  if (next) log(`Next run: ${formatTimestamp(next)}`);
}

/** Show the container is alive after LOG_HEARTBEAT_MINUTES without log output (0 = off). */
function logQuietHeartbeat() {
  const quietMs = config.logHeartbeatMinutes * 60 * 1000;
  if (shuttingDown || quietMs === 0 || msSinceLastLog() < quietMs) return;
  const runningMs = cycleStartedMono === null ? null : monotonicMs() - cycleStartedMono;
  log(heartbeatMessage({ now: new Date(), next: nextRunAt(), runningMs }));
}
if (progressFeed) progressFeed.start();
if (config.runOnStart) runCycle('startup');
else resumePending();

/**
 * Stop scheduling and starting work, give a running cycle and unsent
 * notifications a short grace period, then exit.
 * Starts and outcomes are already saved as they happen (with SCAN_CACHE_PATH
 * set); the scan cache and any failure count whose save failed are flushed
 * here in case the cycle was cut short.
 * @param {string} signal
 */
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  converter.stopping = true;
  log(`${signal} received, shutting down`);
  task.stop();
  for (const windowTask of windowTasks) windowTask.stop();
  clearTimeout(holdTimer);
  retry.stop();
  clearTimeout(outageCheck);
  clearInterval(heartbeat);
  if (progressFeed) progressFeed.stop();
  const timeout = new Promise((resolve) => setTimeout(resolve, SHUTDOWN_GRACE_MS));
  // The cycle first: it may still send a notification as it ends
  await Promise.race([Promise.resolve(currentCycle).then(() => notify.idle()), timeout]);
  scanCache.flush();
  failures.flush();
  process.exit(0);
}
