'use strict';

// Regression tests for the fourth boundary audit (plan.md, "Boundary audit 4").
// Test names start with the finding's letter in that table.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Converter, MAX_OUTCOME_CHECKS } = require('../src/converter');
const { FailureTracker } = require('../src/failures');
const { ScanCache, ENCODED } = require('../src/scan-cache');
const { AbsClient } = require('../src/abs-client');
const { ProgressFeed } = require('../src/progress-feed');
const { loadConfig, ConfigError } = require('../src/config');
const { loadJson, saveJsonAtomic } = require('../src/persist');
const { wasRefused, isTransient } = require('../src/log');

const MB = 1024 * 1024;
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'abs-boundary4-'));
const httpError = (status, data = 'x') => Object.assign(new Error(`status ${status}`), { response: { status, data } });
const netError = (code) => Object.assign(new Error(code), { code, isAxiosError: true });
const item = (id, over = {}) => ({ id, title: `Book ${id}`, updatedAt: 1, isFile: false, metadataKey: `k-${id}`, ...over });
const file = (name, durationSec, over = {}) => ({ path: `/lib/x/${name}`, codec: 'mp3', bitrateKbps: 128, durationSec, sizeBytes: 30 * MB, metaTags: {}, ...over });
const book = (files, updatedAt = 1, over = {}) => ({ updatedAt, metadata: {}, files, ...over });
const env = (over) => ({ DOMAIN: 'http://abs', LIBRARY_ID: 'lib', TOKEN: 't', ...over });

/** Converter with a scriptable client; mutate `world` to change what ABS says. */
function setup(world, configOver = {}, { scanCachePath = null } = {}) {
  const logs = [];
  const log = (m) => logs.push(m);
  const calls = { encode: [], embed: [], exists: [] };
  const client = {
    getTasks: async () => {
      if (world.tasksError) throw world.tasksError;
      return { activeCount: 0, activeItemIds: new Set(), embedBusyItemIds: new Set() };
    },
    listLibraries: async () => [{ id: 'lib', name: 'Audiobooks' }],
    listItems: async (_id, kind) => {
      if (world.listError) throw world.listError;
      return { items: world[kind] || [], hasMore: false };
    },
    listItemIds: async () => ({ ids: world.ids || [], paths: world.paths || [], hasMore: false, total: (world.ids || []).length }),
    itemExists: async (id) => {
      calls.exists.push(id);
      if (world.existsError) throw world.existsError;
      return (world.alive || []).includes(id);
    },
    scanItem: async () => { if (world.scanError) throw world.scanError; },
    getItemDetails: async (id) => {
      if (world.onDetails) await world.onDetails();
      if (world.detailsError) throw world.detailsError;
      return world.details[id];
    },
    encodeM4b: async (id, kbps) => { calls.encode.push({ id, kbps }); if (world.encodeError) throw world.encodeError; },
    embedMetadata: async (id) => { calls.embed.push(id); },
  };
  const config = {
    libraryIds: ['lib'], maxParallelConversions: 5, bitrateSource: false, bitrateKbps: 128, bitrateCapKbps: 64,
    codec: null, maxConversionFailures: 3, conversionLogPath: null, embedMetadata: false, convertSingleFiles: false,
    convertNonM4b: false, doNotMergeM4b: false, singleFileCheckBudget: 500, maxPendingEmbeds: 10, ...configOver,
  };
  const failures = new FailureTracker({ path: null, maxFailures: config.maxConversionFailures, log });
  const scanCache = new ScanCache({ path: scanCachePath, fingerprint: 'f', log });
  scanCache.load();
  const converter = new Converter({ config, client, failures, scanCache, log });
  return { converter, failures, scanCache, calls, logs, text: () => logs.join('\n') };
}

const parts = [1, 2, 3].map((n) => file(`${n}.mp3`, 1800));

// ----------------------------------------------------------- network / API

