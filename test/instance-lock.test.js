'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { InstanceLock, acquireLocks, REFRESH_MS, STALE_MS } = require('../src/instance-lock');
const { PersistError } = require('../src/persist');

const statePath = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'abs-lock-')), 'state.json');

/** Lock with a fake sleep; `onSleep(elapsedMs)` plays the rest of the world */
function make(state, onSleep = () => {}, host = 'here') {
  let slept = 0;
  const logs = [];
  const log = (m) => logs.push(m);
  const lock = new InstanceLock(state, { log, host });
  lock.acquire = (...others) => acquireLocks([lock, ...others], { log, sleep: (ms) => { slept += ms; onSleep(slept); } });
  return { lock, logs, slept: () => slept };
}

test('a free lock is taken at once and removed by a clean stop', () => {
  const state = statePath();
  const { lock, slept } = make(state);
  lock.acquire();
  assert.equal(slept(), 0);
  assert.equal(fs.existsSync(`${state}.lock`), true);
  lock.release();
  assert.equal(fs.existsSync(`${state}.lock`), false);
});

test('a second instance is refused while the first keeps refreshing', () => {
  const state = statePath();
  const first = make(state, undefined, 'pihole1').lock;
  first.acquire();
  let beats = 0;
  const { lock } = make(state, (ms) => { if (Math.floor(ms / REFRESH_MS) > beats) { beats++; first.refresh(); } });
  assert.throws(() => lock.acquire(), (error) => error instanceof PersistError && /in use by another running instance \(host pihole1\)/.test(error.message));
  // Its exit must not remove the first one's lock
  lock.release();
  assert.equal(first.refresh(), true);
  assert.equal(fs.existsSync(`${state}.lock`), true);
});

test('a lock left by a kill is taken over after STALE_MS', () => {
  const state = statePath();
  make(state).lock.acquire();
  const { lock, slept } = make(state);
  lock.acquire();
  assert.ok(slept() >= STALE_MS && slept() <= STALE_MS + 5000);
  assert.equal(lock.refresh(), true);
});

test('a lock released while waiting is taken without further delay', () => {
  const state = statePath();
  const first = make(state).lock;
  first.acquire();
  const { lock, slept } = make(state, (ms) => { if (ms >= 3000) first.release(); });
  lock.acquire();
  assert.equal(slept(), 3000);
});

test('of two instances taking over the same stale lock, one gives up', () => {
  const state = statePath();
  make(state).lock.acquire();
  const rival = make(state, undefined, 'rival').lock;
  const { lock } = make(state, (ms) => { if (ms > STALE_MS) fs.writeFileSync(`${state}.lock`, rival.content()); });
  assert.throws(() => lock.acquire(), /host rival/);
});

test('an instance that lost its lock while suspended is told, and leaves the lock alone', () => {
  const state = statePath();
  const suspended = make(state).lock;
  suspended.acquire();
  const next = make(state).lock;
  next.acquire();
  assert.equal(suspended.refresh(), false);
  suspended.release();
  assert.equal(next.refresh(), true);
});

test('refreshing survives a deleted or torn lock file, and a full disk is only logged', (t) => {
  const state = statePath();
  const { lock, logs } = make(state);
  lock.acquire();
  const size = fs.statSync(`${state}.lock`).size;
  fs.unlinkSync(`${state}.lock`);
  assert.equal(lock.refresh(), true);
  fs.writeFileSync(`${state}.lock`, '');
  assert.equal(lock.refresh(), true);
  assert.equal(fs.statSync(`${state}.lock`).size, size, 'fixed length');
  t.mock.method(fs, 'writeSync', () => { throw new Error('ENOSPC'); });
  assert.equal(lock.refresh(), true);
  assert.equal(lock.refresh(), true);
  assert.equal(logs.filter((l) => /could not refresh/.test(l)).length, 1);
});

test('several stale locks are waited for together, and one in use blocks them all', () => {
  const [one, two] = [statePath(), statePath()];
  make(one).lock.acquire();
  make(two).lock.acquire();
  const { lock, slept } = make(one);
  const second = make(two).lock;
  lock.acquire(second);
  assert.ok(slept() <= STALE_MS + 5000);
  assert.deepEqual([lock.refresh(), second.refresh()], [true, true]);

  // `free` is taken first, then found useless because `two` is alive
  const free = statePath();
  const late = make(free, () => second.refresh());
  assert.throws(() => late.lock.acquire(make(two).lock), /in use/);
  late.lock.release();
  assert.equal(fs.existsSync(`${free}.lock`), false);
  assert.equal(second.refresh(), true);
});

test('a lock taken at once is kept fresh while waiting for another', () => {
  const [free, stale] = [statePath(), statePath()];
  make(stale).lock.acquire();
  const seen = new Set();
  const { lock } = make(free, () => seen.add(fs.readFileSync(`${free}.lock`, 'utf8')));
  lock.acquire(make(stale).lock);
  assert.ok(seen.size >= 3);
});
