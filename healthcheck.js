'use strict';

/**
 * Container health check. Exits 0 when healthy, 1 otherwise.
 *
 * Unhealthy when the heartbeat file written by index.js is missing or older
 * than STALE_MS (event loop stuck / process wedged), or when a single cycle
 * has been running longer than HEALTH_MAX_CYCLE_MINUTES.
 *
 * Ages are measured on CLOCK_MONOTONIC (`mono` fields) when the heartbeat
 * has them, so an NTP step of the wall clock can neither kill a healthy
 * container nor hide a wedged one. Wall-clock fields are the fallback for a
 * heartbeat written by an older release.
 */
const fs = require('fs');

const STALE_MS = 90 * 1000;
// Same parsing as src/config.js (trimmed, blank = default), or the check
// reads a file the app never writes and the container is killed in a loop
const file = (process.env.HEALTH_FILE || '').trim() || '/tmp/abs-autoconverter-health.json';

function fail(reason) {
  console.error(`unhealthy: ${reason}`);
  process.exit(1);
}

let data;
try {
  data = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch (error) {
  fail(`cannot read ${file}: ${error.message}`);
}
if (!data || typeof data !== 'object') fail('heartbeat is not a JSON object');

const monotonic = typeof data.mono === 'number';
const now = monotonic ? Number(process.hrtime.bigint() / 1000000n) : Date.now();
const beat = monotonic ? data.mono : data.ts;
const cycleStart = monotonic ? data.cycleStartedMono : data.cycleStartedAt;

if (typeof beat !== 'number' || now - beat > STALE_MS) fail('heartbeat is stale');
if (typeof cycleStart === 'number' && now - cycleStart > data.maxCycleMs) {
  fail(`cycle running for ${Math.round((now - cycleStart) / 60000)} min`);
}
process.exit(0);