test('A: Cloudflare 52x and 530 mean "no answer", not "refused"', async () => {
  for (const status of [502, 503, 504, 520, 522, 524, 530]) {
    assert.equal(wasRefused(httpError(status)), false, `start answered ${status}`);
    assert.equal(isTransient(httpError(status)), true, `check answered ${status}`);
  }
  assert.equal(wasRefused(httpError(500)), true);

  // A start answered 524 may be running: it must stay tracked and be judged
  const world = { multi: [item('a')], details: { a: book(parts) }, encodeError: httpError(524) };
  const { converter } = setup(world);
  await converter.runCycle();
  assert.equal(converter.pending.has('a'), true);
});

test('B: a response that trickles in forever is cut off at HTTP_TIMEOUT_MS', async () => {
  let timer;
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    timer = setInterval(() => res.write(' '), 50);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const client = new AbsClient({ domain: `http://127.0.0.1:${server.address().port}`, token: 't', httpTimeoutMs: 300 });
    let guard;
    const hung = new Promise((resolve) => { guard = setTimeout(() => resolve('still waiting'), 3000); });
    const result = await Promise.race([client.getTasks().catch((error) => error), hung]);
    clearTimeout(guard);
    assert.notEqual(result, 'still waiting');
    assert.equal(isTransient(result), true);
    assert.equal(wasRefused(result), false);
    assert.match(result.message, /300 ?ms/);
  } finally {
    clearInterval(timer);
    server.closeAllConnections();
    server.close();
  }
});

test('C: a book that ends up with no audio files is held, not forgotten', async () => {
  const world = { multi: [item('a')], details: { a: book(parts) } };
  const { converter, failures, calls, text } = setup(world);
  await converter.runCycle();
  // Share dropped during the encode: ABS shows the book without files
  world.multi = [];
  world.details.a = book([], 2);
  for (let i = 0; i < MAX_OUTCOME_CHECKS; i++) await converter.runCycle();
  assert.equal(converter.pending.size, 0);
  assert.equal(failures.expectedLength('a'), 5400);
  assert.match(text(), /no audio files/);

  // It comes back with two of three parts: still not merged
  world.multi = [item('a', { updatedAt: 3 })];
  world.details.a = book(parts.slice(0, 2), 3);
  await converter.runCycle();
  assert.equal(calls.encode.length, 1);

  // ... and once whole again, the hold lifts by itself
  world.multi = [item('a', { updatedAt: 4 })];
  world.details.a = book(parts, 4);
  await converter.runCycle();
  assert.equal(calls.encode.length, 2);
});

test('D: a 404 from something other than Audiobookshelf does not drop the outcome check', async () => {
  const world = { multi: [item('a')], details: { a: book(parts) }, alive: ['a'] };
  const { converter, scanCache } = setup(world);
  await converter.runCycle();
  world.multi = [];
  // A proxy answering 404 while the ABS container restarts
  world.scanError = httpError(404, '404 page not found');
  await converter.runCycle();
  assert.equal(converter.pending.has('a'), true, 'book still exists');
  world.existsError = netError('ECONNREFUSED');
  await converter.runCycle();
  assert.equal(converter.pending.has('a'), true, 'existence unknown');
  delete world.existsError;
  world.alive = [];
  await converter.runCycle();
  assert.equal(converter.pending.has('a'), false, 'really gone');
  assert.equal(scanCache.get(ENCODED, 'a'), undefined);
});

test('E: pruning only forgets books Audiobookshelf says are gone', async () => {
  const world = { ids: ['live'], alive: ['other-library'] };
  const { converter, failures, scanCache, calls } = setup(world, { pruneDeleted: true });
  failures.block('other-library', 'Damaged', 5400, 'Damaged');
  scanCache.set(ENCODED, 'deleted', 64);
  await converter.runCycle();
  assert.equal(failures.expectedLength('other-library'), 5400, 'a library taken out of LIBRARY_ID keeps its blocks');
  assert.equal(scanCache.get(ENCODED, 'deleted'), undefined);
  // Not asked again every cycle
  await converter.runCycle();
  assert.equal(calls.exists.filter((id) => id === 'other-library').length, 1);
});

test('E: pruning stops when a book cannot be looked up', async () => {
  const world = { ids: ['live'], existsError: netError('ETIMEDOUT') };
  const { converter, scanCache } = setup(world, { pruneDeleted: true });
  scanCache.set(ENCODED, 'x', 64);
  await converter.runCycle();
  assert.equal(scanCache.get(ENCODED, 'x'), 64);
});

