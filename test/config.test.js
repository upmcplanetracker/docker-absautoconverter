'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig, describeConfig, ConfigError } = require('../src/config');

const base = { DOMAIN: 'https://abs.example.com/', LIBRARY_ID: 'lib1, lib2,', TOKEN: 'secret' };

test('defaults and normalisation', () => {
  const { config, warnings } = loadConfig(base);
  assert.equal(config.domain, 'https://abs.example.com');
  assert.deepEqual(config.libraryIds, ['lib1', 'lib2']);
  assert.equal(config.maxParallelConversions, 5);
  assert.equal(config.cronSetting, '20 * * * *');
  assert.equal(config.bitrateKbps, 128);
  assert.equal(config.bitrateSource, false);
  assert.equal(config.bitrateCapKbps, null);
  assert.equal(config.httpTimeoutMs, 30000);
  assert.equal(config.runOnStart, false);
  assert.equal(config.singleFileCheckBudget, 500);
  assert.equal(config.scanCachePath, null);
  assert.deepEqual(warnings.map((w) => w.split(' ')[0]), ['FAILURE_PERSIST_PATH', 'SCAN_CACHE_PATH']);
  assert.ok(Object.isFrozen(config));
});

test('collects every error at once', () => {
  assert.throws(
    () => loadConfig({ MAX_PARALLEL_CONVERSIONS: 'abc', CRON_SETTING: 'nope', BITRATE: 'fast', RUN_ON_START: 'maybe' }),
    (error) => {
      assert.ok(error instanceof ConfigError);
      const text = error.errors.join('\n');
      for (const name of ['DOMAIN', 'LIBRARY_ID', 'TOKEN', 'MAX_PARALLEL_CONVERSIONS', 'CRON_SETTING', 'BITRATE', 'RUN_ON_START']) {
        assert.match(text, new RegExp(name));
      }
      return true;
    },
  );
});

test('rejects non-http DOMAIN, zero ints and odd codecs', () => {
  assert.throws(() => loadConfig({ ...base, DOMAIN: 'ftp://x' }), /DOMAIN/);
  assert.throws(() => loadConfig({ ...base, MAX_PARALLEL_CONVERSIONS: '0' }), /MAX_PARALLEL_CONVERSIONS/);
  assert.throws(() => loadConfig({ ...base, CODEC: 'aac&x=1' }), /CODEC/);
});

test('bitrate parsing', () => {
  assert.equal(loadConfig({ ...base, BITRATE: '64' }).config.bitrateKbps, 64);
  assert.equal(loadConfig({ ...base, BITRATE: '96K' }).config.bitrateKbps, 96);
  const source = loadConfig({ ...base, BITRATE: 'source', BITRATE_CAP: '64k' }).config;
  assert.equal(source.bitrateSource, true);
  assert.equal(source.bitrateKbps, null);
  assert.equal(source.bitrateCapKbps, 64);
});

test('booleans are strict', () => {
  const { config } = loadConfig({ ...base, EMBED_METADATA: 'YES', CONVERT_NON_M4B: 'on', DO_NOT_MERGE_M4B: '0' });
  assert.equal(config.embedMetadata, true);
  assert.equal(config.convertNonM4b, true);
  assert.equal(config.doNotMergeM4b, false);
});

test('CONVERT_SINGLE_FILES is disabled with source bitrate and no cap', () => {
  const { config, warnings } = loadConfig({ ...base, BITRATE: 'source', CONVERT_SINGLE_FILES: 'true' });
  assert.equal(config.convertSingleFiles, false);
  assert.equal(warnings.filter((w) => w.startsWith('CONVERT_SINGLE_FILES')).length, 1);
});

test('TOKEN_FILE', () => {
  const { TOKEN: _omit, ...noToken } = base;
  const { config } = loadConfig({ ...noToken, TOKEN_FILE: '/run/secrets/t' }, { readFile: () => ' abc\n' });
  assert.equal(config.token, 'abc');
  assert.throws(() => loadConfig({ ...base, TOKEN_FILE: '/x' }, { readFile: () => 'abc' }), /only one/);
  assert.throws(
    () => loadConfig({ ...noToken, TOKEN_FILE: '/x' }, { readFile: () => { throw new Error('ENOENT'); } }),
    /could not be read/,
  );
});

test('SCAN_CACHE_PATH is read and described', () => {
  const { describeConfig } = require('../src/config');
  const { config } = loadConfig({ ...base, SCAN_CACHE_PATH: '/data/scan-cache.json' });
  assert.equal(config.scanCachePath, '/data/scan-cache.json');
  assert.ok(describeConfig(config).includes('SCAN_CACHE_PATH: /data/scan-cache.json'));
});

