'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Converter, describeSourceBitrate, progressBar, MAX_PAGES, MAX_OUTCOME_CHECKS } = require('../src/converter');
const { FailureTracker } = require('../src/failures');
const { PAGE_SIZE } = require('../src/abs-client');
const { ScanCache, SINGLE_FILE, SKIPPED_M4B, ENCODED, PENDING_ENCODES, PENDING_EMBEDS } = require('../src/scan-cache');
const fs = require('fs');
const os = require('os');
const path = require('path');

const httpError = (status, data = { error: 'x' }) => Object.assign(new Error(`status ${status}`), { response: { status, data } });
/** axios-style network errors: no response */
const netError = (code) => Object.assign(new Error(code), { code, isAxiosError: true });

/** In-memory stand-in for AbsClient */
function fakeClient({ multi = [], single = [], details = {}, tasks, others = [] } = {}) {
  const calls = { encode: [], embed: [], list: [], scan: [] };
  return {
    calls,
    encodeErrors: new Map(),
    async getTasks() {
      if (tasks instanceof Error) throw tasks;
      return tasks || { activeCount: 0, activeItemIds: new Set(), embedBusyItemIds: new Set() };
    },
    async listItems(libraryId, kind, page) {
      calls.list.push({ libraryId, kind, page });
      const all = kind === 'multi' ? multi : single;
      return { items: all.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE), hasMore: (page + 1) * PAGE_SIZE < all.length };
    },
    async listItemIds(libraryId, page) {
      if (this.listIdsError) throw this.listIdsError;
      const all = [...multi, ...single, ...others].map((i) => i.id);
      return { ids: all.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE), hasMore: (page + 1) * PAGE_SIZE < all.length };
    },
    async itemExists(id) { return [...multi, ...single, ...others].some((i) => i.id === id) && !this.deleted; },
    async getItemDetails(id) {
      if (!details[id]) throw new Error('not found');
      return details[id];
    },
    libraries: [{ id: 'lib', name: 'Audiobooks' }],
    async listLibraries() {
      if (this.libraries instanceof Error) throw this.libraries;
      return this.libraries;
    },
    async scanItem(id) {
      calls.scan.push(id);
      if (this.scanError) throw this.scanError;
    },
    async encodeM4b(id, kbps, codec, { mono } = {}) {
      if (this.encodeErrors.has(id)) throw this.encodeErrors.get(id);
      calls.encode.push({ id, kbps, codec, ...(mono ? { mono } : {}) });
    },
    async embedMetadata(id) { calls.embed.push(id); },
  };
}

const item = (id) => ({ id, title: `Book ${id}`, updatedAt: 1, isFile: false, metadataKey: `k-${id}` });
const mp3s = (n, kbps = 128) => ({
  updatedAt: 1, metadata: {}, files: Array.from({ length: n }, (_, i) => ({ path: `/lib/x/${i}.mp3`, codec: 'mp3', bitrateKbps: kbps, channels: 2, metaTags: {} })),
});

/**
 * Controllable clock for ETA and duration tests; starts at 2026-12-01 12:00:00 local.
 * @returns {{ now: () => Date, advance: (seconds: number) => void }}
 */
function fakeClock() {
  let t = new Date(2026, 11, 1, 12, 0, 0).getTime();
  return { now: () => new Date(t), advance: (seconds) => { t += seconds * 1000; } };
}

function setup(clientOptions, configOver = {}, scanCacheOptions = null, now = undefined) {
  const logs = [];
  const log = (m) => logs.push(m);
  const config = {
    libraryIds: ['lib'], maxParallelConversions: 2, bitrateSource: false, bitrateKbps: 128, bitrateCapKbps: 64,
    codec: null, maxConversionFailures: 2, conversionLogPath: null, embedMetadata: false, convertSingleFiles: false,
    convertNonM4b: false, doNotMergeM4b: false, singleFileCheckBudget: 100, maxPendingEmbeds: 10, ...configOver,
  };
  const client = fakeClient(clientOptions);
  const failures = new FailureTracker({ path: null, maxFailures: config.maxConversionFailures, log });
  const scanCache = scanCacheOptions ? new ScanCache({ ...scanCacheOptions, log }) : undefined;
  if (scanCache) scanCache.load();
  return { converter: new Converter({ config, client, failures, scanCache, log, now }), client, failures, logs };
}

test('a rejected encode does not use a slot and counts as a failure', async () => {
  const { converter, client, failures } = setup({
    multi: [item('a'), item('b'), item('c')],
    details: { a: mp3s(3), b: mp3s(3), c: mp3s(3) },
  });
  client.encodeErrors.set('a', httpError(400));
  await converter.runCycle();
  assert.deepEqual(client.calls.encode.map((c) => c.id), ['b', 'c']);
  assert.equal(failures.entries.get('a').count, 1);
});

test('a 5xx/network error on encode does not count as a failure', async () => {
  const { converter, client, failures } = setup({ multi: [item('a')], details: { a: mp3s(2) } });
  client.encodeErrors.set('a', httpError(503));
  await converter.runCycle();
  assert.equal(failures.entries.has('a'), false);
});

test('items awaiting an outcome check are not encoded again', async () => {
  const { converter, client } = setup({ multi: [item('a')], details: { a: mp3s(2) } });
  await converter.runCycle();
  assert.equal(client.calls.encode.length, 1);
  // Task gone from the list but the outcome fetch fails → stays pending
  const original = client.getItemDetails;
  client.getItemDetails = async () => { throw new Error('timeout'); };
  await converter.runCycle();
  client.getItemDetails = original;
  assert.equal(client.calls.encode.length, 1);
  assert.ok(converter.pending.has('a'));
});

test('successful outcome clears pending and failures; bitrate uses min(source, cap)', async () => {
  const { converter, client, failures } = setup({ multi: [item('a')], details: { a: mp3s(2, 48) } });
  failures.record('a', 'Book a', 'k-a');
  await converter.runCycle();
  assert.equal(client.calls.encode[0].kbps, 48);
  // After a successful merge ABS no longer lists the book as multi-file
  client.listItems = async () => ({ items: [], hasMore: false });
  client.getItemDetails = async () => ({ updatedAt: 2, metadata: {}, files: [{ path: '/lib/x/a.m4b', codec: 'aac', bitrateKbps: 48, metaTags: {} }] });
  await converter.runCycle();
  assert.equal(converter.pending.has('a'), false);
  assert.equal(failures.entries.has('a'), false);
});

test('pages through multi-file items until slots are filled', async () => {
  const blocked = Array.from({ length: PAGE_SIZE }, (_, i) => item(`blocked${i}`));
  const details = { fresh: mp3s(2) };
  const { converter, client, failures } = setup({ multi: [...blocked, item('fresh')], details });
  for (const b of blocked) { failures.record(b.id, b.title, b.metadataKey); failures.record(b.id, b.title, b.metadataKey); }
  await converter.runCycle();
  assert.deepEqual(client.calls.encode.map((c) => c.id), ['fresh']);
  assert.deepEqual(client.calls.list.map((c) => c.page), [0, 1]);
});

test('skips the whole cycle when the task list is unavailable', async () => {
  const { converter, client, logs } = setup({ multi: [item('a')], details: { a: mp3s(2) }, tasks: new Error('down') });
  await converter.runCycle();
  assert.equal(client.calls.encode.length, 0);
  assert.match(logs.join('\n'), /skipping this cycle/);
});

test('DO_NOT_MERGE_M4B skips books with m4b parts and remembers them', async () => {
  const withM4b = { updatedAt: 1, metadata: {}, files: [{ path: '/x/1.m4b' }, { path: '/x/2.m4b' }] };
  const { converter, client } = setup({ multi: [item('a')], details: { a: withM4b } }, { doNotMergeM4b: true });
  await converter.runCycle();
  assert.equal(client.calls.encode.length, 0);
  assert.equal(converter.scanCache.get(SKIPPED_M4B, 'a'), 1);
});

test('the DO_NOT_MERGE_M4B skip line shows file count and total size', async () => {
  const MiB = 1024 ** 2;
  const sized = { updatedAt: 1, metadata: {}, files: [{ path: '/x/1.m4b', sizeBytes: 300 * MiB }, { path: '/x/2.mp3', sizeBytes: 80 * MiB }] };
  const unsized = { updatedAt: 1, metadata: {}, files: [{ path: '/x/1.m4b', sizeBytes: 300 * MiB }, { path: '/x/2.mp3' }] };
  const { converter, logs } = setup({ multi: [item('a'), item('b')], details: { a: sized, b: unsized } }, { doNotMergeM4b: true });
  await converter.runCycle();
  assert.ok(logs.some((l) => l.endsWith('Skipping (contains an m4b file): Book a (2 files, 380.0 MB)')), logs.join('\n'));
  assert.ok(logs.some((l) => l.endsWith('Skipping (contains an m4b file): Book b (2 files, size unknown)')), logs.join('\n'));
});

test('single-file conversion uses leftover slots and never upscales', async () => {
  const single = { updatedAt: 1, metadata: {}, files: [{ path: '/x/a.mp3', codec: 'mp3', bitrateKbps: 32, metaTags: {} }] };
  const { converter, client } = setup({ single: [item('s')], details: { s: single } }, { convertNonM4b: true });
  await converter.runCycle();
  assert.deepEqual(client.calls.encode, [{ id: 's', kbps: 32, codec: null }]);
});

test('metadata embed is started when tags differ', async () => {
  const single = { updatedAt: 1, metadata: { title: 'New' }, files: [{ path: '/x/a.m4b', bitrateKbps: 64, metaTags: { tagTitle: 'Old' } }] };
  const { converter, client } = setup({ single: [item('s')], details: { s: single } }, { embedMetadata: true });
  await converter.runCycle();
  assert.deepEqual(client.calls.embed, ['s']);
  assert.equal(converter.pending.get('s').embed, true);
});

// A single-file m4b already at target with matching tags: needs nothing
const doneM4b = () => ({ updatedAt: 1, metadata: {}, files: [{ path: '/x/a.m4b', codec: 'aac', bitrateKbps: 64, metaTags: {} }] });
const cacheFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'abs-scan-')), 'scan-cache.json');