test('F: list requests ask for a fixed order, so pages cannot overlap', async () => {
  const seen = [];
  const client = new AbsClient({ domain: 'http://abs', token: 't', httpTimeoutMs: 1000 }, {
    get: async (_url, options) => { seen.push(options.params); return { data: { results: [], total: 0 } }; },
  });
  await client.listItems('lib', 'single', 0);
  await client.listItemIds('lib', 0);
  assert.deepEqual(seen.map((p) => p.sort), ['addedAt', 'addedAt']);
});

// --------------------------------------------------- files ABS would overwrite

/** ABS item JSON for a book folder or a file in the library root */
const absItem = (itemPath, isFile, audio, others = []) => ({
  id: 'a', path: itemPath, isFile, updatedAt: 1,
  libraryFiles: [...audio.map((a) => a.p), ...others].map((p) => ({ metadata: { path: p } })),
  media: { metadata: {}, audioFiles: audio.map((a) => ({ exclude: !!a.exclude, duration: 100, metadata: { path: a.p, size: MB } })) },
});
const detailsOf = (data) => new AbsClient({ domain: 'http://abs', token: 't', httpTimeoutMs: 1000 }, { get: async () => ({ data }) }).getItemDetails('a');

test('G: the file an encode would overwrite is found', async () => {
  const dir = '/lib/Author/Dune';
  const mp3s = [{ p: `${dir}/1.mp3` }, { p: `${dir}/2.mp3` }];
  assert.equal((await detailsOf(absItem(dir, false, mp3s))).overwrites, null);
  // Excluded by the user in ABS, so not part of the merge
  assert.equal((await detailsOf(absItem(dir, false, [...mp3s, { p: `${dir}/Dune.m4b`, exclude: true }]))).overwrites, `${dir}/Dune.m4b`);
  // Not usable as audio for ABS, so not listed as an audio file at all
  assert.equal((await detailsOf(absItem(dir, false, mp3s, [`${dir}/Dune.m4b`]))).overwrites, `${dir}/Dune.m4b`);
  // Part of the merge: ABS backs it up first
  assert.equal((await detailsOf(absItem(dir, false, [...mp3s, { p: `${dir}/Dune.m4b` }]))).overwrites, null);
  assert.equal((await detailsOf(absItem('/lib/Dune.mp3', true, [{ p: '/lib/Dune.mp3' }]))).targetPath, '/lib/Dune.m4b');
});

test('G: a merge that would overwrite an excluded m4b is not started', async () => {
  const world = { multi: [item('a')], details: { a: book(parts, 1, { overwrites: '/lib/x/x.m4b' }) } };
  const { converter, calls, logs } = setup(world);
  await converter.runCycle();
  await converter.runCycle();
  assert.equal(calls.encode.length, 0);
  assert.equal(logs.filter((l) => /would overwrite \/lib\/x\/x\.m4b/.test(l)).length, 1);
});

test('G: a library-root file is not converted over another book', async () => {
  const world = {
    single: [item('a', { isFile: true })],
    details: { a: book([file('Dune.mp3', 1800, { path: '/lib/Dune.mp3' })], 1, { targetPath: '/lib/Dune.m4b', overwrites: null }) },
    ids: ['a', 'b'], paths: ['/lib/Dune.mp3', '/lib/Dune.m4b'],
  };
  const { converter, calls, text } = setup(world, { convertNonM4b: true });
  await converter.runCycle();
  assert.equal(calls.encode.length, 0);
  assert.match(text(), /would overwrite \/lib\/Dune\.m4b/);
  world.paths = ['/lib/Dune.mp3'];
  await converter.runCycle();
  assert.equal(calls.encode.length, 1);
});

// ------------------------------------------------------------------ file I/O

