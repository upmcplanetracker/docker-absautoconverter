'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ScanCache, scanFingerprint, SINGLE_FILE, SKIPPED_M4B, ENCODED, PENDING_EMBEDS, SKIP_REASONS } = require('../src/scan-cache');

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'abs-scan-')), 'scan-cache.json');
const make = (file, fingerprint = 'f1', logs = []) => new ScanCache({ path: file, fingerprint, log: (m) => logs.push(m) });

test('round-trips both namespaces through disk atomically', () => {
  const file = tmpFile();
  const cache = make(file);
  cache.set(SINGLE_FILE, 'a', 1700000000000);
  cache.set(SKIPPED_M4B, 'b', 5);
  cache.flush();
  assert.equal(fs.existsSync(file + '.tmp'), false);

  const reloaded = make(file);
  reloaded.load();
  assert.equal(reloaded.isCurrent(SINGLE_FILE, 'a', 1700000000000), true);
  assert.equal(reloaded.isCurrent(SINGLE_FILE, 'a', 1700000000001), false);
  assert.equal(reloaded.get(SKIPPED_M4B, 'b'), 5);
  assert.equal(reloaded.get(SINGLE_FILE, 'b'), undefined);
});

test('flush writes only when something changed', () => {
  const file = tmpFile();
  const cache = make(file);
  cache.flush();
  assert.equal(fs.existsSync(file), false);
  cache.set(SINGLE_FILE, 'a', 1);
  cache.flush();
  const mtime = fs.statSync(file).mtimeMs;
  fs.utimesSync(file, 0, 0);
  cache.set(SINGLE_FILE, 'a', 1); // same value → not dirty
  cache.flush();
  assert.equal(fs.statSync(file).mtimeMs, 0);
  assert.ok(mtime > 0);
  cache.delete(SINGLE_FILE, 'a');
  cache.flush();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).singleFile, {});
});

test('a different fingerprint discards the file', () => {
  const file = tmpFile();
  const cache = make(file, 'old');
  cache.set(SINGLE_FILE, 'a', 1);
  cache.flush();
  const logs = [];
  const reloaded = make(file, 'new', logs);
  reloaded.load();
  assert.equal(reloaded.get(SINGLE_FILE, 'a'), undefined);
  assert.match(logs.join('\n'), /settings changed/);
  reloaded.flush(); // rewritten under the new fingerprint even though empty
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).fingerprint, 'new');
});

test('corrupt or unknown-version files start fresh', () => {
  const corrupt = tmpFile();
  fs.writeFileSync(corrupt, '{"version": 1, "sing');
  const logs = [];
  make(corrupt, 'f1', logs).load();
  assert.equal(fs.readdirSync(path.dirname(corrupt)).filter((f) => f.includes('.corrupt-')).length, 1);
  assert.match(logs.join('\n'), /unreadable/);

  const future = tmpFile();
  fs.writeFileSync(future, JSON.stringify({ version: 99, fingerprint: 'f1', singleFile: { a: 1 } }));
  const cache = make(future);
  cache.load();
  assert.equal(cache.get(SINGLE_FILE, 'a'), undefined);
});

test('without a path nothing touches disk', () => {
  const cache = make(null);
  cache.load();
  cache.set(SINGLE_FILE, 'a', 1);
  cache.flush();
  assert.equal(cache.get(SINGLE_FILE, 'a'), 1);
});

test('fingerprint changes with settings that affect skip decisions only', () => {
  const base = {
    bitrateSource: true, bitrateKbps: null, bitrateCapKbps: 64, codec: 'aac', convertSingleFiles: true,
    convertNonM4b: true, embedMetadata: true, doNotMergeM4b: false, maxParallelConversions: 5,
  };
  assert.equal(scanFingerprint(base), scanFingerprint({ ...base, maxParallelConversions: 2 }));
  assert.notEqual(scanFingerprint(base), scanFingerprint({ ...base, bitrateCapKbps: 48 }));
  assert.notEqual(scanFingerprint(base), scanFingerprint({ ...base, embedMetadata: false }));
});

test('encoded entries survive a settings change, the rest does not', () => {
  const file = tmpFile();
  const cache = make(file, 'old');
  cache.set(SINGLE_FILE, 'a', 1);
  cache.set(ENCODED, 'b', 64);
  cache.flush();
  const reloaded = make(file, 'new');
  reloaded.load();
  assert.equal(reloaded.get(SINGLE_FILE, 'a'), undefined);
  assert.equal(reloaded.get(ENCODED, 'b'), 64);
  reloaded.flush();
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.fingerprint, 'new');
  assert.deepEqual(saved.encoded, { b: 64 });
});

