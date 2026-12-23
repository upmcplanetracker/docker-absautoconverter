'use strict';

// Outage notifications, and work cut off by a restart.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { Converter } = require('../src/converter');
const { FailureTracker, MAX_INTERRUPTIONS } = require('../src/failures');
const { ProgressFeed } = require('../src/progress-feed');
const { OutageAlert, ALERT_AFTER_MS } = require('../src/outage-alert');

const MB = 1024 * 1024;
const httpError = (status) => Object.assign(new Error(`status ${status}`), { response: { status, data: 'x' } });
const netError = (code) => Object.assign(new Error(code), { code, isAxiosError: true });
const unreachable = { kind: 'unreachable', admin: false, detail: 'ECONNREFUSED' };
const refused = (admin = false) => ({ kind: 'refused', admin, detail: 'HTTP 401' });

function makeAlert() {
  const sent = [];
  const recovered = [];
  const time = { now: 0 };
  const alert = new OutageAlert({ notify: (body, type) => sent.push([type, body]), log: () => {}, onRecovered: (k) => recovered.push(k), clock: () => time.now });
  return { alert, sent, recovered, time };
}

test('a short silence is not reported, a long one once, and its end once', () => {
  const { alert, sent, recovered, time } = makeAlert();
  alert.update(unreachable, false);
  time.now += 60 * 1000;
  alert.update(null, false);
  // Counting starts over
  time.now += ALERT_AFTER_MS;
  alert.update(unreachable, false);
  assert.deepEqual(sent, []);
  time.now += ALERT_AFTER_MS;
  alert.update(unreachable, false);
  time.now += ALERT_AFTER_MS;
  alert.update(unreachable, false);
  assert.equal(sent.length, 1);
  assert.match(sent[0][1], /has not answered for 5m 0s \(ECONNREFUSED\)/);
  alert.update(null, false);
  alert.update(null, false);
  assert.deepEqual(sent.map(([type]) => type), ['failure', 'success']);
  assert.deepEqual(recovered, ['unreachable']);
});

test('a lost live feed counts as silence from then on, unless it comes back', () => {
  const { alert, sent, time } = makeAlert();
  alert.suspect();
  time.now += ALERT_AFTER_MS;
  alert.unsuspect();
  alert.update(unreachable, false);
  assert.equal(sent.length, 0);
  alert.update(null, false);
  alert.suspect();
  time.now += ALERT_AFTER_MS;
  alert.update(unreachable, false);
  assert.equal(sent.length, 1);
});

test('a refused token is reported at once, and a non-admin one until an admin request works', () => {
  const { alert, sent } = makeAlert();
  alert.update(refused(true), false);
  alert.update(refused(true), false);
  assert.equal(sent.length, 1);
  assert.match(sent[0][1], /refuses the API token \(HTTP 401\)/);
  alert.update(null, false); // could read, started nothing: proves nothing
  assert.equal(sent.length, 1);
  alert.update(null, true);
  assert.match(sent[1][1], /accepts the API token again/);
});

// ------------------------------------------------------------------ converter

const item = (id, over = {}) => ({ id, title: `Book ${id}`, updatedAt: 1, isFile: false, metadataKey: `k-${id}`, ...over });
const parts = [1, 2].map((n) => ({ path: `/lib/x/${n}.mp3`, codec: 'mp3', bitrateKbps: 128, durationSec: 1800, sizeBytes: 30 * MB, metaTags: { tagTitle: 'Old' } }));

function setup(world, configOver = {}) {
  const logs = [];
  const log = (m) => logs.push(m);
  const calls = { encode: 0, embed: 0 };
  const client = {
    getTasks: async () => { if (world.tasksError) throw world.tasksError; return { activeCount: 0, activeItemIds: new Set(), embedBusyItemIds: new Set() }; },
    listLibraries: async () => [{ id: 'lib', name: 'Audiobooks' }],
    listItems: async (_id, kind) => ({ items: world[kind] || [], hasMore: false }),
    scanItem: async () => {},
    getItemDetails: async () => world.details,
    encodeM4b: async () => { if (world.encodeError) throw world.encodeError; calls.encode++; },
    embedMetadata: async () => { calls.embed++; },
  };
  const config = {
    libraryIds: ['lib'], maxParallelConversions: 5, bitrateSource: false, bitrateKbps: 128, bitrateCapKbps: null, codec: null,
    maxConversionFailures: 2, conversionLogPath: null, embedMetadata: false, convertSingleFiles: false, convertNonM4b: false,
    doNotMergeM4b: false, singleFileCheckBudget: 500, maxPendingEmbeds: 10, ...configOver,
  };
  const failures = new FailureTracker({ path: null, maxFailures: config.maxConversionFailures, log });
  return { converter: new Converter({ config, client, failures, log }), failures, calls, text: () => logs.join('\n') };
}

