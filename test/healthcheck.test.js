'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const script = path.join(__dirname, '..', 'healthcheck.js');
const monotonicMs = () => Number(process.hrtime.bigint() / 1000000n);

/** Run healthcheck.js with HEALTH_FILE set to `value`; returns the exit status. */
function check(value) {
  return spawnSync(process.execPath, [script], { env: { ...process.env, HEALTH_FILE: value }, encoding: 'utf8' });
}

test('HEALTH_FILE is trimmed like the app does, so stray spaces do not fail the check', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'abs-health-')), 'h.json');
  fs.writeFileSync(file, JSON.stringify({ ts: Date.now(), mono: monotonicMs(), cycleStartedMono: null, maxCycleMs: 60000 }));
  assert.equal(check(file).status, 0);
  assert.equal(check(` ${file}  `).status, 0);
});

test('a stale heartbeat is unhealthy', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'abs-health-')), 'h.json');
  fs.writeFileSync(file, JSON.stringify({ ts: 0, mono: monotonicMs() - 10 * 60 * 1000, maxCycleMs: 60000 }));
  const result = check(file);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /heartbeat is stale/);
});
