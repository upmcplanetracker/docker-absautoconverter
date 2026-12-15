'use strict';

const cron = require('node-cron');
const { loadConfig, describeConfig, ConfigError } = require('./src/config');
const { AbsClient } = require('./src/abs-client');
const { FailureTracker } = require('./src/failures');
const { ScanCache, scanFingerprint } = require('./src/scan-cache');
const { ProgressFeed } = require('./src/progress-feed');
const { Converter } = require('./src/converter');
const { createNotifier } = require('./src/notify');
const { log, msSinceLastLog, heartbeatMessage, formatTimestamp, describeError } = require('./src/log');
const { saveJsonAtomic, assertWritable, PersistError } = require('./src/persist');

const HEARTBEAT_INTERVAL_MS = 30 * 1000;
const SHUTDOWN_GRACE_MS = 20 * 1000;
/** A heartbeat line is logged after this long with no other log output */
const QUIET_LOG_MS = 60 * 60 * 1000;
/** runCycle() reason for the NEW_BOOK_HOLD_MINUTES timer */
const HOLD_ENDED = 'hold ended';

let config;
try {
  const loaded = loadConfig(process.env);
  config = loaded.config;
  describeConfig(config).forEach(log);
  loaded.warnings.forEach((w) => log(`Warning: ${w}`));
} catch (error) {
  if (error instanceof ConfigError) {
    log(error.message);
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

const notify = createNotifier(config, log);
const failures = new FailureTracker({ path: config.failurePersistPath, maxFailures: config.maxConversionFailures, log, readOnly: config.dryRun, onBlocked: (msg) => notify(msg, 'failure') });
orExit(() => failures.load());
const scanCache = new ScanCache({ path: config.scanCachePath, fingerprint: scanFingerprint(config), log, readOnly: config.dryRun });
orExit(() => scanCache.load());
const converter = new Converter({ config, client: new AbsClient(config), failures, scanCache, log, notify });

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
    onFinished: (itemId, finishedTask) => {
      if (shuttingDown) return;
      const backfill = config.backfillSlots && converter.isPendingEncode(itemId);
      converter.handleTaskFinished(itemId, finishedTask, { deferSummary: backfill })
        .then((batchDone) => {
          if (backfill) runCycle('backfill');
          else if (batchDone) logNextRun();
        })
        .catch((error) => log(`Error checking finished task for item ${itemId}: ${describeError(error)}`));
    },
  })
  : null;
if (progressFeed) progressFeed.start();

/** Start time of the running cycle, or null when idle. */
let cycleStartedAt = null;
/** monotonicMs() when the running cycle started, or null when idle. */
let cycleStartedMono = null;
/** Promise of the running cycle, so shutdown can wait for it. */
let currentCycle = null;
let shuttingDown = false;
/** An encode finished while a cycle was running; backfill once it ends */
let backfillWanted = false;
/** A NEW_BOOK_HOLD_MINUTES hold ended while a cycle was running; run once it ends */
let holdRunWanted = false;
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
  const backfill = reason === 'backfill';
  if (currentCycle) {
    if (backfill) {
      backfillWanted = true;
      return currentCycle;
    }
    if (reason === HOLD_ENDED) {
      holdRunWanted = true;
      return currentCycle;
    }
    log(`Previous cycle still running (started ${cycleStartedAt.toISOString()}), skipping ${reason} run`);
    return currentCycle;
  }
  cycleStartedAt = new Date();
  cycleStartedMono = monotonicMs();
  currentCycle = converter.runCycle({ backfill })
    .then((batchDone) => {
      scheduleHoldEnd();
      if (!backfill || batchDone) logNextRun();
    })
    .catch((error) => log(`Unhandled error in conversion cycle: ${describeError(error)}`))
    .finally(() => {
      cycleStartedAt = null;
      cycleStartedMono = null;
      currentCycle = null;
      writeHeartbeat();
      if (backfillWanted) {
        backfillWanted = false;
        runCycle('backfill');
      } else if (holdRunWanted) {
        holdRunWanted = false;
        runCycle(HOLD_ENDED);
      }
    });
  return currentCycle;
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
  // A second past the end, so the book is no longer held when the cycle looks;
  // at most a week away (NEW_BOOK_HOLD_MINUTES max), well within Node's timer limit
  holdTimer = setTimeout(() => {
    holdTimer = null;
    holdTimerAt = null;
    runCycle(HOLD_ENDED);
  }, Math.max(end - Date.now(), 0) + 1000);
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
  ? config.encodeHours.openingHours().map((hour) => cron.schedule(`0 ${hour} * * *`, () => runCycle('encode hours opened'), { name: `abs-autoconverter-hours-${hour}`, noOverlap: true }))
  : [];
log('Scheduler started');

/**
 * Earliest of the schedule, any ENCODE_HOURS opening and a hold ending.
 * @returns {Date | null}
 */
function nextRunAt() {
  return [...[task, ...windowTasks].map((t) => t.getNextRun()), holdTimerAt ? new Date(holdTimerAt + 1000) : null].filter(Boolean)
    .reduce((earliest, d) => (!earliest || d < earliest ? d : earliest), null);
}

/** Log when the next scheduled cycle runs (local time, same format as log lines). */
function logNextRun() {
  if (shuttingDown) return;
  const next = nextRunAt();
  if (next) log(`Next run: ${formatTimestamp(next)}`);
}

/** Show the container is alive when nothing has been logged for QUIET_LOG_MS. */
function logQuietHeartbeat() {
  if (shuttingDown || msSinceLastLog() < QUIET_LOG_MS) return;
  const runningMs = cycleStartedMono === null ? null : monotonicMs() - cycleStartedMono;
  log(heartbeatMessage({ now: new Date(), next: nextRunAt(), runningMs }));
}
if (config.runOnStart) runCycle('startup');

/**
 * Stop scheduling, give a running cycle a short grace period, then exit.
 * Starts and outcomes are already saved as they happen (with SCAN_CACHE_PATH
 * set); the scan cache and any failure count whose save failed are flushed
 * here in case the cycle was cut short.
 * @param {string} signal
 */
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${signal} received, shutting down`);
  task.stop();
  for (const windowTask of windowTasks) windowTask.stop();
  clearTimeout(holdTimer);
  clearInterval(heartbeat);
  if (progressFeed) progressFeed.stop();
  if (currentCycle) {
    const timeout = new Promise((resolve) => setTimeout(resolve, SHUTDOWN_GRACE_MS).unref());
    await Promise.race([currentCycle, timeout]);
  }
  scanCache.flush();
  failures.flush();
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