test('scan cache survives a restart, so unchanged books are not re-inspected', async () => {
  const file = cacheFile();
  const single = Array.from({ length: 3 }, (_, i) => item(`s${i}`));
  const details = Object.fromEntries(single.map((s) => [s.id, doneM4b()]));
  const opts = { path: file, fingerprint: 'f1' };

  const first = setup({ single, details }, { convertSingleFiles: true }, opts);
  await first.converter.runCycle();
  assert.match(first.logs.join('\n'), /checked 3 book\(s\)/);
  assert.equal(fs.existsSync(file), true);

  // "Restart": fresh converter + cache loaded from the same file
  const second = setup({ single, details }, { convertSingleFiles: true }, opts);
  let fetched = 0;
  const original = second.client.getItemDetails.bind(second.client);
  second.client.getItemDetails = async (id) => { fetched++; return original(id); };
  await second.converter.runCycle();
  assert.equal(fetched, 0);
  assert.doesNotMatch(second.logs.join('\n'), /Single-file scan/);
});

test('a book changed in Audiobookshelf is re-inspected despite the cache', async () => {
  const file = cacheFile();
  const opts = { path: file, fingerprint: 'f1' };
  const first = setup({ single: [item('s')], details: { s: doneM4b() } }, { convertSingleFiles: true }, opts);
  await first.converter.runCycle();

  const changed = { ...item('s'), updatedAt: 2 };
  const second = setup({ single: [changed], details: { s: doneM4b() } }, { convertSingleFiles: true }, opts);
  await second.converter.runCycle();
  assert.match(second.logs.join('\n'), /checked 1 book\(s\)/);
});

test('changed conversion settings discard the persisted cache', async () => {
  const file = cacheFile();
  const first = setup({ single: [item('s')], details: { s: doneM4b() } }, { convertSingleFiles: true }, { path: file, fingerprint: 'old' });
  await first.converter.runCycle();

  const second = setup({ single: [item('s')], details: { s: doneM4b() } }, { convertSingleFiles: true }, { path: file, fingerprint: 'new' });
  await second.converter.runCycle();
  const text = second.logs.join('\n');
  assert.match(text, /settings or cache rules changed/);
  assert.match(text, /checked 1 book\(s\)/);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).fingerprint, 'new');
});

test('a completed conversion forgets the cached single-file entry', async () => {
  const { converter } = setup({ multi: [item('a')], details: { a: mp3s(2) } });
  converter.scanCache.set(SINGLE_FILE, 'a', 1);
  await converter.runCycle();
  converter.client.listItems = async () => ({ items: [], hasMore: false });
  converter.client.getItemDetails = async () => ({ updatedAt: 2, metadata: {}, files: [{ path: '/x/a.m4b', codec: 'aac', bitrateKbps: 64, metaTags: {} }] });
  await converter.runCycle();
  assert.equal(converter.scanCache.get(SINGLE_FILE, 'a'), undefined);
});

// Regression: ABS kept reporting 126k for books already encoded to 64k, so
// they were re-encoded 64k→64k every cycle.
const staleSingle = (updatedAt) => ({
  updatedAt, metadata: {}, files: [{ path: '/x/a.m4b', codec: 'aac', bitrateKbps: 126, reportedKbps: 126, metaTags: {} }],
});
const capConfig = { convertSingleFiles: true, convertNonM4b: true, bitrateCapKbps: 64 };

test('a book is not re-encoded when Audiobookshelf keeps reporting a stale bitrate', async () => {
  const { converter, client, logs } = setup({ single: [item('s')], details: { s: staleSingle(1) } }, capConfig);
  await converter.runCycle();
  assert.deepEqual(client.calls.encode, [{ id: 's', kbps: 64, codec: null }]);
  assert.equal(converter.scanCache.get(ENCODED, 's'), 64);

  // Outcome check succeeds on a size-corrected file, then ABS reverts to the stale figure
  client.getItemDetails = async () => ({ updatedAt: 2, metadata: {}, files: [{ path: '/x/a.m4b', codec: 'aac', bitrateKbps: 65, metaTags: {} }] });
  await converter.runCycle();
  client.getItemDetails = async () => staleSingle(3);
  client.listItems = async (libraryId, kind) => ({ items: kind === 'single' ? [{ ...item('s'), updatedAt: 3 }] : [], hasMore: false });
  await converter.runCycle();
  await converter.runCycle();

  assert.equal(client.calls.encode.length, 1);
  assert.match(logs.join('\n'), /already encoded at 64k by this converter/);
});

const encodedM4b = (updatedAt) => ({
  updatedAt, metadata: {}, files: [{ path: '/x/a.m4b', codec: 'aac', bitrateKbps: 65, reportedKbps: 65, sizeBytes: 100, metaTags: {} }],
});

test('a pending encode survives a restart and its success is still logged', async () => {
  const opts = { path: cacheFile(), fingerprint: 'f1' };
  const first = setup({ single: [item('s')], details: { s: staleSingle(1) } }, capConfig, opts);
  await first.converter.runCycle();
  assert.equal(first.client.calls.encode.length, 1);
  assert.equal(first.converter.scanCache.get(PENDING_ENCODES, 's').requestedKbps, 64);

  // Container restarts before the outcome is checked; the encode landed
  const second = setup({ single: [{ ...item('s'), updatedAt: 2 }], details: { s: encodedM4b(2) } }, capConfig, opts);
  assert.match(second.logs.join('\n'), /Resuming outcome checks for 1 encode\(s\)/);
  assert.ok(second.converter.pending.has('s'));
  await second.converter.runCycle();
  assert.equal(second.client.calls.encode.length, 0);
  assert.match(second.logs.join('\n'), /Conversion completed: Book s/);
  assert.equal(second.converter.scanCache.get(PENDING_ENCODES, 's'), undefined);

  // ...and the cleared entry is gone from disk too
  const third = setup({ single: [] }, capConfig, opts);
  assert.equal(third.converter.pending.size, 0);
});

test('a restored encode that is still running is waited for', async () => {
  const opts = { path: cacheFile(), fingerprint: 'f1' };
  const first = setup({ single: [item('s')], details: { s: staleSingle(1) } }, capConfig, opts);
  await first.converter.runCycle();

  const running = { activeCount: 1, activeItemIds: new Set(['s']), embedBusyItemIds: new Set() };
  const second = setup({ single: [item('s')], details: { s: staleSingle(1) }, tasks: running }, capConfig, opts);
  await second.converter.runCycle();
  assert.equal(second.client.calls.scan.length, 0);
  assert.ok(second.converter.pending.has('s'));
  assert.equal(second.client.calls.encode.length, 0);
});

test('a restart followed by a failed encode retries the book instead of trusting the record', async () => {
  const opts = { path: cacheFile(), fingerprint: 'f1' };
  const mp3 = (updatedAt) => ({ updatedAt, metadata: {}, files: [{ path: '/x/a.mp3', codec: 'mp3', bitrateKbps: 128, metaTags: {} }] });
  const first = setup({ single: [item('s')], details: { s: mp3(1) } }, capConfig, opts);
  await first.converter.runCycle();
  assert.equal(first.client.calls.encode.length, 1);

  // Restart; ABS lost the encode, the book is still the original mp3
  const second = setup({ single: [{ ...item('s'), updatedAt: 2 }], details: { s: mp3(2) } }, capConfig, opts);
  await second.converter.runCycle();
  assert.equal(second.failures.entries.get('s').count, 1);
  assert.deepEqual(second.client.calls.encode, [{ id: 's', kbps: 64, codec: null }]);
});

test('an encoded record for a file that is not m4b is ignored (no pending entry to resolve it)', async () => {
  const opts = { path: cacheFile(), fingerprint: 'f1' };
  fs.writeFileSync(opts.path, JSON.stringify({ version: 1, fingerprint: 'f1', encoded: { s: 64 } }));
  const mp3 = { updatedAt: 1, metadata: {}, files: [{ path: '/x/a.mp3', codec: 'mp3', bitrateKbps: 128, metaTags: {} }] };
  const { converter, client, logs } = setup({ single: [item('s')], details: { s: mp3 } }, capConfig, opts);
  await converter.runCycle();
  assert.match(logs.join('\n'), /Ignoring the record that "Book s" was encoded at 64k: it is still \/x\/a\.mp3/);
  assert.deepEqual(client.calls.encode, [{ id: 's', kbps: 64, codec: null }]);
});

test('malformed pending entries in the cache file are dropped', () => {
  const opts = { path: cacheFile(), fingerprint: 'f1' };
  fs.writeFileSync(opts.path, JSON.stringify({ version: 1, fingerprint: 'f1', pendingEncodes: { a: { title: 'x' }, b: 5, c: { title: 'C', libraryId: 'lib', startedAt: '2026-01-01T00:00:00.000Z', requestedKbps: 64 } } }));
  const { converter } = setup({}, capConfig, opts);
  assert.deepEqual([...converter.pending.keys()], ['c']);
  assert.equal(converter.scanCache.get(PENDING_ENCODES, 'a'), undefined);
});

test('a new single-file m4b at target is skipped once, with the full reason', async () => {
  const { converter, logs } = setup({ single: [item('s')], details: { s: doneM4b() } }, { convertSingleFiles: true, convertNonM4b: true });
  await converter.runCycle();
  await converter.runCycle();
  const lines = logs.filter((l) => l.includes('Single-file skip: Book s'));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /single audio file, already m4b, within target 64k \(\+10% tolerance\)/);
});

test('the skip reason does not claim "within target" for a book above target', async () => {
  const { converter, logs } = setup({ single: [item('s')], details: { s: staleSingle(1) } }, capConfig);
  converter.scanCache.set(ENCODED, 's', 64);
  await converter.runCycle();
  const line = logs.find((l) => l.includes('Single-file skip: Book s'));
  assert.match(line, /already encoded at 64k by this converter/);
  assert.doesNotMatch(line, /within target/);
});

test('a failed encode clears the record so the book is retried', async () => {
  const { converter, client, failures } = setup({ single: [item('s')], details: { s: staleSingle(1) } }, capConfig);
  await converter.runCycle();
  assert.equal(converter.scanCache.get(ENCODED, 's'), 64);

  // Task finished but the file is untouched (encode failed in ABS). The
  // outcome check drops the record, so the same cycle's scan retries it.
  const deleted = [];
  const originalDelete = converter.scanCache.delete.bind(converter.scanCache);
  converter.scanCache.delete = (ns, id) => { deleted.push([ns, id]); originalDelete(ns, id); };
  await converter.runCycle();
  assert.deepEqual(deleted.filter(([ns]) => ns === ENCODED), [[ENCODED, 's']]);
  assert.equal(failures.entries.get('s').count, 1);
  assert.equal(client.calls.encode.length, 2);
  assert.equal(converter.scanCache.get(ENCODED, 's'), 64); // re-recorded by the retry
});

