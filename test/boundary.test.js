'use strict';

// Regression tests for the third boundary audit (plan.md, "Boundary audit 3").
// Test names start with the finding's letter in that table.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Converter } = require('../src/converter');
const { FailureTracker } = require('../src/failures');
const { ScanCache, SINGLE_FILE, ENCODED } = require('../src/scan-cache');
const { AbsClient } = require('../src/abs-client');
const { loadConfig } = require('../src/config');
const { moveAside, PersistError } = require('../src/persist');
const { createNotifier } = require('../src/notify');
const media = require('../src/media');

const MB = 1024 * 1024;
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'abs-boundary-'));
const httpError = (status, data = 'x') => Object.assign(new Error(`status ${status}`), { response: { status, data } });
const netError = (code) => Object.assign(new Error(code), { code, isAxiosError: true });
const item = (id, over = {}) => ({ id, title: `Book ${id}`, updatedAt: 1, isFile: false, metadataKey: `k-${id}`, ...over });
const file = (name, durationSec, over = {}) => ({ path: `/lib/x/${name}`, codec: 'mp3', bitrateKbps: 128, durationSec, sizeBytes: 30 * MB, metaTags: {}, ...over });
const book = (files, updatedAt = 1, metadata = {}) => ({ updatedAt, metadata, files });