test('H: a state file broken by a hand edit falls back to the previous save', () => {
  const statePath = path.join(tmpDir(), 'failures.json');
  const logs = [];
  const log = (m) => logs.push(m);
  saveJsonAtomic(statePath, { a: 1 }, log, 'failure file');
  saveJsonAtomic(statePath, { a: 1, b: 2 }, log, 'failure file');
  fs.writeFileSync(statePath, '{ "a": 1, }');
  assert.deepEqual(loadJson(statePath, log, 'failure file'), { a: 1 });
  assert.match(logs.join('\n'), /using the previous save/);
  assert.ok(fs.readdirSync(path.dirname(statePath)).some((f) => f.includes('.corrupt-')), 'the broken file is kept');
  // Survives a kill before the next save
  assert.deepEqual(JSON.parse(fs.readFileSync(statePath, 'utf8')), { a: 1 });
});

test('H: a deleted state file still means a fresh start', () => {
  const statePath = path.join(tmpDir(), 'scan-cache.json');
  saveJsonAtomic(statePath, { a: 1 }, () => {}, 'x');
  saveJsonAtomic(statePath, { a: 2 }, () => {}, 'x');
  fs.unlinkSync(statePath);
  assert.equal(loadJson(statePath, () => {}, 'x'), null);
});

test('H: without hard links (CIFS) the previous save is copied', (t) => {
  const statePath = path.join(tmpDir(), 'state.json');
  t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); });
  saveJsonAtomic(statePath, { a: 1 }, () => {}, 'x');
  saveJsonAtomic(statePath, { a: 2 }, () => {}, 'x');
  assert.deepEqual(JSON.parse(fs.readFileSync(`${statePath}.bak`, 'utf8')), { a: 1 });
});

// --------------------------------------------------------------- environment

test('I: credentials in DOMAIN are refused, and not printed', () => {
  assert.throws(() => loadConfig(env({ DOMAIN: 'http://user:hunter2@abs' })), (error) => error instanceof ConfigError
    && /DOMAIN must not contain a user name or password/.test(error.message) && !/hunter2/.test(error.message));
  assert.throws(() => loadConfig(env({ DOMAIN: 'http://abs/?x=1' })), /DOMAIN must not contain/);
});

test('I: a token that cannot be a token is a startup error', () => {
  for (const TOKEN of ['ab\ncd', 'Bearer abc', '"abc"', 'ab\u200bcd']) {
    assert.throws(() => loadConfig(env({ TOKEN })), (error) => error instanceof ConfigError && /TOKEN/.test(error.message) && !error.message.includes('abc'));
  }
  assert.equal(loadConfig(env({ TOKEN: ' eyJ0.eyJ-_9.ab=\n' })).config.token, 'eyJ0.eyJ-_9.ab=');
});

test('I: missing state paths are warned about', () => {
  const { warnings } = loadConfig(env({}));
  assert.match(warnings.join('\n'), /FAILURE_PERSIST_PATH/);
  assert.match(warnings.join('\n'), /SCAN_CACHE_PATH/);
  assert.deepEqual(loadConfig(env({ FAILURE_PERSIST_PATH: '/data/f.json', SCAN_CACHE_PATH: '/data/s.json' })).warnings, []);
});

// ------------------------------------------------------ restarts and outages

test('J: a failure reported while the outcome is already being checked is not lost', async () => {
  const world = { multi: [item('a')], details: { a: book(parts) }, scanError: httpError(500) };
  const { converter, text } = setup(world);
  await converter.runCycle();
  world.multi = [];
  // The event arrives while the cycle waits for the item's details
  world.onDetails = async () => {
    world.onDetails = null;
    await converter.handleTaskFinished('a', { action: 'encode-m4b', isFailed: true, error: 'disk full' });
  };
  await converter.runCycle();
  assert.match(text(), /reported the encode of "Book a" as failed: disk full/);
  assert.match(text(), /Conversion failed for "Book a" \(1\/3\)/);
});

test('K: a cycle that Audiobookshelf did not answer says so', async () => {
  const world = { tasksError: netError('ECONNREFUSED') };
  const { converter } = setup(world);
  await converter.runCycle();
  assert.equal(converter.incomplete, true);
  delete world.tasksError;
  world.listError = httpError(530);
  await converter.runCycle();
  assert.equal(converter.incomplete, true);
  delete world.listError;
  await converter.runCycle();
  assert.equal(converter.incomplete, false);
  // Retrying a refused key is pointless
  world.tasksError = httpError(401);
  await converter.runCycle();
  assert.equal(converter.incomplete, false);
});