test('a retried conversion logs which try it is, a first attempt does not', async () => {
  const { converter, failures, logs } = setup({ single: [item('s')], details: { s: staleSingle(1) } }, capConfig);
  await converter.runCycle();
  assert.ok(logs.some((l) => l.includes('Starting single-file conversion: Book s')));

  // The first encode failed in ABS (file untouched), so the retry is try 2
  await converter.runCycle();
  assert.equal(failures.entries.get('s').count, 1);
  assert.ok(logs.some((l) => l.includes('Starting single-file conversion (Try 2/2): Book s')));
});

test('an idle cycle says there is nothing to convert, without a zero-count summary', async () => {
  const { converter, logs } = setup({}, { embedMetadata: true });
  await converter.runCycle();
  assert.ok(logs.includes('No audiobooks to convert'));
  assert.ok(!logs.some((l) => /Conversion cycle complete|No multi-file audiobooks/.test(l)));
});

test('new books that need nothing log their skip reason, then "No audiobooks to convert"', async () => {
  const { converter, logs } = setup({ single: [item('s')], details: { s: doneM4b() } }, { convertSingleFiles: true, convertNonM4b: true });
  await converter.runCycle();
  const skipAt = logs.findIndex((l) => l.includes('Single-file skip: Book s'));
  assert.match(logs[skipAt], /single audio file, already m4b, within target 64k/);
  assert.ok(logs.indexOf('No audiobooks to convert') > skipAt);
});

test('a cycle that starts work still logs the counts', async () => {
  const { converter, logs } = setup({ multi: [item('a')], details: { a: mp3s(2) } });
  await converter.runCycle();
  assert.ok(logs.includes('Conversion cycle complete: 1 conversion(s) started'));
  assert.ok(!logs.includes('No audiobooks to convert'));
});

test('PRUNE_DELETED forgets cache and failure entries for books no longer in ABS, and reports it', async () => {
  const { converter, failures, logs } = setup({ single: [item('s')], details: { s: doneM4b() } }, { convertSingleFiles: true, pruneDeleted: true });
  converter.scanCache.set(SINGLE_FILE, 'gone', 1);
  converter.scanCache.set(SKIPPED_M4B, 'gone', 1);
  converter.scanCache.set(ENCODED, 'gone', 64);
  failures.record('gone', 'Gone', 'k');
  await converter.runCycle();
  assert.equal(converter.scanCache.get(SINGLE_FILE, 'gone'), undefined);
  assert.equal(converter.scanCache.get(SKIPPED_M4B, 'gone'), undefined);
  assert.equal(converter.scanCache.get(ENCODED, 'gone'), undefined);
  assert.equal(failures.entries.has('gone'), false);
  assert.equal(converter.scanCache.get(SINGLE_FILE, 's'), 1); // still in the library
  assert.ok(logs.includes('No audiobooks to convert (pruned 1 deleted book(s))'));
});

test('PRUNE_DELETED is added to the cycle summary when work started', async () => {
  const { converter, logs } = setup({ multi: [item('a')], details: { a: mp3s(2) } }, { pruneDeleted: true });
  converter.scanCache.set(SINGLE_FILE, 'gone', 1);
  await converter.runCycle();
  assert.ok(logs.includes('Conversion cycle complete: 1 conversion(s) started, pruned 1 deleted book(s)'));
});

test('pruning keeps books that are still listed even without a title, and books with work in flight', async () => {
  const { converter } = setup({ multi: [item('a')], details: { a: mp3s(2) }, others: [{ id: 'untitled' }] }, { pruneDeleted: true });
  await converter.runCycle(); // starts 'a', which is now pending
  converter.scanCache.set(SINGLE_FILE, 'untitled', 1);
  converter.client.listItemIds = async () => ({ ids: ['untitled'], hasMore: false }); // 'a' vanished mid-encode
  await converter.runCycle();
  assert.equal(converter.scanCache.get(SINGLE_FILE, 'untitled'), 1);
  assert.equal(converter.scanCache.get(ENCODED, 'a'), 64); // pending: its outcome check handles a 404
});

test('pruning is skipped when the listing fails or comes back empty', async () => {
  const { converter, client, logs } = setup({}, { pruneDeleted: true });
  converter.scanCache.set(SINGLE_FILE, 'x', 1);
  await converter.runCycle(); // empty listing
  assert.equal(converter.scanCache.get(SINGLE_FILE, 'x'), 1);
  client.listItemIds = async () => { throw new Error('boom'); };
  await converter.runCycle();
  assert.equal(converter.scanCache.get(SINGLE_FILE, 'x'), 1);
  assert.ok(logs.some((l) => l.includes('could not list the library to prune deleted books')));
  assert.ok(!logs.some((l) => l.includes('pruned')));
});

test('nothing is pruned when PRUNE_DELETED is off', async () => {
  const { converter } = setup({ single: [item('s')], details: { s: doneM4b() } }, { convertSingleFiles: true, pruneDeleted: false });
  converter.scanCache.set(SINGLE_FILE, 'gone', 1);
  await converter.runCycle();
  assert.equal(converter.scanCache.get(SINGLE_FILE, 'gone'), 1);
});

test('describeSourceBitrate flags a disagreeing Audiobookshelf value', () => {
  assert.equal(describeSourceBitrate({ bitrateKbps: 66, reportedKbps: 126 }), '66k (Audiobookshelf reports 126k)');
  assert.equal(describeSourceBitrate({ bitrateKbps: 64, reportedKbps: 66 }), '64k');
  assert.equal(describeSourceBitrate({ bitrateKbps: null, reportedKbps: null }), 'unknown');
});

test('log lines are labelled with library name and short id', async () => {
  const { converter, logs } = setup({ multi: [item('a')], details: { a: mp3s(2) } }, { libraryIds: ['lib-0123456789'] });
  converter.client.libraries = [{ id: 'lib-0123456789', name: 'Audiobooks' }];
  await converter.runCycle();
  const text = logs.join('\n');
  assert.match(text, /Libraries: \[Audiobooks lib-0123\]/);
  assert.match(text, /\[Audiobooks lib-0123\] Starting conversion: Book a/);
  assert.match(text, /\[Audiobooks lib-0123\] No multi-file|\[Audiobooks lib-0123\] Starting/);
  assert.equal(converter.pending.get('a').libraryId, 'lib-0123456789');
});

test('unknown library IDs are warned about; failed lookups fall back to short IDs and retry', async () => {
  const { converter, client, logs } = setup({}, { libraryIds: ['missing-library-id'] });
  client.libraries = new Error('down');
  await converter.runCycle();
  assert.match(logs.join('\n'), /Could not read library names/);
  assert.equal(converter.libraryLabel('missing-library-id'), 'missing-');
  client.libraries = [{ id: 'other', name: 'Other' }];
  await converter.runCycle();
  assert.match(logs.join('\n'), /library missing-library-id was not found/);
  assert.equal(converter.libraryLabel('missing-library-id'), 'missing-');
});

test('single-file summaries are reported per library', async () => {
  const done = (id) => [id, { updatedAt: 1, metadata: {}, files: [{ path: `/x/${id}.m4b`, codec: 'aac', bitrateKbps: 64, metaTags: {} }] }];
  const { converter, client, logs } = setup({ details: Object.fromEntries([done('a'), done('b')]) }, { libraryIds: ['L1', 'L2'], convertSingleFiles: true });
  client.libraries = [{ id: 'L1', name: 'One' }, { id: 'L2', name: 'Two' }];
  client.listItems = async (libraryId, kind, page) => ({ items: kind === 'single' && page === 0 ? [item(libraryId === 'L1' ? 'a' : 'b')] : [], hasMore: false });
  await converter.runCycle();
  const text = logs.join('\n');
  assert.match(text, /\[One L1\] Single-file scan: checked 1 book/);
  assert.match(text, /\[Two L2\] Single-file scan: checked 1 book/);
});

test('progress is logged at 33% and 66% only, for books this converter started', async () => {
  // A stopped clock: no time has passed, so no ETA (covered by its own tests)
  const { converter, logs } = setup({ multi: [item('a'), item('b')], details: { a: mp3s(2), b: mp3s(2) } }, {}, null, fakeClock().now);
  await converter.runCycle();
  for (const p of [3, 32.9, 33, 40, 65, 70, 99, 100]) converter.reportProgress('a', p);
  converter.reportProgress('b', 80); // one jump past both milestones logs once
  converter.reportProgress('someone-elses-item', 50);
  const lines = logs.filter((l) => /Encoding: /.test(l));
  assert.deepEqual(lines, [
    '[Audiobooks lib] Encoding: Book a ███░░░░░░░ 33%',
    '[Audiobooks lib] Encoding: Book a ███████░░░ 66%',
    '[Audiobooks lib] Encoding: Book b ███████░░░ 66%',
  ]);
  assert.equal(progressBar(70), '███████░░░ 70%');
});

test('the encode outcome check rescans the item first, and survives a rescan error', async () => {
  const { converter, client, failures } = setup({ single: [item('s')], details: { s: staleSingle(1) } }, capConfig);
  await converter.runCycle();
  // ABS only shows the new 64k file after a rescan
  client.scanItem = async (id) => {
    client.calls.scan.push(id);
    client.getItemDetails = async () => ({ updatedAt: 2, metadata: {}, files: [{ path: '/x/a.m4b', codec: 'aac', bitrateKbps: 64, metaTags: {} }] });
  };
  await converter.runCycle();
  assert.deepEqual(client.calls.scan, ['s']);
  assert.equal(converter.pending.has('s'), false);
  assert.equal(failures.entries.has('s'), false);
  assert.equal(converter.scanCache.get(ENCODED, 's'), 64);

  const second = setup({ multi: [item('m')], details: { m: mp3s(2) } });
  await second.converter.runCycle();
  // ABS answers 500 when asked to rescan an item stored in the library root
  second.client.scanError = httpError(500);
  second.client.listItems = async () => ({ items: [], hasMore: false });
  second.client.getItemDetails = async () => ({ updatedAt: 2, metadata: {}, files: [{ path: '/x/m.m4b', codec: 'aac', bitrateKbps: 64, metaTags: {} }] });
  await second.converter.runCycle();
  assert.equal(second.converter.pending.has('m'), false);
  assert.equal(second.failures.entries.has('m'), false);
});

