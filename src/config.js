'use strict';

const fs = require('fs');
const nodePath = require('path');
const cron = require('node-cron');
const { EncodeHours } = require('./encode-hours');

class ConfigError extends Error {
  /** @param {string[]} errors */
  constructor(errors) {
    super('Invalid configuration:\n  - ' + errors.join('\n  - '));
    this.name = 'ConfigError';
    this.errors = errors;
  }
}

/** Largest delay Node timers accept; above it Node silently uses 1 ms */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Accepted bitrates. The range catches a value in bps ("128000") or a typo
 * ("1k"): encodes replace the original, so either would ruin or bloat books.
 */
const MIN_KBPS = 8;
const MAX_KBPS = 1536;

/** JWTs and API keys: base64url parts and dots; the rest is leeway */
const TOKEN_PATTERN = /^[\w.~+/=-]+$/;

const TRUE_VALUES = ['true', '1', 'yes', 'on'];
const FALSE_VALUES = ['false', '0', 'no', 'off', ''];

/**
 * Parse and validate configuration from environment variables.
 *
 * Pure apart from reading TOKEN_FILE through `readFile`. All problems are
 * collected and thrown together as a ConfigError so a misconfigured container
 * reports everything in one start attempt.
 *
 * @param {Record<string, string | undefined>} env
 * @param {{ readFile?: (path: string) => string }} [deps]
 * @returns {{ config: object, warnings: string[] }}
 */
