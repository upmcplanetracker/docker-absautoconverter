'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { formatTimestamp, formatClock, formatDuration, log, oneLine, msSinceLastLog, heartbeatMessage, wasRefused, isAlreadyRunning, isNotFound, isTransient } = require('../src/log');

test('formatDuration', () => {
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(-5000), '0s');
  assert.equal(formatDuration(44_600), '45s');
  assert.equal(formatDuration(269_000), '4m 29s');
  assert.equal(formatDuration(59 * 60_000 + 59_600), '1h 0m');
  assert.equal(formatDuration(80 * 60_000), '1h 20m');
});

test('formatTimestamp and formatClock use local time; the clock adds the date on another day', () => {
  const noon = new Date(2026, 11, 1, 12, 4, 9);
  assert.equal(formatTimestamp(noon), '2026-12-01 12:04:09');
  assert.equal(formatClock(noon, noon), '12:04');
  assert.equal(formatClock(new Date(2026, 11, 2, 0, 15), noon), '2026-12-02 00:15');
});

test('heartbeatMessage shows activity, next check and time until it', () => {
  const now = new Date(2026, 11, 14, 19, 0, 0);
  const next = new Date(2026, 11, 15, 0, 20, 0);
  assert.equal(heartbeatMessage({ now, next, runningMs: null }), 'Heartbeat: idle. Next check: 2026-12-15 00:20:00 (in 5h 20m)');
  assert.equal(heartbeatMessage({ now, next: null, runningMs: 80 * 60_000 }), 'Heartbeat: cycle running for 1h 20m.');
});

test('a title cannot break out of its log line', (t) => {
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));
  log('Conversion completed: Dune\u001b[2J\u001b]0;x\u0007\r\n[2026-01-01 00:00:00] All work finished\u2028\u202egpj\u009b31m\ud83d');
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /[\p{Cc}\p{Zl}\p{Zp}\p{Cs}\p{Cf}]/u);
});

test('oneLine leaves ordinary text alone', () => {
  for (const text of ["L'Étranger", '三体', '👩\u200d🚀 Mission', 'می\u200cخواهم', '  two  spaces ', '']) assert.equal(oneLine(text), text);
  assert.equal(oneLine('soft\u00adhyphen'), 'softhyphen');
});

test('log() restarts the quiet period', (t) => {
  let clock = performance.now();
  t.mock.method(performance, 'now', () => clock);
  t.mock.method(console, 'log', () => {});
  log('a');
  clock += 3_600_000;
  assert.equal(msSinceLastLog(), 3_600_000);
  log('b');
  assert.equal(msSinceLastLog(), 0);
});

const http = (status, data = '') => ({ response: { status, data } });
const net = (code) => Object.assign(new Error(code), { code, isAxiosError: true });

test('wasRefused: ABS answered or the connection never opened', () => {
  for (const e of [http(400), http(401), http(404), http(500), http(301), net('ECONNREFUSED'), net('ENOTFOUND')]) assert.equal(wasRefused(e), true);
  for (const e of [http(502), http(503), http(504), net('ECONNABORTED'), net('ECONNRESET'), net('ETIMEDOUT')]) assert.equal(wasRefused(e), false);
});

test('isAlreadyRunning matches ABS busy answers only', () => {
  assert.equal(isAlreadyRunning(http(400, 'Audiobook is already processing')), true);
  assert.equal(isAlreadyRunning(http(400, 'Library item is already in queue or processing')), true);
  assert.equal(isAlreadyRunning(http(400, 'Invalid audiobook: no audio tracks')), false);
  assert.equal(isAlreadyRunning(http(500, 'already processing')), false);
  assert.equal(isAlreadyRunning(net('ECONNRESET')), false);
});

test('isTransient: no usable answer, but not a plain bug', () => {
  for (const e of [net('ECONNREFUSED'), net('ECONNABORTED'), http(502), http(504), { code: 'EBADRESPONSE' }]) assert.equal(isTransient(e), true);
  for (const e of [http(500), http(404), http(400), new TypeError('x'), null]) assert.equal(isTransient(e), false);
  assert.equal(isNotFound(http(404)), true);
  assert.equal(isNotFound(net('ECONNREFUSED')), false);
});
