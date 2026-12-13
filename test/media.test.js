'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const media = require('../src/media');

const cfg = (over = {}) => ({
  bitrateSource: false, bitrateKbps: 128, bitrateCapKbps: null, convertSingleFiles: false, convertNonM4b: false, ...over,
});

test('multiFileBitrate', () => {
  assert.equal(media.multiFileBitrate(cfg(), 320), 128); // fixed BITRATE
  assert.equal(media.multiFileBitrate(cfg({ bitrateCapKbps: 64 }), 128), 64);
  assert.equal(media.multiFileBitrate(cfg({ bitrateCapKbps: 64 }), 32), 32); // never upscale
  assert.equal(media.multiFileBitrate(cfg({ bitrateCapKbps: 64 }), null), 64);
  assert.equal(media.multiFileBitrate(cfg({ bitrateSource: true, bitrateKbps: null }), 96), 96);
  assert.equal(media.multiFileBitrate(cfg({ bitrateSource: true, bitrateKbps: null }), null), 128);
});

test('singleFileBitrate never exceeds the source', () => {
  assert.equal(media.singleFileBitrate(cfg({ bitrateCapKbps: 64 }), 128), 64);
  assert.equal(media.singleFileBitrate(cfg({ bitrateCapKbps: 64 }), 48), 48);
  assert.equal(media.singleFileBitrate(cfg({ bitrateCapKbps: 64 }), null), 64);
  assert.equal(media.singleFileBitrate(cfg({ bitrateKbps: null }), null), 128);
});

test('singleFileDecision', () => {
  const cap = cfg({ bitrateCapKbps: 64, convertSingleFiles: true });
  assert.equal(media.singleFileDecision(cap, { path: '/a/b.m4b', bitrateKbps: 70 }).convert, false); // within 10%
  assert.equal(media.singleFileDecision(cap, { path: '/a/b.m4b', bitrateKbps: 71 }).convert, true);
  const nonM4b = cfg({ convertNonM4b: true });
  assert.equal(media.singleFileDecision(nonM4b, { path: '/a/b.mp3', bitrateKbps: 32 }).convert, true);
  assert.equal(media.singleFileDecision(nonM4b, { path: '/a/b.M4B', bitrateKbps: 32 }).convert, false);
});

test('getMetadataDifferences ignores empty ABS fields', () => {
  const metadata = { title: 'Book', authors: [{ name: 'A' }], narrators: [], genres: [], series: [{ name: 'S', sequence: '2' }] };
  assert.deepEqual(
    media.getMetadataDifferences(metadata, { tagTitle: 'Book', tagArtist: 'A', tagAlbum: 'Book', tagGrouping: 'S #2' }),
    [],
  );
  assert.deepEqual(media.getMetadataDifferences(metadata, { tagTitle: 'Old', tagArtist: 'A', tagAlbum: 'Book' }), ['title', 'series']);
});

test('evaluateEncodeOutcome: multi-file', () => {
  const pending = { requestedKbps: 64 };
  assert.deepEqual(media.evaluateEncodeOutcome(pending, [{ path: '/x.m4b', bitrateKbps: 63 }]), { succeeded: true, bitrateMatched: true, lengthMatched: null });
  assert.deepEqual(media.evaluateEncodeOutcome(pending, [{ path: '/x.m4b', bitrateKbps: 128 }]), { succeeded: true, bitrateMatched: false, lengthMatched: null });
  assert.equal(media.evaluateEncodeOutcome(pending, [{}, {}]).succeeded, false);
});

test('evaluateEncodeOutcome: single-file', () => {
  const pending = { requestedKbps: 64, singleFile: true };
  assert.equal(media.evaluateEncodeOutcome(pending, [{ path: '/x.m4b', bitrateKbps: 65 }]).succeeded, true);
  assert.equal(media.evaluateEncodeOutcome(pending, [{ path: '/x.m4b', bitrateKbps: 128 }]).succeeded, false); // unchanged
  assert.equal(media.evaluateEncodeOutcome(pending, [{ path: '/x.mp3', bitrateKbps: 64 }]).succeeded, false);
});