test('files from before the encoded namespace load cleanly', () => {
  const file = tmpFile();
  fs.writeFileSync(file, JSON.stringify({ version: 1, fingerprint: 'f1', singleFile: { a: 1 }, skippedM4b: {} }));
  const cache = make(file);
  cache.load();
  assert.equal(cache.get(SINGLE_FILE, 'a'), 1);
  assert.equal(cache.get(ENCODED, 'a'), undefined);
});

test('pending encodes round-trip as objects and survive a settings change', () => {
  const { PENDING_ENCODES } = require('../src/scan-cache');
  const file = tmpFile();
  const cache = make(file);
  const entry = { title: 'A', libraryId: 'lib', startedAt: '2026-12-04T00:00:00.000Z', requestedKbps: 64, before: { fileCount: 2 } };
  cache.set(PENDING_ENCODES, 'a', entry);
  cache.flush();

  const reloaded = make(file, 'other-settings');
  reloaded.load();
  assert.deepEqual(reloaded.get(PENDING_ENCODES, 'a'), entry);
  assert.deepEqual(reloaded.entries(PENDING_ENCODES), [['a', entry]]);

  // Objects are only accepted in the object-valued namespace, and vice versa
  fs.writeFileSync(file, JSON.stringify({ version: 1, fingerprint: 'f1', singleFile: { x: { a: 1 } }, pendingEncodes: { y: 5, z: [1] } }));
  const strict = make(file);
  strict.load();
  assert.equal(strict.get(SINGLE_FILE, 'x'), undefined);
  assert.deepEqual(strict.entries(PENDING_ENCODES), []);
});

test('a file in an unsupported version is moved aside, not overwritten', () => {
  const file = tmpFile();
  fs.writeFileSync(file, JSON.stringify({ version: 2, fingerprint: 'f1', encoded: { a: 64 } }));
  const logs = [];
  const cache = make(file, 'f1', logs);
  cache.load();
  cache.set(ENCODED, 'b', 64);
  cache.flush();
  const aside = fs.readdirSync(path.dirname(file)).find((f) => f.startsWith('scan-cache.json.unsupported-'));
  assert.ok(aside);
  assert.equal(JSON.parse(fs.readFileSync(path.join(path.dirname(file), aside), 'utf8')).version, 2);
  assert.match(logs.join('\n'), /unsupported version 2; moved to/);
});

test('an unknown updatedAt is never stored or current', () => {
  const cache = make(null);
  cache.set(SINGLE_FILE, 'a', null);
  cache.set(SINGLE_FILE, 'b', undefined);
  assert.equal(cache.isCurrent(SINGLE_FILE, 'a', null), false);
  assert.equal(cache.isCurrent(SINGLE_FILE, 'b', undefined), false);
  assert.equal(cache.dirty, false);
});

test('pending embeds round-trip and survive a settings change', () => {
  const file = tmpFile();
  const cache = make(file, 'old');
  cache.set(PENDING_EMBEDS, 'e', { title: 'E', embed: true, differences: ['title'] });
  cache.flush();
  const reloaded = make(file, 'new');
  reloaded.load();
  assert.deepEqual(reloaded.get(PENDING_EMBEDS, 'e').differences, ['title']);
});

test('flush reports whether the state is on disk', () => {
  assert.equal(make(null).flush(), true);
  const failing = make('/nonexistent-dir/x/scan-cache.json');
  failing.set(ENCODED, 'a', 64);
  assert.equal(failing.flush(), false);
  assert.equal(failing.dirty, true);
});

test('skip reasons round-trip but are dropped when settings change', () => {
  const file = tmpFile();
  const cache = make(file);
  cache.set(SINGLE_FILE, 'a', 1);
  cache.set(SKIP_REASONS, 'a', 'single audio file, already m4b');
  cache.flush();

  const same = make(file);
  same.load();
  assert.equal(same.get(SKIP_REASONS, 'a'), 'single audio file, already m4b');

  const changed = make(file, 'f2');
  changed.load();
  assert.equal(changed.get(SKIP_REASONS, 'a'), undefined);
});