// ABS has replaced the file: one 64k m4b
const encodedDetails = () => ({ updatedAt: 2, metadata: {}, files: [{ path: '/x/a.m4b', codec: 'aac', bitrateKbps: 64, metaTags: {} }] });

test('task_finished logs the completion right away, four lines per book in total', async () => {
  const { converter, client, logs } = setup({ single: [item('s')], details: { s: staleSingle(1) } }, capConfig);
  await converter.runCycle();
  converter.reportProgress('s', 40);
  converter.reportProgress('s', 90);
  client.getItemDetails = async () => encodedDetails();
  await converter.handleTaskFinished('s', { action: 'encode-m4b', isFinished: true });

  const bookLines = logs.filter((l) => /Book s/.test(l) && !/Single-file scan|Conversion cycle/.test(l));
  assert.equal(bookLines.length, 4);
  assert.match(bookLines[0], /Starting single-file conversion: Book s/);
  assert.match(bookLines[1], /Encoding: Book s .* 33%/);
  assert.match(bookLines[2], /Encoding: Book s .* 66%/);
  assert.match(bookLines[3], /Conversion completed: Book s/);
  assert.equal(converter.pending.has('s'), false);

  // The next cycle doesn't report it again
  client.listItems = async () => ({ items: [], hasMore: false });
  await converter.runCycle();
  assert.equal(logs.filter((l) => /Conversion completed/.test(l)).length, 1);
});

test('a cycle overlapping task_finished checks the outcome once', async () => {
  const { converter, client, logs } = setup({ multi: [item('a')], details: { a: mp3s(2) } });
  await converter.runCycle();
  client.listItems = async () => ({ items: [], hasMore: false });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  client.getItemDetails = async () => { await gate; return encodedDetails(); };
  const fromSocket = converter.handleTaskFinished('a', {});
  const fromCycle = converter.runCycle();
  release();
  await Promise.all([fromSocket, fromCycle]);
  assert.equal(logs.filter((l) => /Conversion completed/.test(l)).length, 1);
});

test('task_finished ignores unknown items; a failed task is reported', async () => {
  const { converter, client, failures, logs } = setup({ multi: [item('a')], details: { a: mp3s(2) } });
  await converter.handleTaskFinished('nobody', {});
  await converter.runCycle();
  // ABS failed: the item still has its original two files
  await converter.handleTaskFinished('a', { isFailed: true, error: 'Failed to move m4b file' });
  assert.match(logs.join('\n'), /reported the encode of "Book a" as failed: Failed to move m4b file/);
  assert.equal(failures.entries.get('a').count, 1);
  assert.equal(converter.pending.has('a'), false);
  assert.equal(client.calls.encode.length, 1);
});

// ------------------------------------------------ embed completion, sizes, batch summary

const MB = 1024 ** 2;
/** Single m4b whose embedded title differs from ABS */
const untaggedM4b = (tagTitle = 'Old') => ({
  updatedAt: 1, metadata: { title: 'New' }, files: [{ path: '/x/a.m4b', codec: 'aac', bitrateKbps: 64, sizeBytes: 100 * MB, metaTags: { tagTitle, tagAlbum: tagTitle } }],
});

test('task_finished logs a metadata embed as done right away', async () => {
  const { converter, client, logs } = setup({ single: [item('e')], details: { e: untaggedM4b() } }, { embedMetadata: true });
  await converter.runCycle();
  converter.reportProgress('e', 40);
  converter.reportProgress('e', 70);
  // After the rescan ABS reads the new tags
  client.getItemDetails = async () => untaggedM4b('New');
  const batchDone = await converter.handleTaskFinished('e', { action: 'embed-metadata', isFinished: true });

  const bookLines = logs.filter((l) => /Book e/.test(l) && !/Single-file scan|Conversion cycle/.test(l));
  assert.equal(bookLines.length, 4);
  assert.match(bookLines[0], /Starting metadata embed: Book e/);
  assert.match(bookLines[1], /Embedding metadata: Book e .* 33%/);
  assert.match(bookLines[2], /Embedding metadata: Book e .* 66%/);
  assert.match(bookLines[3], /Metadata embedded: Book e \(updated: title, album\)/);
  assert.deepEqual(client.calls.scan, ['e']);
  assert.equal(converter.pending.has('e'), false);
  assert.equal(batchDone, true);

  // The next cycle neither reports nor re-checks it
  client.listItems = async () => ({ items: [], hasMore: false });
  await converter.runCycle();
  assert.equal(logs.filter((l) => /Metadata embedded/.test(l)).length, 1);
  assert.deepEqual(client.calls.scan, ['e']);
});

test('a failed embed reported by task_finished is logged and counted', async () => {
  const { converter, failures, logs } = setup({ single: [item('e')], details: { e: untaggedM4b() } }, { embedMetadata: true });
  await converter.runCycle();
  await converter.handleTaskFinished('e', { isFailed: true, error: 'ffmpeg exited with code 1' });
  const text = logs.join('\n');
  assert.match(text, /reported the metadata embed of "Book e" as failed: ffmpeg exited with code 1/);
  assert.match(text, /Metadata embed for "Book e" did not apply, still differs in: title, album/);
  assert.equal(failures.entries.get('e').count, 1);
  assert.equal(converter.pending.has('e'), false);
});

test('a cycle overlapping an embed task_finished checks it once', async () => {
  const { converter, client, logs } = setup({ single: [item('e')], details: { e: untaggedM4b() } }, { embedMetadata: true });
  await converter.runCycle();
  client.listItems = async () => ({ items: [], hasMore: false });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  client.getItemDetails = async () => { await gate; return untaggedM4b('New'); };
  const fromSocket = converter.handleTaskFinished('e', {});
  const fromCycle = converter.runCycle();
  release();
  await Promise.all([fromSocket, fromCycle]);
  assert.equal(logs.filter((l) => /Metadata embedded/.test(l)).length, 1);
  assert.deepEqual(client.calls.scan, ['e']);
});

test('the completion line shows before and after file size and how long it took', async () => {
  const clock = fakeClock();
  const before = { updatedAt: 1, metadata: {}, files: [{ path: '/x/a.m4b', codec: 'aac', bitrateKbps: 128, sizeBytes: 400 * MB, metaTags: {} }] };
  const { converter, client, logs } = setup({ single: [item('s')], details: { s: before } }, capConfig, null, clock.now);
  await converter.runCycle();
  clock.advance(269);
  client.getItemDetails = async () => ({ updatedAt: 2, metadata: {}, files: [{ path: '/x/a.m4b', codec: 'aac', bitrateKbps: 64, sizeBytes: 200 * MB, metaTags: {} }] });
  await converter.handleTaskFinished('s', {});
  assert.ok(logs.includes(
    '[Audiobooks lib] Conversion completed: Book s (1 file(s), aac @ 128k -> aac @ 64k), 400.0 MB -> 200.0 MB, 200.0 MB (50%) smaller, took 4m 29s',
  ));
});

test('start lines show the total size of the files being converted', async () => {
  const multi = mp3s(3);
  multi.files.forEach((f) => { f.sizeBytes = 100 * MB; });
  const single = { updatedAt: 1, metadata: {}, files: [{ path: '/x/a.m4b', codec: 'aac', bitrateKbps: 128, sizeBytes: 400 * MB, metaTags: {} }] };
  const { converter, logs } = setup({ multi: [item('a')], single: [item('s')], details: { a: multi, s: single } }, capConfig);
  await converter.runCycle();
  assert.ok(logs.some((l) => l.includes('Starting conversion: Book a (3 files, 300.0 MB, source 128k ->')), logs.join('\n'));
  assert.ok(logs.some((l) => l.includes('Starting single-file conversion: Book s (aac @ 128k, 400.0 MB ->')), logs.join('\n'));
});