test('summarizeAudioFiles', () => {
  assert.equal(media.summarizeAudioFiles([]), null);
  assert.deepEqual(
    media.summarizeAudioFiles([
      { path: '/lib/A/1.mp3', codec: 'mp3', bitrateKbps: 128, channels: 2 },
      { path: '/lib/A/2.mp3', codec: 'mp3', bitrateKbps: 192, channels: 2 },
    ]),
    { fileCount: 2, path: '/lib/A', codec: 'mp3', bitrate: '192k', sizeBytes: null, durationSec: null, channels: 2 },
  );
  assert.equal(
    media.summarizeAudioFiles([{ path: '/a/b.m4b', codec: 'aac', bitrateKbps: 64, sizeBytes: 1000, channels: 1 }]).sizeBytes,
    1000,
  );
});

test('totalSizeBytes sums sizes and refuses a partial total', () => {
  assert.equal(media.totalSizeBytes([]), null);
  assert.equal(media.totalSizeBytes([{ sizeBytes: 100 }, { sizeBytes: 250 }]), 350);
  assert.equal(media.totalSizeBytes([{ sizeBytes: 100 }, { sizeBytes: null }]), null);
});

test('formatBytes, describeSizeChange and describeTotalSize', () => {
  assert.equal(media.formatBytes(512), '512 B');
  assert.equal(media.formatBytes(1536), '1.5 KB');
  assert.equal(media.formatBytes(432_316_006), '412.3 MB');
  assert.equal(media.formatBytes(2.5 * 1024 ** 3), '2.5 GB');
  assert.equal(media.describeSizeChange(400 * 1024 ** 2, 200 * 1024 ** 2), '400.0 MB -> 200.0 MB, 200.0 MB (50%) smaller');
  assert.equal(media.describeSizeChange(100 * 1024 ** 2, 112 * 1024 ** 2), '100.0 MB -> 112.0 MB, 12.0 MB (12%) larger');
  assert.equal(media.describeSizeChange(1000, 1001), '1000 B -> 1001 B, 1 B (<1%) larger');
  assert.equal(media.describeSizeChange(1000, 1000), '1000 B -> 1000 B, same size');
  assert.equal(media.describeSizeChange(null, 1000), null);
  assert.equal(media.describeSizeChange(1000, undefined), null);
  assert.equal(media.describeTotalSize([{ sizeBytes: 1024 ** 2 }, { sizeBytes: 1024 ** 2 }]), '2.0 MB');
  assert.equal(media.describeTotalSize([{ sizeBytes: 1024 }, { sizeBytes: null }]), null);
  assert.equal(media.describeTotalSize([]), null);
});

test('singleFileDecision never re-encodes a book this converter already encoded at target', () => {
  const cap = cfg({ bitrateCapKbps: 64, convertSingleFiles: true, convertNonM4b: true });
  const staleAbs = { path: '/a/b.m4b', bitrateKbps: 126 };
  assert.equal(media.singleFileDecision(cap, staleAbs).convert, true);
  const guarded = media.singleFileDecision(cap, staleAbs, 64);
  assert.equal(guarded.convert, false);
  assert.equal(guarded.alreadyEncoded, true);
  // Encoded at a higher bitrate than today's target (cap was lowered): re-encode is legitimate
  assert.equal(media.singleFileDecision(cfg({ bitrateCapKbps: 48, convertSingleFiles: true }), staleAbs, 64).convert, true);
});

test('alreadyEncoded', () => {
  assert.equal(media.alreadyEncoded(64, undefined), false);
  assert.equal(media.alreadyEncoded(64, 70), true); // within 10%
  assert.equal(media.alreadyEncoded(64, 71), false);
  assert.equal(media.alreadyEncoded(null, 128), true); // CONVERT_NON_M4B only: any earlier encode counts
  assert.equal(media.alreadyEncoded(64, '64'), false); // malformed entry is ignored
});

