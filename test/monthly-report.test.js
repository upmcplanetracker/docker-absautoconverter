'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { MonthlyReport, REPORT_TYPE } = require('../src/monthly-report');

const MB = 1024 * 1024;
/** A local time, as ISO text */
const iso = (year, month, day, hour = 12) => new Date(year, month - 1, day, hour).toISOString();
const encode = (finishedAt, before = 400, after = 100, over = {}) => ({
  type: 'encode', title: 'Book', finishedAt, lengthMatched: true, before: { sizeBytes: before * MB }, after: { sizeBytes: after * MB }, ...over,
});

function setup(entries, at = new Date(2027, 0, 1, 0, 20)) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'abs-report-')), 'conversions.log');
  if (entries) fs.writeFileSync(file, entries.map((e) => (typeof e === 'string' ? e : JSON.stringify(e)) + '\n').join(''));
  const sent = [];
  const logs = [];
  const clock = { at };
  const make = () => new MonthlyReport({
    path: file,
    append: (entry) => fs.appendFileSync(file, JSON.stringify(entry) + '\n'),
    log: (m) => logs.push(m),
    notify: (m, type) => sent.push([m, type]),
    now: () => clock.at,
  });
  return { file, sent, logs, clock, make, report: make() };
}

test('reports the month before, with sizes and totals', () => {
  const { report, sent, logs, file } = setup([
    encode(iso(2026, 10, 7), 1000, 500),
    encode(iso(2026, 12, 1, 0)),
    encode(iso(2026, 12, 31, 23)),
    encode(iso(2027, 1, 1, 0), 9000, 1), // already the new month
    encode(iso(2026, 12, 9), 400, 90, { lengthMatched: false }),
    encode(iso(2026, 12, 9), null, 90), // size unknown: counted, left out of the sum
    { type: 'embed-metadata', title: 'B', finishedAt: iso(2026, 12, 10) },
  ]);
  report.run();
  const expected = 'December 2026: 3 converted (800.0 MB -> 200.0 MB, 600.0 MB (75%) smaller), 1 metadata embed(s), 1 with the wrong length. '
    + 'Since 2026-10-07: 5 converted, 9.9 GB saved';
  assert.deepEqual(sent, [[expected, 'success']]);
  assert.deepEqual(logs, [expected]);
  const last = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').pop());
  assert.equal(last.type, REPORT_TYPE);
  assert.equal(last.month, '2026-12');
});

test('once per month, also across restarts', () => {
  const { report, make, sent, clock, file } = setup([encode(iso(2026, 12, 5)), encode(iso(2027, 1, 5))]);
  report.run();
  report.run();
  make().run();
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0][0], /5000/);
  clock.at = new Date(2027, 1, 1, 0, 20);
  report.run();
  assert.equal(sent.length, 2);
  assert.match(sent[1][0], /^January 2027: 1 converted .*Since 2026-12-05: 2 converted, 600\.0 MB saved$/);
  // The file isn't read again until the month changes
  fs.rmSync(file);
  report.run();
  assert.equal(sent.length, 2);
});

test('January looks at December of the year before; the first month has no "since"', () => {
  const { report, sent } = setup([encode(iso(2026, 12, 5))]);
  report.run();
  assert.equal(sent[0][0], 'December 2026: 1 converted (400.0 MB -> 100.0 MB, 300.0 MB (75%) smaller)');
});

test('nothing to report: no work, no file, no log configured', () => {
  for (const entries of [[encode(iso(2026, 11, 5))], [], null]) {
    const { report, sent, logs } = setup(entries);
    report.run();
    assert.deepEqual([sent, logs], [[], []]);
  }
  const off = new MonthlyReport({ path: null, append: assert.fail, log: assert.fail, notify: assert.fail });
  off.run();
});

test('damaged lines are skipped, an unreadable log is a warning', () => {
  const { report, sent } = setup(['{"type":"encode","fini', 'null', '7', encode(iso(2026, 12, 5)), encode('not a date'), encode(undefined)]);
  report.run();
  assert.match(sent[0][0], /^December 2026: 1 converted/);
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'abs-report-'));
  const logs = [];
  const broken = new MonthlyReport({ path: folder, append: assert.fail, log: (m) => logs.push(m), notify: assert.fail });
  broken.run();
  assert.match(logs[0], /could not read .* for the monthly report/);
});

test('books that grew are not called saved', () => {
  const { report, sent } = setup([encode(iso(2026, 11, 5), 100, 300), encode(iso(2026, 12, 5), 100, 200)]);
  report.run();
  assert.equal(sent[0][0], 'December 2026: 1 converted (100.0 MB -> 200.0 MB, 100.0 MB (100%) larger). Since 2026-11-05: 2 converted, 300.0 MB more');
});