test('start lines say "size unknown" when any file size is missing', async () => {
  const multi = mp3s(2);
  multi.files[0].sizeBytes = 100 * MB; // second file has no size: no partial total
  const { converter, logs } = setup({ multi: [item('a')], single: [item('s')], details: { a: multi, s: staleSingle(1) } }, capConfig);
  await converter.runCycle();
  assert.ok(logs.some((l) => l.includes('Starting conversion: Book a (2 files, size unknown, source')), logs.join('\n'));
  assert.ok(logs.some((l) => /Starting single-file conversion: Book s \(aac @ [^,]+, size unknown ->/.test(l)), logs.join('\n'));
});

test('a multi-file merge compares the total of all parts with the single m4b', async () => {
  const clock = fakeClock();
  const parts = mp3s(3);
  parts.files.forEach((f) => { f.sizeBytes = 100 * MB; });
  const { converter, client, logs } = setup({ multi: [item('a')], details: { a: parts } }, {}, null, clock.now);
  await converter.runCycle();
  assert.ok(logs.some((l) => l.includes('Starting conversion: Book a (3 files, 300.0 MB,')), logs.join('\n'));
  clock.advance(60);
  client.getItemDetails = async () => ({ updatedAt: 2, metadata: {}, files: [{ path: '/lib/x/a.m4b', codec: 'aac', bitrateKbps: 128, sizeBytes: 120 * MB, metaTags: {} }] });
  await converter.handleTaskFinished('a', {});
  assert.ok(logs.some((l) => l.includes('Conversion completed: Book a (3 file(s), mp3 @ 128k -> aac @ 128k), 300.0 MB -> 120.0 MB, 180.0 MB (60%) smaller')), logs.join('\n'));
});

test('the completion line leaves sizes out when Audiobookshelf has none', async () => {
  const clock = fakeClock();
  const { converter, client, logs } = setup({ single: [item('s')], details: { s: staleSingle(1) } }, capConfig, null, clock.now);
  await converter.runCycle();
  clock.advance(45);
  client.getItemDetails = async () => encodedDetails();
  await converter.handleTaskFinished('s', {});
  assert.ok(logs.includes('[Audiobooks lib] Conversion completed: Book s (1 file(s), aac @ 126k -> aac @ 64k), took 45s'));
});

test('encode progress lines carry a linear ETA; embed lines do not', async () => {
  const clock = fakeClock();
  const { converter, logs } = setup(
    { single: [item('s'), item('e')], details: { s: staleSingle(1), e: untaggedM4b() } },
    { ...capConfig, embedMetadata: true }, null, clock.now,
  );
  await converter.runCycle();
  // Numbers from a real run: 33% after 94 s, 66% after 187 s
  clock.advance(94);
  converter.reportProgress('s', 33);
  clock.advance(93);
  converter.reportProgress('s', 66);
  converter.reportProgress('e', 50);
  const progress = logs.filter((l) => /(Encoding|Embedding metadata): /.test(l));
  assert.deepEqual(progress, [
    '[Audiobooks lib] Encoding: Book s ███░░░░░░░ 33% (~3m 11s left, ETA 12:04)',
    '[Audiobooks lib] Encoding: Book s ███████░░░ 66% (~1m 36s left, ETA 12:04)',
    '[Audiobooks lib] Embedding metadata: Book e ███░░░░░░░ 33%',
  ]);
});

test('the ETA uses the actual progress, not the milestone, and shows the date past midnight', async () => {
  const clock = fakeClock();
  const { converter, logs } = setup({ single: [item('s')], details: { s: staleSingle(1) } }, capConfig, null, clock.now);
  await converter.runCycle();
  // 50% after 2 h: logged as the 33% milestone, but 2 h left (not 4 h) → 16:00
  clock.advance(2 * 3600);
  converter.reportProgress('s', 50);
  assert.match(logs.at(-1), /33% \(~2h 0m left, ETA 16:00\)$/);
  // 66.7% at 22:00 (10 h in) → 5 h left, past midnight
  clock.advance(8 * 3600);
  converter.reportProgress('s', 200 / 3);
  assert.match(logs.at(-1), /66% \(~5h 0m left, ETA 2026-12-02 03:00\)$/);
});

test('one summary line once the last pending job of a batch finishes', async () => {
  const big = (id, kbps, size) => ({ updatedAt: 1, metadata: {}, files: [{ path: `/x/${id}.m4b`, codec: 'aac', bitrateKbps: kbps, sizeBytes: size, metaTags: {} }] });
  const { converter, client, logs } = setup(
    { single: [item('a'), item('b'), item('e')], details: { a: big('a', 128, 300 * MB), b: big('b', 128, 100 * MB), e: untaggedM4b() } },
    { ...capConfig, embedMetadata: true },
  );
  await converter.runCycle();
  assert.deepEqual(client.calls.encode.map((c) => c.id), ['a', 'b']);
  assert.deepEqual(client.calls.embed, ['e']);
  assert.equal(logs.some((l) => /All work finished/.test(l)), false);

  const done = { a: big('a', 64, 150 * MB), b: big('b', 64, 50 * MB), e: untaggedM4b('New') };
  client.getItemDetails = async (id) => done[id];
  assert.equal(await converter.handleTaskFinished('e', {}), false);
  assert.equal(await converter.handleTaskFinished('a', {}), false);
  assert.equal(logs.some((l) => /All work finished/.test(l)), false);
  assert.equal(await converter.handleTaskFinished('b', {}), true);
  assert.equal(logs.at(-1), 'All work finished: 2 converted (400.0 MB -> 200.0 MB, 200.0 MB (50%) smaller), 1 metadata embed(s), 0 failed');

  // Nothing new to do: an idle cycle logs no second summary
  client.listItems = async () => ({ items: [], hasMore: false });
  await converter.runCycle();
  assert.equal(logs.filter((l) => /All work finished/.test(l)).length, 1);
});

test('a batch resolved by the cycle is summarised at the end of that cycle; failures are counted', async () => {
  const { converter, client, logs } = setup({ multi: [item('a')], details: { a: mp3s(2) } });
  await converter.runCycle();
  // Still two files: the encode failed
  client.listItems = async () => ({ items: [], hasMore: false });
  await converter.runCycle();
  const summaryAt = logs.findIndex((l) => /All work finished/.test(l));
  assert.equal(logs[summaryAt], 'All work finished: 1 failed');
  assert.ok(summaryAt > logs.findLastIndex((l) => /No audiobooks to convert/.test(l)));
});

test('one conversion without sizes drops the size total from the summary', async () => {
  const sized = { updatedAt: 1, metadata: {}, files: [{ path: '/x/a.m4b', codec: 'aac', bitrateKbps: 128, sizeBytes: 300 * MB, metaTags: {} }] };
  const { converter, client, logs } = setup({ single: [item('a'), item('s')], details: { a: sized, s: staleSingle(1) } }, capConfig);
  await converter.runCycle();
  client.getItemDetails = async (id) => (id === 'a'
    ? { updatedAt: 2, metadata: {}, files: [{ path: '/x/a.m4b', codec: 'aac', bitrateKbps: 64, sizeBytes: 150 * MB, metaTags: {} }] }
    : encodedDetails());
  await converter.handleTaskFinished('a', {});
  await converter.handleTaskFinished('s', {});
  assert.equal(logs.at(-1), 'All work finished: 2 converted, 0 failed');
});

test('one untitled book does not hide later pages', async () => {
  // AbsClient drops untitled results, so a page can be short while more follow
  const { converter, client } = setup({}, { maxParallelConversions: 5 });
  const page0 = Array.from({ length: PAGE_SIZE - 1 }, (_, i) => item(`a${i}`));
  client.listItems = async (libraryId, kind, page) => ({
    items: kind === 'multi' ? (page === 0 ? page0 : [item('b0')]) : [],
    hasMore: kind === 'multi' && page === 0,
  });
  for (const it of page0) converter.failures.entries.set(it.id, { title: it.title, count: 99, metadataKey: it.metadataKey });
  client.getItemDetails = async () => mp3s(3);
  await converter.runCycle();
  assert.deepEqual(client.calls.encode.map((c) => c.id), ['b0']);
});

test('paging stops at MAX_PAGES if Audiobookshelf always says there is more', async () => {
  const { converter, client, logs } = setup({}, { maxParallelConversions: 1 });
  let calls = 0;
  client.listItems = async (libraryId, kind) => {
    if (kind === 'multi') calls++;
    return { items: kind === 'multi' ? [item('blocked')] : [], hasMore: kind === 'multi' };
  };
  converter.failures.entries.set('blocked', { title: 'x', count: 99, metadataKey: 'k-blocked' });
  await converter.runCycle();
  assert.equal(calls, MAX_PAGES);
  assert.match(logs.join('\n'), /stopped after 1000 pages of multi-file items/);
});

test('CODEC=copy: a single m4b is success whatever its bitrate, and log lines say stream copy', async () => {
  const mp3 = { updatedAt: 1, metadata: {}, files: [{ path: '/x/a.mp3', codec: 'mp3', bitrateKbps: 128, metaTags: {} }] };
  const { converter, client, logs, failures } = setup({ single: [item('s')], details: { s: mp3 } }, { convertNonM4b: true, codec: 'copy' });
  await converter.runCycle();
  assert.deepEqual(client.calls.encode, [{ id: 's', kbps: 64, codec: 'copy' }]);
  assert.match(logs.join('\n'), /-> m4b \(stream copy\)/);
  client.getItemDetails = async () => ({ updatedAt: 2, metadata: {}, files: [{ path: '/x/a.m4b', codec: 'mp3', bitrateKbps: 128, metaTags: {} }] });
  await converter.runCycle();
  assert.match(logs.join('\n'), /Conversion completed: Book s/);
  assert.doesNotMatch(logs.join('\n'), /WARNING: .* was encoded at/);
  assert.equal(failures.entries.size, 0);
});

// ------------------------------------------------------- boundary audit (Dec 2026)

const mp3Single = (updatedAt = 1) => ({ updatedAt, metadata: {}, files: [{ path: '/x/a.mp3', codec: 'mp3', bitrateKbps: 128, metaTags: {} }] });

test('an encode is saved to disk before Audiobookshelf is asked to start it', async () => {
  const opts = { path: cacheFile(), fingerprint: 'f1' };
  const { converter, client } = setup({ single: [item('s')], details: { s: mp3Single() } }, capConfig, opts);
  let onDisk = null;
  client.encodeM4b = async (id) => { onDisk = JSON.parse(fs.readFileSync(opts.path, 'utf8')); client.calls.encode.push({ id }); };
  await converter.runCycle();
  assert.equal(onDisk.pendingEncodes.s.uncertain, true);
  assert.equal(onDisk.encoded.s, 64);
  // Once ABS has answered, the record says so
  assert.equal(JSON.parse(fs.readFileSync(opts.path, 'utf8')).pendingEncodes.s.uncertain, false);
});

test('an encode is not started when its record cannot be saved', async () => {
  const opts = { path: path.join(os.tmpdir(), 'no-such-dir-abs', 'scan-cache.json'), fingerprint: 'f1' };
  const { converter, client, logs } = setup({ single: [item('s')], details: { s: mp3Single() } }, capConfig, opts);
  await converter.runCycle();
  assert.equal(client.calls.encode.length, 0);
  assert.equal(converter.pending.size, 0);
  assert.equal(converter.scanCache.get(ENCODED, 's'), undefined);
  assert.match(logs.join('\n'), /Not starting conversion for "Book s": its record could not be saved/);
});

test('an encode request without an answer is tracked, not sent again, and its success is logged', async () => {
  const { converter, client, failures, logs } = setup({ single: [item('s')], details: { s: staleSingle(1) } }, capConfig);
  client.encodeErrors.set('s', netError('ECONNABORTED'));
  await converter.runCycle();
  assert.equal(converter.pending.get('s').uncertain, true);
  assert.match(logs.join('\n'), /No answer starting conversion for "Book s" .*its outcome will be checked/);

  // ABS did start it; once done, the rescan shows the 64k m4b
  client.encodeErrors.clear();
  client.getItemDetails = async () => encodedM4b(2);
  await converter.runCycle();
  await converter.runCycle();
  assert.equal(client.calls.encode.length, 0);
  assert.match(logs.join('\n'), /Conversion completed: Book s/);
  assert.equal(failures.entries.has('s'), false);
});

test('an unanswered start that never reached Audiobookshelf is retried without counting a failure', async () => {
  const { converter, client, failures, logs } = setup({ single: [item('s')], details: { s: mp3Single() } }, capConfig);
  client.encodeErrors.set('s', netError('ECONNRESET'));
  await converter.runCycle();
  client.encodeErrors.clear();
  await converter.runCycle(); // judged (still the mp3), then retried by the same cycle's scan
  assert.equal(failures.entries.has('s'), false);
  assert.match(logs.join('\n'), /"Book s" was not converted \(the start request got no answer\), it will be retried/);
  assert.deepEqual(client.calls.encode, [{ id: 's', kbps: 64, codec: null }]);
  assert.equal(converter.pending.get('s').uncertain, false);
});

test('a refused start drops its record and restores the earlier encoded record', async () => {
  const { converter, client, failures } = setup({ single: [item('s')], details: { s: mp3Single() } }, capConfig);
  converter.scanCache.set(ENCODED, 's', 96);
  for (const error of [netError('ECONNREFUSED'), httpError(500)]) {
    client.encodeErrors.set('s', error);
    await converter.runCycle();
    assert.equal(converter.pending.has('s'), false);
    assert.equal(converter.scanCache.get(PENDING_ENCODES, 's'), undefined);
    assert.equal(converter.scanCache.get(ENCODED, 's'), 96);
  }
  assert.equal(failures.entries.has('s'), false);
});

test('"already processing" from Audiobookshelf is waited for, not counted as a failure', async () => {
  const { converter, client, failures, logs } = setup({ multi: [item('a')], details: { a: mp3s(2) } });
  client.encodeErrors.set('a', httpError(400, 'Audiobook is already processing'));
  await converter.runCycle();
  assert.equal(failures.entries.has('a'), false);
  assert.ok(converter.pending.has('a'));
  assert.match(logs.join('\n'), /Audiobookshelf is already processing "Book a", waiting for it/);
});

test('a rescan without an answer defers the outcome check instead of judging stale data', async () => {
  const { converter, client, failures } = setup({ single: [item('s')], details: { s: mp3Single() } }, capConfig);
  await converter.runCycle();
  client.scanError = netError('ECONNABORTED'); // ABS still shows the old mp3
  await converter.runCycle();
  await converter.runCycle();
  await converter.runCycle();
  assert.ok(converter.pending.has('s'));
  assert.equal(failures.entries.has('s'), false);
  assert.equal(converter.scanCache.get(ENCODED, 's'), 64);
  assert.equal(client.calls.encode.length, 1);

  client.scanError = null;
  client.getItemDetails = async () => encodedM4b(2);
  await converter.runCycle();
  assert.equal(converter.pending.has('s'), false);
  assert.equal(failures.entries.has('s'), false);
});

test('an Audiobookshelf outage never gives up on an outcome', async () => {
  const { converter, client } = setup({ multi: [item('a')], details: { a: mp3s(2) } });
  await converter.runCycle();
  client.getItemDetails = async () => { throw netError('ECONNREFUSED'); };
  for (let i = 0; i < MAX_OUTCOME_CHECKS + 2; i++) await converter.runCycle();
  assert.ok(converter.pending.has('a'));
  assert.equal(client.calls.encode.length, 1);
});

test('a bug-shaped error still gives up after MAX_OUTCOME_CHECKS', async () => {
  const { converter, client, logs } = setup({ multi: [item('a')], details: { a: mp3s(2) } });
  await converter.runCycle();
  client.getItemDetails = async () => { throw new TypeError('x is undefined'); };
  for (let i = 0; i < MAX_OUTCOME_CHECKS; i++) await converter.runCycle();
  assert.equal(converter.pending.has('a'), false);
  assert.match(logs.join('\n'), /giving up/);
});

test('an item deleted from Audiobookshelf drops its pending check and its records', async () => {
  const { converter, client, logs } = setup({ single: [item('s')], details: { s: mp3Single() } }, capConfig);
  await converter.runCycle();
  client.getItemDetails = async () => { throw httpError(404, 'Not Found'); };
  client.scanError = httpError(404, 'Not Found');
  client.deleted = true;
  await converter.runCycle();
  assert.equal(converter.pending.has('s'), false);
  assert.equal(converter.scanCache.get(ENCODED, 's'), undefined);
  assert.equal(converter.scanCache.get(PENDING_ENCODES, 's'), undefined);
  assert.match(logs.join('\n'), /"Book s" is no longer in Audiobookshelf/);
});

test('an empty audio file list is retried, not given up on at once', async () => {
  const { converter, client } = setup({ multi: [item('a')], details: { a: mp3s(2) } });
  await converter.runCycle();
  client.getItemDetails = async () => ({ updatedAt: 2, metadata: {}, files: [] });
  await converter.runCycle();
  assert.ok(converter.pending.has('a'));
});

const untagged = () => ({ updatedAt: 1, metadata: { title: 'New' }, files: [{ path: '/x/a.m4b', bitrateKbps: 64, metaTags: { tagTitle: 'Old' } }] });

test('a metadata embed in progress survives a restart and is not started again', async () => {
  const opts = { path: cacheFile(), fingerprint: 'f1' };
  const first = setup({ single: [item('e')], details: { e: untagged() } }, { embedMetadata: true }, opts);
  await first.converter.runCycle();
  assert.deepEqual(first.client.calls.embed, ['e']);
  assert.deepEqual(first.converter.scanCache.get(PENDING_EMBEDS, 'e').differences, ['title', 'album']);

  // Restart. The embed finished, but until a rescan ABS still shows the old tags
  const second = setup({ single: [item('e')], details: { e: untagged() } }, { embedMetadata: true }, opts);
  assert.match(second.logs.join('\n'), /Resuming outcome checks for 1 metadata embed\(s\)/);
  second.client.scanItem = async (id) => {
    second.client.calls.scan.push(id);
    second.client.getItemDetails = async () => ({ ...untagged(), files: [{ path: '/x/a.m4b', bitrateKbps: 64, metaTags: { tagTitle: 'New', tagAlbum: 'New' } }] });
  };
  await second.converter.runCycle();
  assert.deepEqual(second.client.calls.embed, []);
  assert.match(second.logs.join('\n'), /Metadata embedded: Book e/);
  assert.equal(second.converter.scanCache.get(PENDING_EMBEDS, 'e'), undefined);
});

test('restored pending entries with an unparseable startedAt are dropped', () => {
  const opts = { path: cacheFile(), fingerprint: 'f1' };
  fs.writeFileSync(opts.path, JSON.stringify({
    version: 1, fingerprint: 'f1',
    pendingEncodes: { a: { title: 'A', libraryId: 'lib', startedAt: 'yesterday-ish', requestedKbps: 64 } },
    pendingEmbeds: { b: { title: 'B', libraryId: 'lib', startedAt: 'nope', embed: true, differences: ['title'] } },
  }));
  const { converter } = setup({}, capConfig, opts);
  assert.equal(converter.pending.size, 0);
});

test('a torn last line in the conversion log does not swallow the next entry', async () => {
  const logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'abs-convlog-')), 'conversions.log');
  fs.writeFileSync(logPath, '{"type":"encode","tit');
  const { converter, client } = setup({ multi: [item('a')], details: { a: mp3s(2) } }, { conversionLogPath: logPath });
  await converter.runCycle();
  client.listItems = async () => ({ items: [], hasMore: false });
  client.getItemDetails = async () => encodedM4b(2);
  await converter.runCycle();
  const lines = fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean);
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[1]).title, 'Book a');
});