function loadConfig(env, { readFile = (p) => fs.readFileSync(p, 'utf8') } = {}) {
  const errors = [];
  const warnings = [];
  const raw = (name) => (env[name] == null ? '' : String(env[name]).trim());

  const bool = (name) => {
    const value = raw(name).toLowerCase();
    if (TRUE_VALUES.includes(value)) return true;
    if (FALSE_VALUES.includes(value)) return false;
    errors.push(`${name} must be true/false (got "${raw(name)}")`);
    return false;
  };

  const int = (name, fallback, min, max = Number.MAX_SAFE_INTEGER) => {
    const value = raw(name);
    if (value === '') return fallback;
    if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
      const range = max === Number.MAX_SAFE_INTEGER ? `>= ${min}` : `between ${min} and ${max}`;
      errors.push(`${name} must be an integer ${range} (got "${value}")`);
      return fallback;
    }
    return Number(value);
  };

  // Accepts "64k", "64K" or "64"; returns kbps as a number
  const kbps = (name, value) => {
    const match = /^(\d+)k?$/i.exec(value);
    if (!match || Number(match[1]) < MIN_KBPS || Number(match[1]) > MAX_KBPS) {
      errors.push(`${name} must be a bitrate like "64k", ${MIN_KBPS}k to ${MAX_KBPS}k (got "${value}")`);
      return null;
    }
    return Number(match[1]);
  };

  const path = (name) => raw(name) || null;

  // DOMAIN
  const domain = raw('DOMAIN').replace(/\/+$/, '');
  if (!domain) {
    errors.push('DOMAIN is required');
  } else {
    try {
      const url = new URL(domain);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('protocol');
      // Not echoed: axios would send user:password@ as Basic auth *instead of*
      // the API token, and the settings are printed at startup
      if (url.username || url.password || url.search || url.hash) {
        errors.push('DOMAIN must not contain a user name or password, "?" or "#"; use the plain Audiobookshelf URL');
      }
    } catch {
      errors.push(`DOMAIN must be an http(s) URL (got "${domain.replace(/\/\/[^/]*@/, '//***@')}")`);
    }
  }

  // Apprise: APPRISE_URL turns it on; URLs often hold secrets, so allow a file
  const appriseUrl = raw('APPRISE_URL') || null;
  if (appriseUrl && !/^https?:\/\/[^\s/]+/i.test(appriseUrl)) errors.push('APPRISE_URL must be an http(s) URL');
  let appriseUrls = raw('APPRISE_URLS') || null;
  const appriseUrlsFile = raw('APPRISE_URLS_FILE');
  if (appriseUrls && appriseUrlsFile) errors.push('Set only one of APPRISE_URLS or APPRISE_URLS_FILE');
  if (!appriseUrls && appriseUrlsFile) {
    try {
      appriseUrls = readFile(appriseUrlsFile).trim() || null;
      if (!appriseUrls) errors.push(`APPRISE_URLS_FILE ${appriseUrlsFile} is empty`);
    } catch (error) {
      errors.push(`APPRISE_URLS_FILE ${appriseUrlsFile} could not be read: ${error.message}`);
    }
  }
  if (appriseUrls && !appriseUrl) warnings.push('APPRISE_URLS has no effect without APPRISE_URL');

  // LIBRARY_ID
  const libraryIds = [...new Set(raw('LIBRARY_ID').split(',').map((s) => s.trim()).filter(Boolean))];
  if (libraryIds.length === 0) errors.push('LIBRARY_ID is required');

  // TOKEN / TOKEN_FILE
  let token = raw('TOKEN');
  const tokenFile = raw('TOKEN_FILE');
  if (token && tokenFile) errors.push('Set only one of TOKEN or TOKEN_FILE');
  if (!token && tokenFile) {
    try {
      token = readFile(tokenFile).trim();
      if (!token) errors.push(`TOKEN_FILE ${tokenFile} is empty`);
    } catch (error) {
      errors.push(`TOKEN_FILE ${tokenFile} could not be read: ${error.message}`);
    }
  }
  if (!token && !tokenFile) errors.push('TOKEN (or TOKEN_FILE) is required');
  if (token && !TOKEN_PATTERN.test(token)) {
    errors.push(`${tokenFile ? 'TOKEN_FILE' : 'TOKEN'} has characters no Audiobookshelf token has (quotes, a space or line break, a "Bearer " prefix?)`);
  }

  // Schedule
  const cronSetting = raw('CRON_SETTING') || '20 * * * *';
  if (!cron.validate(cronSetting)) errors.push(`CRON_SETTING is not a valid cron expression (got "${cronSetting}")`);

  // Bitrate
  const bitrateRaw = raw('BITRATE') || '128k';
  const bitrateSource = bitrateRaw.toLowerCase() === 'source';
  const bitrateKbps = bitrateSource ? null : kbps('BITRATE', bitrateRaw);
  const bitrateCapKbps = raw('BITRATE_CAP') ? kbps('BITRATE_CAP', raw('BITRATE_CAP')) : null;

  const codec = raw('CODEC').toLowerCase() || null;
  if (codec && !/^[a-z0-9_]+$/.test(codec)) errors.push(`CODEC must be a codec name like "aac" (got "${raw('CODEC')}")`);

  let convertSingleFiles = bool('CONVERT_SINGLE_FILES');
  if (convertSingleFiles && codec === 'copy') {
    // A stream copy keeps the source bitrate, so the re-encode could never
    // reach the target and every attempt would count as a failure
    convertSingleFiles = false;
    warnings.push('CONVERT_SINGLE_FILES has no effect with CODEC=copy (a stream copy keeps the source bitrate), disabling');
  } else if (convertSingleFiles && bitrateSource && bitrateCapKbps == null) {
    convertSingleFiles = false;
    warnings.push('CONVERT_SINGLE_FILES has no effect with BITRATE=source and no BITRATE_CAP, disabling');
  }

  const dryRun = bool('DRY_RUN');
  let backfillSlots = bool('BACKFILL_SLOTS');
  if (dryRun && backfillSlots) {
    backfillSlots = false;
    warnings.push('BACKFILL_SLOTS has no effect with DRY_RUN=true, disabling');
  }

  // ENCODE_HOURS: unset = conversions may start at any hour
  let encodeHours = null;
  if (raw('ENCODE_HOURS')) {
    try {
      encodeHours = EncodeHours.parse(raw('ENCODE_HOURS'));
    } catch (error) {
      errors.push(`ENCODE_HOURS ${error.message} (got "${raw('ENCODE_HOURS')}")`);
    }
  }

  // EXCLUDE_TAG: ABS tags that keep a book untouched, compared case-insensitively
  const excludeTags = [...new Set(raw('EXCLUDE_TAG').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean))];

  const config = {
    domain,
    libraryIds,
    token,
    logSkips: bool('LOG_SKIPS'),
    appriseUrl,
    appriseUrls,
    cronSetting,
    dryRun,
    // A dry run is for looking now, not at the next cron time
    runOnStart: bool('RUN_ON_START') || dryRun,
    maxParallelConversions: int('MAX_PARALLEL_CONVERSIONS', 5, 1),
    backfillSlots,
    bitrateSource,
    bitrateKbps,
    bitrateCapKbps,
    codec,
    maxConversionFailures: int('MAX_CONVERSION_FAILURES', 3, 1),
    failurePersistPath: path('FAILURE_PERSIST_PATH'),
    scanCachePath: path('SCAN_CACHE_PATH'),
    conversionLogPath: path('CONVERSION_LOG_PATH'),
    monthlyReport: raw('MONTHLY_REPORT') === '' ? true : bool('MONTHLY_REPORT'),
    embedMetadata: bool('EMBED_METADATA'),
    logProgress: raw('LOG_PROGRESS') === '' ? true : bool('LOG_PROGRESS'),
    pruneDeleted: raw('PRUNE_DELETED') === '' ? true : bool('PRUNE_DELETED'),
    convertSingleFiles,
    convertNonM4b: bool('CONVERT_NON_M4B'),
    doNotMergeM4b: bool('DO_NOT_MERGE_M4B'),
    httpTimeoutMs: int('HTTP_TIMEOUT_MS', 30000, 1000, MAX_TIMER_MS),
    singleFileCheckBudget: int('SINGLE_FILE_CHECK_BUDGET', 500, 1),
    maxPendingEmbeds: int('MAX_PENDING_EMBEDS', 10, 1),
    healthMaxCycleMinutes: int('HEALTH_MAX_CYCLE_MINUTES', 180, 1),
    healthFile: path('HEALTH_FILE') || '/tmp/abs-autoconverter-health.json',
    logHeartbeatMinutes: int('LOG_HEARTBEAT_MINUTES', 60, 0, Math.floor(MAX_TIMER_MS / 60000)),
    encodeHours,
    excludeTags,
    // 10080 = a week; keeps the hold-end timer well under Node's 2^31-1 ms limit
    newBookHoldMinutes: int('NEW_BOOK_HOLD_MINUTES', 30, 0, 10080),
  };

  // Two settings naming one file overwrite each other's state
  const statePaths = [
    ['FAILURE_PERSIST_PATH', config.failurePersistPath],
    ['SCAN_CACHE_PATH', config.scanCachePath],
    ['CONVERSION_LOG_PATH', config.conversionLogPath],
    ['HEALTH_FILE', config.healthFile],
  ].filter(([, p]) => p);
  const seen = new Map();
  for (const [name, p] of statePaths) {
    const resolved = nodePath.resolve(p);
    if (seen.has(resolved)) errors.push(`${seen.get(resolved)} and ${name} must be different files (both are ${p})`);
    else seen.set(resolved, name);
  }

  // Without them a restart forgets the work in flight, and the books blocked
  // because Audiobookshelf left only part of them
  if (!dryRun) {
    if (!config.failurePersistPath) warnings.push('FAILURE_PERSIST_PATH is not set: a restart forgets blocked books, including ones that lost audio, and converts them again');
    if (!config.scanCachePath) warnings.push('SCAN_CACHE_PATH is not set: after a restart, encodes in flight are not checked for lost audio');
  }

  // An unknown zone makes Node fall back to UTC without a word
  const tz = raw('TZ');
  if (tz && !isKnownTimeZone(tz)) {
    warnings.push(`TZ "${tz}" is not a time zone Node knows; the schedule and log times use UTC instead`);
  }

  if (errors.length > 0) throw new ConfigError(errors);
  return { config: Object.freeze(config), warnings };
}