test('K: unanswered cycles are retried with growing waits, then left to the schedule', (t) => {
  const { CycleRetry } = require('../src/cycle-retry');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const runs = [];
  const retry = new CycleRetry({ run: (reason) => runs.push(reason), delaysMs: [1000, 5000] });
  assert.equal(retry.incomplete('backfill'), 1000);
  // A full cycle that fails too is what must be repeated, at the same time
  assert.equal(retry.incomplete(null), null);
  t.mock.timers.tick(1000);
  assert.deepEqual(runs, ['retry']);
  assert.equal(retry.incomplete(null), 5000);
  // A backfill that works doesn't replace the full cycle still owed
  retry.complete('backfill');
  t.mock.timers.tick(5000);
  assert.deepEqual(runs, ['retry', 'retry']);
  assert.equal(retry.incomplete(null), null, 'waits used up');
  // ABS is back: run what is owed now
  assert.equal(retry.runNow(), true);
  assert.equal(runs.length, 3);
  retry.complete(null);
  assert.equal(retry.runNow(), false);
});

test('L: the feed reports when the connection is back after an outage', () => {
  const { EventEmitter } = require('events');
  const socket = new EventEmitter();
  const fire = socket.emit.bind(socket);
  socket.emit = () => true;
  socket.disconnect = () => {};
  let back = 0;
  const feed = new ProgressFeed({ domain: 'http://abs', token: 't', log: () => {}, onProgress: () => {}, onReconnected: () => back++, io: () => socket });
  feed.start();
  fire('init', {});
  assert.equal(back, 0, 'a first connection is not an outage');
  fire('disconnect', 'transport close');
  fire('init', {});
  assert.equal(back, 1);
});

test('L: work in flight at a restart is judged at startup, not at the next scheduled run', async () => {
  const dir = tmpDir();
  const scanCachePath = path.join(dir, 'scan-cache.json');
  const before = { fileCount: 3, path: '/lib/x', codec: 'mp3', bitrate: '128k', sizeBytes: 90 * MB, durationSec: 5400 };
  const cache = new ScanCache({ path: scanCachePath, fingerprint: 'old', log: () => {} });
  cache.set('pendingEncodes', 'a', { libraryId: 'lib', title: 'Dune', startedAt: new Date().toISOString(), requestedKbps: 128, before, singleFile: false });
  cache.flush();

  const started = [];
  const server = http.createServer((req, res) => {
    const send = (data) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(data)); };
    if (req.url.includes('encode-m4b')) { started.push(req.url); return send({}); }
    if (req.url.startsWith('/api/tasks')) return send({ tasks: [] });
    if (req.url === '/api/libraries') return send({ libraries: [{ id: 'lib', name: 'Audiobooks' }] });
    if (req.url.startsWith('/api/items/a')) {
      return send({ id: 'a', path: '/lib/x', media: { metadata: {}, audioFiles: [{ codec: 'aac', bitRate: 128000, duration: 5400, metadata: { path: '/lib/x/x.m4b', size: 80 * MB } }] } });
    }
    return send({ results: [], total: 0 });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], {
    env: {
      PATH: process.env.PATH, DOMAIN: `http://127.0.0.1:${server.address().port}`, LIBRARY_ID: 'lib', TOKEN: 't', LOG_PROGRESS: 'false',
      CRON_SETTING: '0 0 29 2 *', SCAN_CACHE_PATH: scanCachePath, HEALTH_FILE: path.join(dir, 'health.json'),
    },
  });
  try {
    let out = '';
    const finished = new Promise((resolve) => {
      child.stdout.on('data', (d) => { out += d; if (/All work finished/.test(out)) resolve(true); });
      setTimeout(() => resolve(false), 5000).unref();
    });
    assert.equal(await finished, true, out);
    assert.match(out, /Conversion completed: Dune/);
    assert.equal(started.length, 0, 'RUN_ON_START is off, so nothing new starts');
  } finally {
    child.kill('SIGKILL');
    server.closeAllConnections();
    server.close();
  }
});