test('a book without updatedAt is never treated as already checked', async () => {
  const { converter, client } = setup({ single: [{ ...item('s'), updatedAt: null }], details: { s: doneM4b() } }, { convertSingleFiles: true });
  let fetched = 0;
  const original = client.getItemDetails.bind(client);
  client.getItemDetails = async (id) => { fetched++; return original(id); };
  await converter.runCycle();
  await converter.runCycle();
  assert.equal(fetched, 2);
});

/** Two-slot converter over three multi-file books; `done` marks one as merged */
function backfillSetup() {
  const details = { a: mp3s(3), b: mp3s(3), c: mp3s(3) };
  const ctx = setup({ multi: [item('a'), item('b'), item('c')], details });
  ctx.done = (id) => {
    details[id] = { updatedAt: 2, metadata: {}, files: [{ path: `/lib/x/${id}.m4b`, codec: 'aac', bitrateKbps: 64, metaTags: {} }] };
  };
  // Like ABS: a started encode is listed until it ends (done() or fail())
  const ended = [];
  ctx.fail = (id) => ended.push(id);
  const markDone = ctx.done;
  ctx.done = (id) => { markDone(id); ended.push(id); };
  ctx.client.getTasks = async () => {
    const running = ctx.client.calls.encode.map((c) => c.id);
    for (const id of ended) if (running.includes(id)) running.splice(running.indexOf(id), 1);
    return { activeCount: running.length, activeItemIds: new Set(running), embedBusyItemIds: new Set() };
  };
  return ctx;
}
const started = (client) => client.calls.encode.map((c) => c.id);

test('backfill starts the next book and holds the summary until the queue is empty', async () => {
  const { converter, client, logs, done } = backfillSetup();
  await converter.runCycle();
  assert.deepEqual(started(client), ['a', 'b']);

  // The fake ABS keeps listing all three, so mark finished ones as no longer multi-file
  const finish = async (id) => {
    done(id);
    assert.equal(converter.isPendingEncode(id), true);
    assert.equal(await converter.handleTaskFinished(id, {}, { deferSummary: true }), false);
    converter.scanCache.set(SKIPPED_M4B, id, 1);
    return converter.runCycle({ backfill: true });
  };
  assert.equal(await finish('a'), false);
  assert.deepEqual(started(client), ['a', 'b', 'c']);
  assert.equal(await finish('b'), false);
  assert.equal(await finish('c'), true);
  assert.equal(logs.filter((l) => l.startsWith('All work finished')).length, 1);
  assert.ok(logs.some((l) => /All work finished: 3 converted/.test(l)));
});