test('describeConfig shows that embeds have their own limit, separate from conversion slots', () => {
  const { describeConfig } = require('../src/config');
  const lines = describeConfig(loadConfig({ ...base, MAX_PENDING_EMBEDS: '4' }).config);
  assert.ok(lines.some((l) => /^MAX_PARALLEL_CONVERSIONS: \d+ \(encodes only/.test(l)));
  assert.ok(lines.includes('MAX_PENDING_EMBEDS: 4 (Audiobookshelf runs embeds one at a time)'));
});

test('LOG_PROGRESS defaults to on and can be disabled', () => {
  assert.equal(loadConfig(base).config.logProgress, true);
  assert.equal(loadConfig({ ...base, LOG_PROGRESS: 'false' }).config.logProgress, false);
  assert.throws(() => loadConfig({ ...base, LOG_PROGRESS: 'sometimes' }), /LOG_PROGRESS/);
});

test('CODEC is lower-cased; CODEC=copy disables CONVERT_SINGLE_FILES', () => {
  assert.equal(loadConfig({ ...base, CODEC: 'AAC' }).config.codec, 'aac');
  const { config, warnings } = loadConfig({ ...base, CODEC: 'Copy', BITRATE_CAP: '64k', CONVERT_SINGLE_FILES: 'true', CONVERT_NON_M4B: 'true' });
  assert.equal(config.codec, 'copy');
  assert.equal(config.convertSingleFiles, false);
  assert.equal(config.convertNonM4b, true);
  assert.match(warnings.join('\n'), /CONVERT_SINGLE_FILES has no effect with CODEC=copy/);
});

test('two state settings naming one file are rejected', () => {
  assert.throws(
    () => loadConfig({ ...base, FAILURE_PERSIST_PATH: '/data/state.json', SCAN_CACHE_PATH: '/data/../data/state.json' }),
    /FAILURE_PERSIST_PATH and SCAN_CACHE_PATH must be different files/,
  );
  assert.throws(() => loadConfig({ ...base, CONVERSION_LOG_PATH: '/tmp/abs-autoconverter-health.json' }), /CONVERSION_LOG_PATH and HEALTH_FILE/);
  loadConfig({ ...base, FAILURE_PERSIST_PATH: '/data/failures.json', SCAN_CACHE_PATH: '/data/scan-cache.json' });
});

test('HTTP_TIMEOUT_MS must fit a Node timer', () => {
  assert.throws(() => loadConfig({ ...base, HTTP_TIMEOUT_MS: '99999999999' }), /HTTP_TIMEOUT_MS must be an integer between 1000 and 2147483647/);
  assert.equal(loadConfig({ ...base, HTTP_TIMEOUT_MS: '2147483647' }).config.httpTimeoutMs, 2147483647);
});

test('an unknown TZ is warned about', () => {
  assert.doesNotMatch(loadConfig({ ...base, TZ: 'America/New_York' }).warnings.join('\n'), /TZ/);
  assert.match(loadConfig({ ...base, TZ: 'America/NewYork' }).warnings.join('\n'), /TZ "America\/NewYork" is not a time zone Node knows/);
});

test('every boolean setting accepts true/1/yes/on and false/0/no/off in any case', () => {
  const settings = {
    RUN_ON_START: 'runOnStart', CONVERT_SINGLE_FILES: 'convertSingleFiles', CONVERT_NON_M4B: 'convertNonM4b',
    EMBED_METADATA: 'embedMetadata', DO_NOT_MERGE_M4B: 'doNotMergeM4b', LOG_PROGRESS: 'logProgress', PRUNE_DELETED: 'pruneDeleted',
  };
  // BITRATE_CAP keeps CONVERT_SINGLE_FILES from being switched off as pointless
  const env = { ...base, BITRATE_CAP: '64k' };
  // "True"/"False" is what a YAML 1.1 loader (podman-compose) passes for an unquoted yes/no
  const truthy = ['true', 'TRUE', 'True', '1', 'yes', 'Yes', 'YES', 'on', 'ON', ' true '];
  const falsy = ['false', 'FALSE', 'False', '0', 'no', 'No', 'NO', 'off', 'OFF', ' 0 '];
  for (const [name, key] of Object.entries(settings)) {
    for (const value of truthy) assert.equal(loadConfig({ ...env, [name]: value }).config[key], true, `${name}=${JSON.stringify(value)}`);
    for (const value of falsy) assert.equal(loadConfig({ ...env, [name]: value }).config[key], false, `${name}=${JSON.stringify(value)}`);
    assert.throws(() => loadConfig({ ...env, [name]: 'maybe' }), new RegExp(name));
  }
});

test('PRUNE_DELETED defaults to on', () => {
  assert.equal(loadConfig(base).config.pruneDeleted, true);
});

test('BACKFILL_SLOTS defaults to off and can be enabled', () => {
  assert.equal(loadConfig(base).config.backfillSlots, false);
  assert.equal(loadConfig({ ...base, BACKFILL_SLOTS: 'true' }).config.backfillSlots, true);
  assert.throws(() => loadConfig({ ...base, BACKFILL_SLOTS: 'sometimes' }), /BACKFILL_SLOTS/);
});

test('DRY_RUN runs at startup and turns backfill off', () => {
  assert.equal(loadConfig(base).config.dryRun, false);
  const { config, warnings } = loadConfig({ ...base, DRY_RUN: 'true', BACKFILL_SLOTS: 'true' });
  assert.equal(config.dryRun, true);
  assert.equal(config.runOnStart, true);
  assert.equal(config.backfillSlots, false);
  assert.match(warnings.join('\n'), /BACKFILL_SLOTS has no effect/);
});

test('Apprise settings are optional, validated and not printed', () => {
  const { describeConfig } = require('../src/config');
  assert.equal(loadConfig(base).config.appriseUrl, null);
  const { config } = loadConfig({ ...base, APPRISE_URL: 'http://a:8000/notify/secret', APPRISE_URLS: 'ntfy://topic' });
  assert.equal(config.appriseUrls, 'ntfy://topic');
  assert.ok(!describeConfig(config).join('\n').match(/secret|ntfy/));
  assert.throws(() => loadConfig({ ...base, APPRISE_URL: 'ntfy://topic' }), /APPRISE_URL/);
});

test('ENCODE_HOURS: unset means any hour; ranges are parsed; bad ranges are config errors', () => {
  assert.equal(loadConfig(base).config.encodeHours, null);
  const { config } = loadConfig({ ...base, ENCODE_HOURS: '1-7' });
  assert.equal(config.encodeHours.describe(), '01:00-07:00');
  assert.throws(() => loadConfig({ ...base, ENCODE_HOURS: '7' }), (error) => error instanceof ConfigError && /ENCODE_HOURS "7" is not a range like "1-7" \(got "7"\)/.test(error.message));
});

test('EXCLUDE_TAG: comma-separated, trimmed, lower-cased, de-duplicated', () => {
  assert.deepEqual(loadConfig(base).config.excludeTags, []);
  assert.deepEqual(loadConfig({ ...base, EXCLUDE_TAG: ' No-Convert, keep ,no-convert,' }).config.excludeTags, ['no-convert', 'keep']);
});

test('NEW_BOOK_HOLD_MINUTES: default 30, 0 (off) to 10080', () => {
  assert.equal(loadConfig(base).config.newBookHoldMinutes, 30);
  assert.equal(loadConfig({ ...base, NEW_BOOK_HOLD_MINUTES: '0' }).config.newBookHoldMinutes, 0);
  for (const bad of ['10081', '-1', 'soon']) {
    assert.throws(() => loadConfig({ ...base, NEW_BOOK_HOLD_MINUTES: bad }), /NEW_BOOK_HOLD_MINUTES must be an integer between 0 and 10080/);
  }
});

test('MONTHLY_REPORT is on by default and says when it lacks its log', () => {
  const { config } = loadConfig(base);
  assert.strictEqual(config.monthlyReport, true);
  assert.ok(describeConfig(config).includes('MONTHLY_REPORT: enabled (but it needs CONVERSION_LOG_PATH)'));
  assert.strictEqual(loadConfig({ ...base, MONTHLY_REPORT: 'off' }).config.monthlyReport, false);
});

test('LOG_HEARTBEAT_MINUTES: default 60, 0 = off, non-integers are config errors', () => {
  assert.strictEqual(loadConfig(base).config.logHeartbeatMinutes, 60);
  assert.strictEqual(loadConfig({ ...base, LOG_HEARTBEAT_MINUTES: '0' }).config.logHeartbeatMinutes, 0);
  assert.strictEqual(loadConfig({ ...base, LOG_HEARTBEAT_MINUTES: '15' }).config.logHeartbeatMinutes, 15);
  assert.throws(() => loadConfig({ ...base, LOG_HEARTBEAT_MINUTES: '1h' }), ConfigError);
});
