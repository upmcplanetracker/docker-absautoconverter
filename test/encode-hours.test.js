'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EncodeHours } = require('../src/encode-hours');

const at = (hour, minute = 0) => new Date(2026, 11, 13, hour, minute);

test('a simple range allows starts from its first hour up to, not including, its last', () => {
  const hours = EncodeHours.parse('1-7');
  assert.equal(hours.contains(at(0, 59)), false);
  assert.equal(hours.contains(at(1)), true);
  assert.equal(hours.contains(at(6, 59)), true);
  assert.equal(hours.contains(at(7)), false);
  assert.equal(hours.describe(), '01:00-07:00');
  assert.deepEqual(hours.openingHours(), [1]);
});

test('ranges may wrap past midnight and be combined', () => {
  const hours = EncodeHours.parse(' 22-6 , 12-14 ');
  for (const h of [22, 23, 0, 5, 12, 13]) assert.equal(hours.contains(at(h)), true, `hour ${h}`);
  for (const h of [6, 11, 14, 21]) assert.equal(hours.contains(at(h)), false, `hour ${h}`);
  assert.deepEqual(hours.openingHours(), [22, 12]);
  assert.equal(EncodeHours.parse('22-0').contains(at(23)), true);
  assert.equal(EncodeHours.parse('22-0').contains(at(0)), false);
});

test('0-24 is the whole day and never "opens"', () => {
  const hours = EncodeHours.parse('0-24');
  for (let h = 0; h < 24; h++) assert.equal(hours.contains(at(h)), true);
  assert.deepEqual(hours.openingHours(), []);
});

test('malformed or empty ranges are rejected with the bad part named', () => {
  assert.throws(() => EncodeHours.parse('1to7'), /"1to7" is not a range like "1-7"/);
  assert.throws(() => EncodeHours.parse('24-5'), /"24-5" must use hours/);
  assert.throws(() => EncodeHours.parse('1-25'), /"1-25" must use hours/);
  assert.throws(() => EncodeHours.parse('5-5'), /"5-5" is empty/);
  assert.throws(() => EncodeHours.parse(' , '), /no hour ranges given/);
});
