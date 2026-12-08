'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { formatTimestamp, formatClock, formatDuration, wasRefused, isAlreadyRunning, isNotFound, isTransient } = require('../src/log');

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