test('backfill does not retry a failed book; the next scheduled cycle does', async () => {
  const { converter, client, fail } = backfillSetup();
  await converter.runCycle();
  fail('a');
  await converter.handleTaskFinished('a', { isFailed: true }, { deferSummary: true });
  await converter.runCycle({ backfill: true });
  assert.deepEqual(started(client), ['a', 'b', 'c']);
  fail('b');
  await converter.handleTaskFinished('b', { isFailed: true }, { deferSummary: true });
  await converter.runCycle({ backfill: true });
  assert.deepEqual(started(client), ['a', 'b', 'c']);
  await converter.runCycle();
  // c still holds one of the two slots
  assert.deepEqual(started(client), ['a', 'b', 'c', 'a']);
});

test('backfill does not prune', async () => {
  const { converter } = setup({}, { pruneDeleted: true });
  let prunes = 0;
  converter.pruneDeleted = async () => { prunes++; return 0; };
  await converter.runCycle({ backfill: true });
  assert.equal(prunes, 0);
});

test('DRY_RUN lists every candidate and changes nothing', async () => {
  const scanPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dry-')), 'scan.json');
  const { converter, client, logs } = setup(
    { multi: [item('a'), item('b'), item('c')], details: { a: mp3s(3), b: mp3s(3), c: mp3s(3) } },
    { dryRun: true, pruneDeleted: true },
    { path: scanPath, fingerprint: 'f', readOnly: true },
  );
  await converter.runCycle();
  assert.equal(client.calls.encode.length + client.calls.embed.length + client.calls.scan.length, 0);
  assert.equal(logs.filter((l) => l.includes('[dry run] Would start conversion')).length, 3);
  assert.ok(logs.some((l) => l.startsWith('Dry run: 3 conversion(s)')));
  assert.equal(converter.pending.size, 0);
  assert.equal(fs.existsSync(scanPath), false);
});

test('a read-only failure tracker never writes its file', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dry-')), 'failures.json');
  const tracker = new FailureTracker({ path: file, maxFailures: 2, log: () => {}, readOnly: true });
  tracker.record('a', 'Book a', 'k');
  assert.equal(fs.existsSync(file), false);
});

test('cached skips are counted, listed with LOG_SKIPS, and running encodes are not called idle', async () => {
  const running = { activeCount: 1, activeItemIds: new Set(['z']), embedBusyItemIds: new Set() };
  const { converter, logs } = setup(
    { single: [item('a')], details: { a: { updatedAt: 1, metadata: {}, files: [{ path: '/lib/a.m4b', codec: 'aac', bitrateKbps: 64, metaTags: {} }] } }, tasks: running },
    { convertSingleFiles: true, logSkips: true },
  );
  await converter.runCycle();
  await converter.runCycle();
  assert.ok(logs.includes('Skip (unchanged since last check): Book a'));
  assert.ok(logs.some((l) => l.startsWith('1 book(s) unchanged')));
  assert.ok(logs.includes('No new conversions to start (1 already running)'));
  assert.ok(!logs.includes('No audiobooks to convert'));
});

// ------------------------------------------------ boundary audit follow-up

test('an embed resolved by task_finished before its POST answers is not tracked again', async () => {
  const { converter, client, logs } = setup({ single: [item('e')], details: { e: untaggedM4b() } }, { embedMetadata: true });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  client.embedMetadata = async (id) => { await gate; client.calls.embed.push(id); };
  const cycle = converter.runCycle();
  await new Promise((resolve) => setImmediate(resolve));
  client.getItemDetails = async () => untaggedM4b('New');
  await converter.handleTaskFinished('e', { action: 'embed-metadata' });
  release();
  await cycle;
  assert.equal(converter.pending.has('e'), false);
  await converter.runCycle();
  assert.equal(logs.filter((l) => /Metadata embedded: Book e/.test(l)).length, 1);
});

test('task_finished proves an unanswered start happened, so its failure counts', async () => {
  const { converter, client, failures } = setup({ multi: [item('a')], details: { a: mp3s(2) } });
  client.encodeErrors.set('a', netError('ECONNABORTED'));
  await converter.runCycle();
  assert.equal(converter.pending.get('a').uncertain, true);
  await converter.handleTaskFinished('a', { action: 'encode-m4b', isFailed: true });
  assert.equal(failures.entries.get('a').count, 1);
});

test('task_finished for another kind of task leaves a pending encode alone', async () => {
  const { converter, client, failures } = setup({ multi: [item('a')], details: { a: mp3s(2) } });
  await converter.runCycle();
  assert.equal(await converter.handleTaskFinished('a', { action: 'embed-metadata', isFinished: true }), false);
  assert.ok(converter.pending.has('a'));
  assert.equal(failures.entries.has('a'), false);
  assert.deepEqual(client.calls.scan, []);
});

test('a blocked single-file book is retried once its failure entry is cleared', async () => {
  const mp3 = { updatedAt: 1, metadata: {}, files: [{ path: '/x/s.mp3', codec: 'mp3', bitrateKbps: 128, metaTags: {} }] };
  const { converter, client, failures, logs } = setup({ single: [item('s')], details: { s: mp3 } }, { convertNonM4b: true, logSkips: true });
  failures.record('s', 'Book s', 'k-s');
  failures.record('s', 'Book s', 'k-s');
  await converter.runCycle();
  await converter.runCycle();
  assert.equal(client.calls.encode.length, 0);
  assert.equal(converter.scanCache.get(SINGLE_FILE, 's'), undefined);
  assert.equal(logs.filter((l) => /Book s — too many failed attempts/.test(l)).length, 1);
  // Blocked is not "unchanged since it needed nothing" (LOG_SKIPS count/list)
  assert.ok(!logs.some((l) => /unchanged/.test(l)));
  failures.clear('s'); // e.g. its entry was deleted from failures.json
  await converter.runCycle();
  assert.deepEqual(client.calls.encode.map((c) => c.id), ['s']);
});

test('prune is skipped when the library changes while it is being listed', async () => {
  const { converter, client, logs } = setup({}, { pruneDeleted: true });
  converter.scanCache.set(ENCODED, 'live', 64);
  // 'live' was first on page 1; a book on page 0 was deleted in between, so it moved to page 0 after that page was read
  const page0 = Array.from({ length: PAGE_SIZE }, (_, i) => `x${i}`);
  client.listItemIds = async (libraryId, page) => (page === 0 ? { ids: page0, hasMore: true, total: PAGE_SIZE + 1 } : { ids: [], hasMore: false, total: PAGE_SIZE });
  await converter.runCycle();
  assert.equal(converter.scanCache.get(ENCODED, 'live'), 64);
  assert.match(logs.join('\n'), /Library changed while listing it/);

  // Same total throughout, but fewer IDs than it claims (a book shifted onto a read page and another added)
  client.listItemIds = async (libraryId, page) => (page === 0 ? { ids: page0, hasMore: true, total: PAGE_SIZE + 1 } : { ids: ['x0'], hasMore: false, total: PAGE_SIZE + 1 });
  await converter.runCycle();
  assert.equal(converter.scanCache.get(ENCODED, 'live'), 64);
  assert.match(logs.join('\n'), /Listed 100 of 101 books/);

  // A consistent listing still prunes
  client.listItemIds = async () => ({ ids: ['x0'], hasMore: false, total: 1 });
  await converter.runCycle();
  assert.equal(converter.scanCache.get(ENCODED, 'live'), undefined);
});

// ------------------------------------------------ length check, EXCLUDE_TAG, ENCODE_HOURS

const { EncodeHours } = require('../src/encode-hours');

/** Two 30-minute mp3 parts: one hour in total */
const timedParts = () => ({
  updatedAt: 1, metadata: {}, files: [1, 2].map((n) => ({ path: `/lib/x/${n}.mp3`, codec: 'mp3', bitrateKbps: 128, durationSec: 1800, sizeBytes: 30 * MB, metaTags: {} })),
});
const mergedM4b = (durationSec) => ({ updatedAt: 2, metadata: {}, files: [{ path: '/lib/x/a.m4b', codec: 'aac', bitrateKbps: 64, durationSec, sizeBytes: 28 * MB, metaTags: {} }] });

test('an encode of the wrong length is blocked, logged and never counted as converted', async () => {
  const logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'abs-conv-')), 'conversions.log');
  const { converter, client, failures, logs } = setup({ multi: [item('a')], details: { a: timedParts() } }, { conversionLogPath: logPath });
  await converter.runCycle();
  assert.equal(converter.pending.get('a').before.durationSec, 3600);

  client.getItemDetails = async () => mergedM4b(1200); // ABS replaced an hour-long book with 20 minutes
  await converter.handleTaskFinished('a', { action: 'encode-m4b' });
  const text = logs.join('\n');
  assert.match(text, /WARNING: \[Audiobooks lib\] Conversion of "Book a" has the wrong length: 1h 0m before, 20m 0s after\. .*restore it from a backup — item will be skipped/);
  assert.doesNotMatch(text, /Conversion completed/);
  assert.match(text, /All work finished: 0 failed, 1 with the wrong length/);
  assert.equal(failures.isBlocked('a', 'k-a'), true);
  assert.equal(converter.scanCache.get(ENCODED, 'a'), 64); // kept: the single-file scan must not re-encode the damaged file
  const entry = JSON.parse(fs.readFileSync(logPath, 'utf8').trim());
  assert.equal(entry.lengthMatched, false);
  assert.equal(entry.before.durationSec, 3600);
  assert.equal(entry.after.durationSec, 1200);

  // Never started again, even as the single m4b it now is
  client.listItems = async (libraryId, kind) => ({ items: kind === 'single' ? [item('a')] : [], hasMore: false });
  await converter.runCycle();
  assert.equal(client.calls.encode.length, 1);
});

test('an encode within the length tolerance completes as usual', async () => {
  const { converter, client, failures, logs } = setup({ multi: [item('a')], details: { a: timedParts() } });
  await converter.runCycle();
  client.getItemDetails = async () => mergedM4b(3598);
  await converter.handleTaskFinished('a', { action: 'encode-m4b' });
  assert.match(logs.join('\n'), /Conversion completed: Book a/);
  assert.equal(failures.entries.has('a'), false);
});

const tagged = (id, tags, updatedAt = 1) => ({ ...item(id), tags, updatedAt });