test('singleFileDecision ignores an encoded record when the file is not m4b', () => {
  const config = cfg({ convertSingleFiles: true, convertNonM4b: true, bitrateCapKbps: 64 });
  const mp3 = media.singleFileDecision(config, { path: '/x/a.mp3', bitrateKbps: 128 }, 64);
  assert.equal(mp3.encodedRecordStale, true);
  assert.equal(mp3.alreadyEncoded, false);
  assert.equal(mp3.convert, true);
  // An m4b, or a file whose path is unknown, keeps the guard
  assert.equal(media.singleFileDecision(config, { path: '/x/a.m4b', bitrateKbps: 128 }, 64).convert, false);
  assert.equal(media.singleFileDecision(config, { path: null, bitrateKbps: 128 }, 64).convert, false);
  assert.equal(media.singleFileDecision(config, { path: null, bitrateKbps: 128 }, 64).encodedRecordStale, false);
});

test('evaluateEncodeOutcome: CODEC=copy needs one m4b, not a bitrate', () => {
  const pending = { singleFile: true, requestedKbps: 64, codec: 'copy' };
  assert.deepEqual(media.evaluateEncodeOutcome(pending, [{ path: '/x/a.m4b', bitrateKbps: 128 }]), { succeeded: true, bitrateMatched: null, lengthMatched: null });
  assert.equal(media.evaluateEncodeOutcome(pending, [{ path: '/x/a.mp3', bitrateKbps: 128 }]).succeeded, false);
  assert.equal(media.evaluateEncodeOutcome({ ...pending, codec: 'aac' }, [{ path: '/x/a.m4b', bitrateKbps: 128 }]).succeeded, false);
});

test('totalDurationSec sums lengths and refuses a partial total', () => {
  assert.equal(media.totalDurationSec([]), null);
  assert.equal(media.totalDurationSec([{ durationSec: 60 }, { durationSec: 90.5 }]), 150.5);
  assert.equal(media.totalDurationSec([{ durationSec: 60 }, { durationSec: null }]), null);
});

test('lengthMatches allows 1% or 30 s, whichever is larger; unknown is null', () => {
  assert.equal(media.lengthMatches(600, 629), true); // 10 min: 30 s floor
  assert.equal(media.lengthMatches(600, 570), true);
  assert.equal(media.lengthMatches(600, 569), false);
  assert.equal(media.lengthMatches(36000, 35700), true); // 10 h: 1% = 6 min
  assert.equal(media.lengthMatches(36000, 35500), false);
  assert.equal(media.lengthMatches(null, 100), null);
  assert.equal(media.lengthMatches(100, 0), null);
});

test('evaluateEncodeOutcome reports a result of the wrong length', () => {
  const pending = { singleFile: false, requestedKbps: 64, before: { durationSec: 36000 } };
  assert.deepEqual(media.evaluateEncodeOutcome(pending, [{ path: '/x.m4b', bitrateKbps: 64, durationSec: 35990 }]), { succeeded: true, bitrateMatched: true, lengthMatched: true });
  assert.deepEqual(media.evaluateEncodeOutcome(pending, [{ path: '/x.m4b', bitrateKbps: 64, durationSec: 1800 }]), { succeeded: true, bitrateMatched: true, lengthMatched: false });
  // A failed encode isn't length-checked
  assert.equal(media.evaluateEncodeOutcome(pending, [{ path: '/a.mp3' }, { path: '/b.mp3' }]).lengthMatched, null);
});

test('summarizeAudioFiles includes the total length', () => {
  assert.equal(media.summarizeAudioFiles([{ path: '/a/1.mp3', durationSec: 100 }, { path: '/a/2.mp3', durationSec: 50 }]).durationSec, 150);
});