test('cycles say what went wrong with Audiobookshelf', async () => {
  const world = { multi: [item('a')], details: { updatedAt: 1, metadata: {}, files: parts } };
  const { converter } = setup(world);
  world.tasksError = httpError(401);
  await converter.runCycle();
  assert.deepEqual([converter.outage.kind, converter.outage.admin], ['refused', false]);
  world.tasksError = netError('ECONNREFUSED');
  await converter.runCycle();
  assert.equal(converter.outage.kind, 'unreachable');
  delete world.tasksError;
  // ABS lets a non-admin read, but not start an encode
  world.encodeError = httpError(403);
  await converter.runCycle();
  assert.deepEqual([converter.outage.kind, converter.outage.admin, converter.adminOk], ['refused', true, false]);
  delete world.encodeError;
  await converter.runCycle();
  assert.deepEqual([converter.outage, converter.adminOk], [null, true]);
});

test('encodes cut off by an Audiobookshelf restart do not count as failures, up to a limit', async () => {
  const { converter, failures, calls, text } = setup({ multi: [item('a')], details: { updatedAt: 1, metadata: {}, files: parts } });
  for (let i = 0; i < MAX_INTERRUPTIONS; i++) {
    await converter.runCycle();
    converter.markUnwatched();
  }
  await converter.runCycle();
  assert.equal(failures.entries.get('a').count, 0);
  assert.match(text(), /"Book a" was cut off by a restart, it will be retried \(3\/3 not counted as a failure\)/);
  // The book may be what brings ABS down: from now on it counts, until blocked
  for (let i = 0; i < 6; i++) {
    converter.markUnwatched();
    await converter.runCycle();
  }
  assert.equal(calls.encode, MAX_INTERRUPTIONS + 2);
  assert.equal(failures.isBlocked('a', 'k-a'), true);
});

test('a reported failure, or one while the feed was up, still counts', async () => {
  const world = { multi: [item('a')], details: { updatedAt: 1, metadata: {}, files: parts } };
  const watched = setup(world);
  await watched.converter.runCycle();
  await watched.converter.runCycle();
  assert.equal(watched.failures.entries.get('a').count, 1);

  const reported = setup(world);
  await reported.converter.runCycle();
  reported.converter.markUnwatched();
  await reported.converter.handleTaskFinished('a', { action: 'encode-m4b', isFailed: true, error: 'disk full' });
  assert.equal(reported.failures.entries.get('a').count, 1);
});

test('queued embeds lost in a restart do not count either', async () => {
  const world = { single: [item('e')], details: { updatedAt: 1, metadata: { title: 'New' }, files: [{ ...parts[0], path: '/lib/x/a.m4b' }] } };
  const { converter, failures, calls } = setup(world, { embedMetadata: true });
  await converter.runCycle();
  converter.markUnwatched();
  await converter.runCycle();
  assert.equal(calls.embed, 2);
  assert.equal(failures.entries.get('e').count, 0);
});

test('interruptions survive a restart of the converter', () => {
  const statePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'abs-outages-')), 'failures.json');
  const tracker = () => { const t = new FailureTracker({ path: statePath, maxFailures: 3, log: () => {} }); t.load(); return t; };
  for (let i = 0; i < MAX_INTERRUPTIONS; i++) assert.equal(tracker().interrupt('a', 'A', 'k'), true);
  assert.equal(tracker().interrupt('a', 'A', 'k'), false);
  tracker().record('a', 'A', 'k');
  assert.equal(tracker().interrupt('a', 'A', 'k'), false, 'a counted failure does not reset them');
  tracker().clear('a');
  assert.equal(tracker().interrupt('a', 'A', 'k'), true, 'a success does');
});

test('the live feed reports outages and refusals, and can be started again', () => {
  const sockets = [];
  const io = () => {
    const socket = new EventEmitter();
    socket.fire = socket.emit.bind(socket);
    socket.emit = () => true;
    socket.disconnect = () => { socket.gone = true; };
    sockets.push(socket);
    return socket;
  };
  const events = [];
  const feed = new ProgressFeed({ domain: 'http://abs', token: 't', log: () => {}, onProgress: () => {}, onOutage: () => events.push('outage'), onRefused: () => events.push('refused'), io });
  feed.start();
  sockets[0].fire('connect_error', new Error('x'));
  sockets[0].fire('connect_error', new Error('x'));
  sockets[0].fire('auth_failed', {});
  assert.deepEqual(events, ['outage', 'refused']);
  assert.equal(feed.stopped, true);
  feed.start();
  assert.equal(feed.stopped, false);
  assert.equal(sockets.length, 2);
});