test('EXCLUDE_TAG leaves tagged books alone, logs it once, and lets go when the tag is removed', async () => {
  const { converter, client, logs } = setup(
    { multi: [tagged('m', ['no-convert'])], single: [tagged('s', ['no-convert'])], details: { m: mp3s(2), s: untaggedM4b() } },
    { excludeTags: ['no-convert'], embedMetadata: true },
  );
  await converter.runCycle();
  await converter.runCycle();
  assert.deepEqual(client.calls.encode, []);
  assert.deepEqual(client.calls.embed, []);
  const text = logs.join('\n');
  assert.equal(text.match(/Skipping \(EXCLUDE_TAG\): Book m/g).length, 1);
  assert.equal(text.match(/Single-file skip: Book s — EXCLUDE_TAG/g).length, 1);
  assert.equal(converter.scanCache.get(SINGLE_FILE, 's'), undefined); // not cached

  // Removing the tag in ABS bumps updatedAt; both books are handled on the next cycle
  client.listItems = async (libraryId, kind) => ({ items: [kind === 'multi' ? tagged('m', [], 2) : tagged('s', [], 2)], hasMore: false });
  await converter.runCycle();
  assert.deepEqual(client.calls.encode.map((c) => c.id), ['m']);
  assert.deepEqual(client.calls.embed, ['s']);
});

test('ENCODE_HOURS: outside them no conversion starts, but embeds still do', async () => {
  const clock = fakeClock(); // 12:00 local
  const { converter, client, logs } = setup(
    { multi: [item('m')], single: [item('s')], details: { m: mp3s(2), s: untaggedM4b() } },
    { encodeHours: EncodeHours.parse('1-7'), embedMetadata: true },
    null,
    clock.now,
  );
  await converter.runCycle();
  assert.deepEqual(client.calls.encode, []);
  assert.deepEqual(client.calls.embed, ['s']);
  assert.match(logs.join('\n'), /Active conversions: 0, outside ENCODE_HOURS \(01:00-07:00\), not starting conversions/);

  clock.advance(14 * 3600); // 02:00 next day
  await converter.runCycle();
  assert.deepEqual(client.calls.encode.map((c) => c.id), ['m']);
});

test('ENCODE_HOURS: idle message says why; a dry run notes the hours but still lists', async () => {
  const idle = setup({}, { encodeHours: EncodeHours.parse('1-7') }, null, fakeClock().now);
  await idle.converter.runCycle();
  assert.ok(idle.logs.includes('No new conversions to start (outside ENCODE_HOURS 01:00-07:00)'));

  const dry = setup({ multi: [item('m')], details: { m: mp3s(2) } }, { encodeHours: EncodeHours.parse('1-7'), dryRun: true }, null, fakeClock().now);
  await dry.converter.runCycle();
  const text = dry.logs.join('\n');
  assert.match(text, /\[dry run\] Outside ENCODE_HOURS \(01:00-07:00\)/);
  assert.match(text, /\[dry run\] Would start conversion: Book m/);
});

// ------------------------------------------------ NEW_BOOK_HOLD_MINUTES

test('NEW_BOOK_HOLD_MINUTES holds a new book (conversion and embed), logs once, then lets it go', async () => {
  const clock = fakeClock();
  const addedAt = clock.now().getTime() - 5 * 60 * 1000; // added 5 minutes ago
  const fresh = (id) => ({ ...item(id), addedAt });
  const { converter, client, logs } = setup(
    { multi: [fresh('m')], single: [fresh('s')], details: { m: mp3s(2), s: untaggedM4b() } },
    { newBookHoldMinutes: 30, embedMetadata: true },
    null,
    clock.now,
  );
  await converter.runCycle();
  await converter.runCycle();
  assert.deepEqual(client.calls.encode, []);
  assert.deepEqual(client.calls.embed, []);
  assert.equal(converter.nextHoldEnd, addedAt + 30 * 60 * 1000);
  const text = logs.join('\n');
  assert.equal(text.match(/Skipping: Book m — new book, held until 12:25 \(NEW_BOOK_HOLD_MINUTES\)/g).length, 1);
  assert.equal(text.match(/Single-file skip: Book s — new book, held until 12:25/g).length, 1);
  assert.equal(converter.scanCache.get(SINGLE_FILE, 's'), undefined); // not cached

  clock.advance(25 * 60); // the hold ends
  await converter.runCycle();
  assert.deepEqual(client.calls.encode.map((c) => c.id), ['m']);
  assert.deepEqual(client.calls.embed, ['s']);
  assert.equal(converter.nextHoldEnd, null);
});

test('NEW_BOOK_HOLD_MINUTES: an EXCLUDE_TAG added during the hold wins; 0 or no addedAt means no hold', async () => {
  const clock = fakeClock();
  const addedAt = clock.now().getTime();
  const { converter, client } = setup(
    { multi: [{ ...item('m'), addedAt, tags: ['no-convert'] }], details: { m: mp3s(2) } },
    { newBookHoldMinutes: 30, excludeTags: ['no-convert'] },
    null,
    clock.now,
  );
  clock.advance(31 * 60);
  await converter.runCycle();
  assert.deepEqual(client.calls.encode, []);

  const off = setup({ multi: [{ ...item('m'), addedAt }], details: { m: mp3s(2) } }, { newBookHoldMinutes: 0 }, null, fakeClock().now);
  await off.converter.runCycle();
  assert.deepEqual(off.client.calls.encode.map((c) => c.id), ['m']);

  const unknown = setup({ multi: [item('m')], details: { m: mp3s(2) } }, { newBookHoldMinutes: 30 }, null, fakeClock().now);
  await unknown.converter.runCycle();
  assert.deepEqual(unknown.client.calls.encode.map((c) => c.id), ['m']);
});

test('a book whose files are all mono stays mono', async () => {
  const mono = (n) => { const book = mp3s(n); book.files.forEach((f) => { f.channels = 1; }); return book; };
  const mixed = mono(3);
  mixed.files[2].channels = 2;
  const unknown = mono(2);
  unknown.files[0].channels = null;
  const { converter, client, logs } = setup({
    multi: [item('mono'), item('mixed'), item('unknown')],
    single: [item('one')],
    details: { mono: mono(2), mixed, unknown, one: mono(1) },
  }, { maxParallelConversions: 9, convertSingleFiles: true });
  await converter.runCycle();
  assert.deepEqual(client.calls.encode.map((c) => [c.id, c.mono]), [['mono', true], ['mixed', undefined], ['unknown', undefined], ['one', true]]);
  assert.ok(logs.some((l) => l.includes('Book mono') && l.includes('-> m4b @ 64k mono)')), logs.join('\n'));
  assert.ok(logs.some((l) => l.includes('Book mixed') && l.includes('-> m4b @ 64k)')));
});

test('a podcast library in LIBRARY_ID is named once and never scanned', async () => {
  const { converter, client, logs } = setup({
    multi: [item('a')], details: { a: mp3s(2) },
  }, { libraryIds: ['pod', 'lib'], convertSingleFiles: true, pruneDeleted: true });
  client.libraries = [{ id: 'pod', name: 'Shows', isPodcast: true }, { id: 'lib', name: 'Audiobooks', isPodcast: false }];
  await converter.runCycle();
  await converter.runCycle();
  assert.equal(client.calls.list.filter((c) => c.libraryId === 'pod').length, 0);
  assert.equal(client.calls.encode.length > 0, true);
  assert.equal(logs.filter((l) => l.includes('holds podcasts')).length, 1);
});

// ------------------------------------------------ chapters

const withChapters = (details, book, file) => {
  const copy = { ...details, chapterCount: book, files: details.files.map((f) => ({ ...f, chapterCount: file })) };
  return copy;
};

async function encodeWithChapters(before, afterBook, afterFile) {
  const logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'abs-conv-')), 'conversions.log');
  const context = setup({ multi: [item('a')], details: { a: withChapters(timedParts(), before, 0) } }, { conversionLogPath: logPath });
  const notes = [];
  context.converter.notify = (message, type) => notes.push([message, type]);
  await context.converter.runCycle();
  context.client.getItemDetails = async () => withChapters(mergedM4b(3600), afterBook, afterFile);
  await context.converter.handleTaskFinished('a', { action: 'encode-m4b' });
  return { ...context, notes, text: context.logs.join('\n'), entry: JSON.parse(fs.readFileSync(logPath, 'utf8').trim()) };
}

test('chapters missing from the new file are reported, but the book counts as converted', async () => {
  const { notes, text, entry, failures } = await encodeWithChapters(24, 24, 0);
  assert.match(text, /Conversion completed: Book a/);
  assert.match(text, /WARNING: \[Audiobooks lib\] "Book a" was converted, but the new file has 0 chapter\(s\) instead of 24\. The audio is complete; Audiobookshelf itself still has them: "Embed Metadata"/);
  assert.match(text, /All work finished: 1 converted.*, 0 failed, 1 converted with chapters missing/);
  assert.equal(notes.length, 2);
  assert.ok(notes.every(([, type]) => type === 'warning'));
  assert.equal(entry.chaptersMatched, false);
  assert.deepEqual(entry.chapters, { before: 24, after: 0 });
  assert.equal(failures.entries.has('a'), false);
});

test('chapters gone from Audiobookshelf too: points to the originals', async () => {
  const { text } = await encodeWithChapters(24, 1, 1);
  assert.match(text, /has 1 chapter\(s\) instead of 24\. .*cache\/items\/a, until/);
});

test('all chapters there, more than before, or an unknown number: nothing to say', async () => {
  for (const [before, after, matched] of [[24, 24, true], [0, 0, true], [1, 24, true], [null, 0, null], [24, null, null], [undefined, 3, null]]) {
    const { text, entry } = await encodeWithChapters(before, after, after);
    assert.doesNotMatch(text, /chapter/);
    assert.match(text, /All work finished: 1 converted/);
    assert.equal(entry.chaptersMatched, matched);
  }
});

test('the number of chapters survives a restart', async () => {
  const file = cacheFile();
  const first = setup({ multi: [item('a')], details: { a: withChapters(timedParts(), 24, 0) } }, {}, { path: file, fingerprint: 'f' });
  await first.converter.runCycle();
  const second = setup({ details: { a: withChapters(mergedM4b(3600), 24, 0) } }, {}, { path: file, fingerprint: 'f' });
  await second.converter.runCycle();
  assert.match(second.logs.join('\n'), /0 chapter\(s\) instead of 24/);
});