/**
 * Whether Node's ICU recognises a time zone name such as "America/New_York".
 * @param {string} tz
 */
function isKnownTimeZone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Human-readable summary of the effective configuration, one line per
 * setting. The token is never included.
 * @param {object} config
 * @returns {string[]}
 */
function describeConfig(config) {
  const onOff = (v) => (v ? 'enabled' : 'disabled');
  const bitrate = config.bitrateSource ? 'source' : `${config.bitrateKbps}k`;
  return [
    `DOMAIN: ${config.domain}`,
    `LIBRARY_ID: ${config.libraryIds.join(', ')}`,
    `TZ: ${process.env.TZ || 'UTC (container default)'}`,
    `CRON_SETTING: ${config.cronSetting}${config.runOnStart ? ' (plus one run at startup)' : ''}`,
    `MAX_PARALLEL_CONVERSIONS: ${config.maxParallelConversions} (encodes only; metadata embeds don't use these slots)`,
    ...(config.dryRun ? ['DRY_RUN: enabled (nothing is converted, embedded or saved)'] : []),
    `APPRISE_URL: ${config.appriseUrl ? 'set (notifications on)' : 'not set'}`,
    `BACKFILL_SLOTS: ${onOff(config.backfillSlots)}${config.backfillSlots ? ' (refill a slot as soon as an encode finishes)' : ''}`,
    `MAX_PENDING_EMBEDS: ${config.maxPendingEmbeds} (Audiobookshelf runs embeds one at a time)`,
    `BITRATE: ${bitrate}${config.bitrateCapKbps ? `, BITRATE_CAP: ${config.bitrateCapKbps}k (lower of source and cap)` : ''}`,
    `CODEC: ${config.codec || 'Audiobookshelf default (aac)'}`,
    `MAX_CONVERSION_FAILURES: ${config.maxConversionFailures}`,
    `FAILURE_PERSIST_PATH: ${config.failurePersistPath || 'not set (failure counts reset on restart)'}`,
    `SCAN_CACHE_PATH: ${config.scanCachePath || 'not set (books are re-checked after every restart)'}`,
    `CONVERSION_LOG_PATH: ${config.conversionLogPath || 'not set (results only in container log)'}`,
    `MONTHLY_REPORT: ${onOff(config.monthlyReport)}${config.monthlyReport && !config.conversionLogPath ? ' (but it needs CONVERSION_LOG_PATH)' : ''}`,
    `CONVERT_SINGLE_FILES: ${onOff(config.convertSingleFiles)}, CONVERT_NON_M4B: ${onOff(config.convertNonM4b)}, EMBED_METADATA: ${onOff(config.embedMetadata)}, DO_NOT_MERGE_M4B: ${onOff(config.doNotMergeM4b)}`,
    `HTTP_TIMEOUT_MS: ${config.httpTimeoutMs}`,
    `LOG_SKIPS: ${onOff(config.logSkips)}`,
    `LOG_HEARTBEAT_MINUTES: ${config.logHeartbeatMinutes > 0 ? config.logHeartbeatMinutes : '0 (off)'}`,
    `ENCODE_HOURS: ${config.encodeHours ? `${config.encodeHours.describe()} (new conversions only start in these hours)` : 'not set (any hour)'}`,
    `NEW_BOOK_HOLD_MINUTES: ${config.newBookHoldMinutes > 0 ? `${config.newBookHoldMinutes} (new books are left alone this long after being added)` : '0 (off)'}`,
    `EXCLUDE_TAG: ${config.excludeTags.length > 0 ? `${config.excludeTags.join(', ')} (books with these tags are left alone)` : 'not set'}`,
    `LOG_PROGRESS: ${onOff(config.logProgress)}`,
    `PRUNE_DELETED: ${onOff(config.pruneDeleted)}${config.pruneDeleted ? ' (forget books removed from Audiobookshelf, once per cycle)' : ''}`,
    `SINGLE_FILE_CHECK_BUDGET: ${config.singleFileCheckBudget}`,
  ];
}

module.exports = { loadConfig, describeConfig, ConfigError };
