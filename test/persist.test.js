'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadJson, saveJsonAtomic, assertWritable, PersistError } = require('../src/persist');

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'abs-persist-')), 'state.json');

test('missing file or null path loads as null', () => {
  assert.equal(loadJson(tmpFile(), () => {}, 'x'), null);
  assert.equal(loadJson(null, () => {}, 'x'), null);
  assert.equal(saveJsonAtomic(null, {}, () => {}, 'x'), false);
});

test('non-object JSON is treated as corrupt', () => {
  const file = tmpFile();
  fs.writeFileSync(file, '[1,2]');
  const logs = [];
  assert.equal(loadJson(file, (m) => logs.push(m), 'state file'), null);
  assert.equal(fs.existsSync(file), false);
  assert.match(logs[0], /state file .* is unreadable \(not a JSON object\)/);
});

test('save failure is logged, not thrown', () => {
  const logs = [];
  const ok = saveJsonAtomic('/nonexistent-dir/x/state.json', { a: 1 }, (m) => logs.push(m), 'state');
  assert.equal(ok, false);
  assert.match(logs[0], /failed to save state/);
});

test('a file that exists but cannot be read raises PersistError and is left in place', (t) => {
  const file = tmpFile();
  fs.writeFileSync(file, '{"a":1}');
  t.mock.method(fs, 'readFileSync', () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); });
  assert.throws(() => loadJson(file, () => {}, 'state file'), (error) => error instanceof PersistError && /can't be read/.test(error.message));
  t.mock.restoreAll();
  assert.equal(fs.readFileSync(file, 'utf8'), '{"a":1}');
});

test('saves are fsynced before the rename and leave no temp file', (t) => {
  const file = tmpFile();
  const order = [];
  t.mock.method(fs, 'fsyncSync', () => order.push('fsync'));
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (a, b) => { order.push('rename'); rename(a, b); });
  assert.equal(saveJsonAtomic(file, { a: 1 }, () => {}, 'state'), true);
  assert.deepEqual(order, ['fsync', 'rename', 'fsync']);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { a: 1 });
  assert.equal(fs.existsSync(`${file}.tmp`), false);

  order.length = 0;
  saveJsonAtomic(file, { a: 2 }, () => {}, 'state', { durable: false });
  assert.deepEqual(order, ['rename']);
});

test('assertWritable passes for a writable path and names the setting otherwise', () => {
  const file = tmpFile();
  assertWritable(file, 'SCAN_CACHE_PATH');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), []);
  assert.throws(() => assertWritable('/nonexistent-dir/x/state.json', 'SCAN_CACHE_PATH'), (error) => error instanceof PersistError && /SCAN_CACHE_PATH \/nonexistent-dir\/x\/state\.json is not writable/.test(error.message));
});
