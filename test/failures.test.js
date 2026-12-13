'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { FailureTracker } = require('../src/failures');

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'abs-fail-')), 'failures.json');
const make = (file, logs = []) => new FailureTracker({ path: file, maxFailures: 2, log: (m) => logs.push(m) });

test('blocks after maxFailures and persists atomically', () => {
  const file = tmpFile();
  const tracker = make(file);
  tracker.record('li1', 'Book', 'k1');
  assert.equal(tracker.isBlocked('li1', 'k1'), false);
  tracker.record('li1', 'Book', 'k1');
  assert.equal(tracker.isBlocked('li1', 'k1'), true);
  assert.equal(fs.existsSync(file + '.tmp'), false);

  const reloaded = make(file);
  reloaded.load();
  assert.equal(reloaded.isBlocked('li1', 'k1'), true);
});

test('metadata change resets the count', () => {
  const tracker = make(tmpFile());
  tracker.record('li1', 'Book', 'k1');
  tracker.record('li1', 'Book', 'k1');
  assert.equal(tracker.isBlocked('li1', 'k2'), false);
  assert.equal(tracker.entries.has('li1'), false);
});

test('legacy entries get a baseline key instead of resetting', () => {
  const file = tmpFile();
  fs.writeFileSync(file, JSON.stringify({ li1: 5, li2: { title: 'T', count: 1 } }));
  const tracker = make(file);
  tracker.load();
  assert.equal(tracker.isBlocked('li1', 'k1'), true);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).li1.metadataKey, 'k1');
  assert.equal(tracker.isBlocked('li1', 'k2'), false); // edited later → reset
});

test('corrupt file is moved aside', () => {
  const file = tmpFile();
  fs.writeFileSync(file, '{"li1": {"cou');
  const logs = [];
  const tracker = make(file, logs);
  tracker.load();
  assert.equal(tracker.entries.size, 0);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.corrupt-')).length, 1);
  assert.match(logs.join('\n'), /unreadable/);
});

test('clear removes the entry', () => {
  const tracker = make(null);
  tracker.record('li1', 'Book', 'k1');
  tracker.clear('li1');
  assert.equal(tracker.isBlocked('li1', 'k1'), false);
});

test('a failed save is retried by flush()', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abs-fail-'));
  const file = path.join(dir, 'failures.json');
  const tracker = new FailureTracker({ path: file, maxFailures: 3, log: () => {} });
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); });
  tracker.record('a', 'A', 'k');
  assert.equal(tracker.dirty, true);
  t.mock.method(fs, 'renameSync', rename);
  tracker.flush();
  assert.equal(tracker.dirty, false);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).a.count, 1);
});

test('attemptLabel is empty on a first attempt and counts retries', () => {
  const tracker = make(null);
  assert.equal(tracker.attemptLabel('li1'), '');
  tracker.record('li1', 'Book', 'k1');
  assert.equal(tracker.attemptLabel('li1'), ' (Try 2/2)');
  tracker.clear('li1');
  assert.equal(tracker.attemptLabel('li1'), '');
});

test('block puts an item at the limit at once, notifies, and lifts on a metadata edit', () => {
  const logs = [];
  const blocked = [];
  const tracker = new FailureTracker({ path: tmpFile(), maxFailures: 3, log: (m) => logs.push(m), onBlocked: (m) => blocked.push(m) });
  tracker.block('li1', 'Book', 'k1', 'Conversion of "Book" has the wrong length');
  assert.equal(tracker.isBlocked('li1', 'k1'), true);
  assert.equal(tracker.entries.get('li1').count, 3);
  assert.match(logs[0], /^WARNING: Conversion of "Book" has the wrong length — item will be skipped/);
  assert.equal(blocked.length, 1);
  assert.equal(tracker.isBlocked('li1', 'k2'), false);
});