/** Converter with a scriptable client; mutate `world` to change what ABS says. */
function setup(world, configOver = {}, { failurePath = null, now } = {}) {
  const logs = [];
  const log = (m) => logs.push(m);
  const calls = { encode: [], embed: [], details: 0, scan: 0 };
  const client = {
    getTasks: async () => ({ activeCount: 0, activeItemIds: new Set(), embedBusyItemIds: new Set() }),
    listLibraries: async () => [{ id: 'lib', name: 'Audiobooks' }],
    listItems: async (_id, kind) => ({ items: world[kind] || [], hasMore: false }),
    listItemIds: async () => ({ ids: [], hasMore: false, total: 0 }),
    scanItem: async () => { calls.scan++; if (world.scanError) throw world.scanError; },
    getItemDetails: async (id) => {
      calls.details++;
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
  const failures = new FailureTracker({ path: failurePath, maxFailures: config.maxConversionFailures, log });
  failures.load();
  const converter = new Converter({ config, client, failures, log, now });
  return { converter, failures, calls, logs, text: () => logs.join('\n') };
}

// ------------------------------------------------------------ silent data loss

test('A: parts moved out by an interrupted encode are never merged as if they were the whole book', async () => {
  const parts = [1, 2, 3, 4].map((n) => file(`${n}.mp3`, 1800));
  const world = { multi: [item('a')], details: { a: book(parts) } };
  const { converter, failures, calls, text } = setup(world);
  await converter.runCycle();
  // ABS died after moving two of four parts to its cache: no task, two parts left
  world.details.a = book(parts.slice(0, 2), 2);
  world.multi = [item('a', { updatedAt: 2, metadataKey: 'changed-by-rescan' })];
  await converter.runCycle();
  await converter.runCycle();
  assert.equal(calls.encode.length, 1, 'the half book must not be encoded');
  assert.equal(failures.isBlocked('a', 'another-key'), true);
  assert.match(text(), /wrong length: 2h 0m before, 1h 0m after.*cache\/items\/a/);
});

test('A: a single file truncated by an interrupted encode is blocked, not retried', async () => {
  const world = { single: [item('s')], details: { s: book([file('s.mp3', 36000)]) } };
  const { converter, calls } = setup(world, { convertNonM4b: true });
  await converter.runCycle();
  world.details.s = book([file('s.mp3', 7200, { sizeBytes: 5 * MB })], 2);
  world.single = [item('s', { updatedAt: 2 })];
  await converter.runCycle();
  await converter.runCycle();
  assert.equal(calls.encode.length, 1);
});

test('A: parts left beside the finished m4b (ABS could not move them) are not merged into it', async () => {
  const parts = [1, 2, 3].map((n) => file(`${n}.mp3`, 1800));
  const world = { multi: [item('a')], details: { a: book(parts) } };
  const { converter, calls } = setup(world);
  await converter.runCycle();
  world.details.a = book([file('x.m4b', 5400), parts[1], parts[2]], 2);
  await converter.runCycle();
  await converter.runCycle();
  assert.equal(calls.encode.length, 1);
});

test('A: without durations, a lone leftover mp3 is not taken for a finished merge', async () => {
  const world = { multi: [item('a')], details: { a: book([file('1.mp3', null), file('2.mp3', null)]) } };
  const { converter, failures, text } = setup(world);
  await converter.runCycle();
  world.details.a = book([file('1.mp3', null)], 2);
  world.multi = [];
  await converter.runCycle();
  assert.doesNotMatch(text(), /Conversion completed/);
  assert.equal(failures.isBlocked('a', 'k'), true);
});

test('B: a damaged book stays blocked across metadata edits and restarts, and is released once restored', async () => {
  const failurePath = path.join(tmpDir(), 'failures.json');
  const parts = [1, 2].map((n) => file(`${n}.mp3`, 1800));
  const world = { multi: [item('a')], details: { a: book(parts) } };
  const first = setup(world, {}, { failurePath });
  await first.converter.runCycle();
  world.details.a = book([parts[0], file('3.mp3', 60)], 2);
  world.multi = [item('a', { updatedAt: 2, metadataKey: 'edited' })];
  await first.converter.runCycle();

  const second = setup(world, {}, { failurePath });
  await second.converter.runCycle();
  await second.converter.runCycle();
  assert.equal(second.calls.encode.length, 0);
  assert.equal(second.calls.details, 1, 'checked once per book version, not every cycle');

  world.details.a = book(parts, 3);
  world.multi = [item('a', { updatedAt: 3, metadataKey: 'edited' })];
  await second.converter.runCycle();
  assert.match(second.text(), /back to its original length/);
  assert.equal(second.calls.encode.length, 1);
});

test('C: an embed that truncated the file, or left its temp copy, blocks the book', async () => {
  for (const after of [[file('s.m4b', 600)], [file('s.m4b', 600), file('s.tmp.m4b', 36000)]]) {
    const world = { single: [item('s')], details: { s: book([file('s.m4b', 36000)], 1, { title: 'T' }) } };
    const { converter, failures, calls, text } = setup(world, { embedMetadata: true });
    await converter.runCycle();
    assert.equal(calls.embed.length, 1);
    world.details.s = book(after, 2, { title: 'T' });
    world.multi = after.length > 1 ? [item('s', { updatedAt: 2 })] : [];
    world.single = after.length > 1 ? [] : [item('s', { updatedAt: 2 })];
    await converter.runCycle();
    await converter.runCycle();
    assert.equal(calls.encode.length + calls.embed.length, 1);
    assert.equal(failures.isBlocked('s', 'other'), true);
    assert.match(text(), /Metadata embed of "Book s" has the wrong length/);
  }
});

test('D: an implausibly low source bitrate never sets the encode bitrate', () => {
  const cap = { bitrateSource: false, bitrateKbps: 128, bitrateCapKbps: 64 };
  assert.equal(media.multiFileBitrate(cap, 3), 32);
  assert.equal(media.singleFileBitrate(cap, 3), 32);
  assert.equal(media.multiFileBitrate({ bitrateSource: true, bitrateKbps: null, bitrateCapKbps: null }, 3), 32);
  assert.equal(media.multiFileBitrate({ ...cap, bitrateCapKbps: 24 }, 3), 24, 'an explicit lower cap wins');
  assert.equal(media.multiFileBitrate(cap, 48), 48);
});

test('D: BITRATE given in bps (or absurdly low) is a config error', () => {
  const env = { DOMAIN: 'http://abs', LIBRARY_ID: 'l', TOKEN: 't' };
  assert.throws(() => loadConfig({ ...env, BITRATE: '128000' }), /BITRATE must be/);
  assert.throws(() => loadConfig({ ...env, BITRATE_CAP: '1k' }), /BITRATE_CAP must be/);
  assert.equal(loadConfig({ ...env, BITRATE: '64k' }).config.bitrateKbps, 64);
});

// ------------------------------------------------------------- duplicate work

test('E: audio files excluded in ABS are ignored, so a finished merge is not redone', async () => {
  const audio = (name, exclude) => ({ exclude, duration: 60, bitRate: 64000, metadata: { path: `/lib/x/${name}`, size: 1000 } });
  const data = { updatedAt: 1, media: { metadata: {}, audioFiles: [audio('x.m4b', false), audio('sample.mp3', true)] } };
  const { files } = await new AbsClient({}, { get: async () => ({ data }) }).getItemDetails('a');
  assert.deepEqual(files.map((f) => f.path), ['/lib/x/x.m4b']);

  // ABS's "multi" filter counts excluded files too, so the merged book stays listed
  const world = { multi: [item('a')], details: { a: book(files) } };
  const { converter, calls } = setup(world);
  await converter.runCycle();
  await converter.runCycle();
  assert.equal(calls.encode.length, 0);
  assert.equal(calls.details, 1);
});

test('F: a rescan ABS refused does not turn unchanged data into a failed encode', async () => {
  const world = { single: [item('s', { isFile: true })], details: { s: book([file('s.m4b', 3600)]) }, scanError: httpError(500) };
  const { converter, failures, calls } = setup(world, { convertSingleFiles: true });
  await converter.runCycle();
  await converter.runCycle();
  assert.equal(calls.encode.length, 1);
  assert.equal(failures.entries.has('s'), false);
  assert.equal(converter.scanCache.get(ENCODED, 's'), 64);
});

test('F: ABS saying the task failed settles it even when the rescan is refused', async () => {
  const world = { single: [item('s', { isFile: true })], details: { s: book([file('s.m4b', 3600)]) }, scanError: httpError(500) };
  const { converter, failures } = setup(world, { convertSingleFiles: true });
  await converter.runCycle();
  await converter.handleTaskFinished('s', { action: 'encode-m4b', isFailed: true, error: 'ffmpeg' });
  assert.equal(failures.entries.get('s').count, 1);
});

test('G: an encode that landed above the requested bitrate is not repeated', async () => {
  const world = { single: [item('s')], details: { s: book([file('s.m4b', 3600)]) } };
  const { converter, calls, text } = setup(world, { convertSingleFiles: true, bitrateCapKbps: 32 });
  await converter.runCycle();
  world.details.s = book([file('s.m4b', 3600, { bitrateKbps: 48, sizeBytes: 20 * MB })], 2);
  world.single = [item('s', { updatedAt: 2 })];
  await converter.runCycle();
  await converter.runCycle();
  assert.equal(calls.encode.length, 1);
  assert.match(text(), /was encoded at 48k but 32k was requested/);
});

// ---------------------------------------------------- one fault, many casualties

test('H: 401/403/404/429 on a start never count against the book; an access error ends the scan', async () => {
  for (const status of [401, 403, 404, 429]) {
    const ids = ['a', 'b', 'c'];
    const world = { multi: ids.map((id) => item(id)), details: Object.fromEntries(ids.map((id) => [id, book([file('1.mp3', 60), file('2.mp3', 60)])])), encodeError: httpError(status) };
    const { converter, failures, calls } = setup(world);
    await converter.runCycle();
    assert.equal(failures.entries.size, 0, `HTTP ${status}`);
    assert.equal(calls.encode.length, status === 404 ? 3 : 1, `HTTP ${status}`);
  }
});

test('H: a revoked key does not make outcome checks give up', async () => {
  const world = { multi: [item('a')], details: { a: book([file('1.mp3', 60), file('2.mp3', 60)]) } };
  const { converter } = setup(world);
  await converter.runCycle();
  world.scanError = httpError(401);
  for (let i = 0; i < 5; i++) await converter.runCycle();
  assert.ok(converter.pending.has('a'));
});

test('I: books ABS marks missing or invalid are left alone', async () => {
  const world = { multi: [item('a', { isMissing: true })], single: [item('s', { isMissing: true })], details: {} };
  const { converter, calls, logs } = setup(world, { convertNonM4b: true });
  await converter.runCycle();
  await converter.runCycle();
  assert.equal(calls.details + calls.encode.length, 0);
  assert.equal(logs.filter((l) => /missing or invalid/.test(l)).length, 2, 'once per book');

  const data = { results: ['isMissing', 'isInvalid'].map((flag) => ({ id: flag, [flag]: true, media: { metadata: { title: 'A' } } })), total: 2 };
  const { items } = await new AbsClient({}, { get: async () => ({ data }) }).listItems('lib', 'multi', 0);
  assert.deepEqual(items.map((i) => i.isMissing), [true, true]);
});

test('J: a scan stops after three unanswered requests instead of timing out on every book', async () => {
  const world = { single: Array.from({ length: 50 }, (_, i) => item(`s${i}`)), details: {}, detailsError: netError('ECONNABORTED') };
  const { converter, calls, text } = setup(world, { convertNonM4b: true });
  await converter.runCycle();
  assert.equal(calls.details, 3);
  assert.match(text(), /not answering/);
});

test('J: odd bodies for every item (a podcast library) do not end the scan for other libraries', async () => {
  const world = { single: Array.from({ length: 5 }, (_, i) => item(`p${i}`)), details: {}, detailsError: Object.assign(new Error('odd'), { code: 'EBADRESPONSE' }) };
  const { converter, calls } = setup(world, { convertNonM4b: true });
  await converter.runCycle();
  assert.equal(calls.details, 5);
});

test('J: scan results are saved page by page, so a killed cycle keeps its progress', async () => {
  const cachePath = path.join(tmpDir(), 'cache.json');
  const { converter } = setup({ details: {} });
  converter.scanCache = new ScanCache({ path: cachePath, fingerprint: 'f', log: () => {} });
  let page = 0;
  converter.client.listItems = async () => ({ items: [], hasMore: page++ === 0 });
  const pages = converter.libraryPages('lib', 'single', () => {});
  await pages.next();
  converter.scanCache.set(SINGLE_FILE, 'done', 7);
  await pages.next();
  assert.equal(JSON.parse(fs.readFileSync(cachePath, 'utf8')).singleFile.done, 7);
});

test('K: odd metadata on one book does not abort the cycle', async () => {
  const data = { updatedAt: 1, media: { metadata: { title: 'T', authors: [null], series: {}, narrators: 'x', genres: null }, audioFiles: [{ metadata: { path: 42 }, metaTags: 'x' }] } };
  const { files, metadata } = await new AbsClient({}, { get: async () => ({ data }) }).getItemDetails('a');
  assert.doesNotThrow(() => media.isM4bPath(files[0].path));
  assert.deepEqual(media.getMetadataDifferences(metadata, files[0].metaTags), ['title', 'album']);
});

// ----------------------------------------------------------- clocks and retries

test('L: a book "added" in the far future is not held (nor does it set a timer years ahead)', async () => {
  const now = new Date(2026, 11, 1);
  const world = { multi: [item('a', { addedAt: now.getTime() + 10 * 365 * 86400e3 })], details: { a: book([file('1.mp3', 60), file('2.mp3', 60)]) } };
  const { converter, calls } = setup(world, { newBookHoldMinutes: 30 }, { now: () => now });
  await converter.runCycle();
  assert.equal(converter.nextHoldEnd, null);
  assert.equal(calls.encode.length, 1);
});

test('M: only scheduled cycles count towards giving up on an outcome', async () => {
  const world = { multi: [item('a')], details: { a: book([file('1.mp3', 60), file('2.mp3', 60)]) } };
  const { converter } = setup(world);
  await converter.runCycle();
  world.details.a = book([], 2); // ABS's watcher hides a just-written file for ~10 s
  world.multi = [];
  for (let i = 0; i < 5; i++) await converter.handleTaskFinished('a', { action: 'encode-m4b' });
  for (let i = 0; i < 5; i++) await converter.runCycle({ backfill: true });
  assert.ok(converter.pending.has('a'));
  for (let i = 0; i < 3; i++) await converter.runCycle();
  assert.equal(converter.pending.has('a'), false);
});

test('N: a state file that cannot be moved aside stops startup instead of being overwritten', () => {
  assert.throws(() => moveAside(path.join(tmpDir(), 'gone.json'), 'corrupt', 'is unreadable', () => {}, 'scan cache file'), PersistError);
});

test('O: a notification is retried when Apprise was down, but not when it may have been delivered', async () => {
  const config = { appriseUrl: 'http://apprise/notify', appriseUrls: null, httpTimeoutMs: 1000 };
  const run = async (errors) => {
    let posts = 0;
    const http = { post: async () => { const e = errors[posts++]; if (e) throw e; } };
    const notify = createNotifier(config, () => {}, http, { retryDelaysMs: [0, 0] });
    await notify('x', 'failure');
    return posts;
  };
  assert.equal(await run([netError('ECONNREFUSED'), httpError(503)]), 3);
  assert.equal(await run([netError('ECONNABORTED')]), 1);
  assert.equal(await run([httpError(400)]), 1);
});

test('P: stopping ends the scan before the next start', async () => {
  const world = { multi: [item('a'), item('b')], details: { a: book([file('1.mp3', 60), file('2.mp3', 60)]), b: book([file('1.mp3', 60), file('2.mp3', 60)]) } };
  const { converter, calls } = setup(world);
  const encode = converter.client.encodeM4b;
  converter.client.encodeM4b = async (...args) => { await encode(...args); converter.stopping = true; };
  await converter.runCycle();
  assert.deepEqual(calls.encode.map((c) => c.id), ['a']);
});

test('Q: a repeated LIBRARY_ID is processed once', () => {
  assert.deepEqual(loadConfig({ DOMAIN: 'http://abs', LIBRARY_ID: 'a, b,a', TOKEN: 't' }).config.libraryIds, ['a', 'b']);
});
