'use strict';

/** Re-encode single files only when more than this far above target */
const SINGLE_FILE_TOLERANCE = 1.1;
/** Default when neither source nor target bitrate is known */
const FALLBACK_KBPS = 128;
/**
 * Lowest bitrate requested on the strength of a source bitrate alone. ABS's
 * size and duration can describe a half-copied file, which makes the average
 * absurdly low; encoding at it would ruin the book for good. An explicit
 * lower BITRATE or BITRATE_CAP still applies.
 */
const MIN_SOURCE_KBPS = 32;
/**
 * A finished encode may differ in length from its source by this share or
 * LENGTH_TOLERANCE_MIN_SEC, whichever is larger. Merging many parts adds a
 * little encoder padding per file; a truncated encode is normally far off.
 */
const LENGTH_TOLERANCE_RATIO = 0.01;
const LENGTH_TOLERANCE_MIN_SEC = 30;

/**
 * Highest known bitrate across an item's audio files, in kbps.
 * @param {Array<{ bitrateKbps: number | null }>} files
 * @returns {number | null}
 */
function sourceKbpsOf(files) {
  if (!files || files.length === 0) return null;
  const max = Math.max(...files.map((f) => f.bitrateKbps || 0));
  return max > 0 ? max : null;
}

/**
 * Total size of an item's audio files in bytes, or null if any size is unknown
 * (a partial total would make the before/after comparison misleading).
 * @param {Array<{ sizeBytes?: number | null }>} files
 * @returns {number | null}
 */
function totalSizeBytes(files) {
  if (!files || files.length === 0) return null;
  let total = 0;
  for (const f of files) {
    if (!(f.sizeBytes > 0)) return null;
    total += f.sizeBytes;
  }
  return total;
}

/**
 * Total length of an item's audio files in seconds, or null if any file's
 * length is unknown (a partial total would fail the length check wrongly).
 * @param {Array<{ durationSec?: number | null }>} files
 * @returns {number | null}
 */
function totalDurationSec(files) {
  if (!files || files.length === 0) return null;
  let total = 0;
  for (const f of files) {
    if (!(f.durationSec > 0)) return null;
    total += f.durationSec;
  }
  return total;
}

/**
 * Whether an encode kept the book's length.
 * @param {number | null | undefined} beforeSec
 * @param {number | null | undefined} afterSec
 * @returns {boolean | null} null when either length is unknown
 */
function lengthMatches(beforeSec, afterSec) {
  if (!(beforeSec > 0) || !(afterSec > 0)) return null;
  const tolerance = Math.max(beforeSec * LENGTH_TOLERANCE_RATIO, LENGTH_TOLERANCE_MIN_SEC);
  return Math.abs(afterSec - beforeSec) <= tolerance;
}

/**
 * Whether a book's audio no longer adds up to what it was before ABS worked
 * on it. ABS moves parts 2..n to its cache and overwrites part 1 in place,
 * so an ABS crash, a full disk or a failed move leaves a partial (or doubled)
 * book that must never be encoded as if it were whole.
 * Compares lengths; when a length is unknown, the number of files.
 * @param {{ durationSec?: number | null, fileCount?: number } | null | undefined} before
 * @param {Array<{ durationSec?: number | null }>} files current, not empty
 * @returns {boolean}
 */
function isDamaged(before, files) {
  if (!before) return false;
  const matches = lengthMatches(before.durationSec, totalDurationSec(files));
  return matches === null ? files.length !== before.fileCount : !matches;
}

/**
 * Whether the encoded file has all of the book's chapters. ABS writes the
 * chapters it has for the book into the m4b, so fewer in the file means that
 * players other than ABS show the wrong ones, or none.
 * @param {number | null | undefined} before chapters ABS had before the encode
 * @param {Array<{ chapterCount?: number | null }>} files
 * @returns {boolean | null} null when either number is unknown
 */
function hasAllChapters(before, files) {
  if (!Number.isInteger(before) || files.length !== 1 || !Number.isInteger(files[0].chapterCount)) return null;
  return files[0].chapterCount >= before;
}

/**
 * Whether the files are exactly the ones recorded before the work started.
 * @param {ReturnType<typeof summarizeAudioFiles>} before
 * @param {Array<object>} files
 * @returns {boolean} false when a size is unknown
 */
function isUnchanged(before, files) {
  const now = summarizeAudioFiles(files);
  return !!before && !!now && before.sizeBytes > 0
    && before.sizeBytes === now.sizeBytes && before.fileCount === now.fileCount && before.path === now.path;
}

/**
 * Whether every file of a book is known to be mono. ABS encodes to stereo
 * unless told otherwise, which spends half the bitrate on a copy of the same
 * sound.
 * @param {Array<{ channels?: number | null }>} files
 * @returns {boolean}
 */
const isMono = (files) => files.length > 0 && files.every((f) => f.channels === 1);

const SIZE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

/**
 * Human-readable size with 1024-based units, e.g. 412.3 MB.
 * @param {number} bytes
 * @returns {string}
 */
function formatBytes(bytes) {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < SIZE_UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${SIZE_UNITS[unit]}`;
}

/**
 * Total size of an item's audio files for the "Starting …" lines, e.g. 412.3 MB.
 * @param {Array<{ sizeBytes?: number | null }>} files
 * @returns {string | null} null when any file's size is unknown
 */
function describeTotalSize(files) {
  const total = totalSizeBytes(files);
  return total === null ? null : formatBytes(total);
}

/**
 * Size change with absolute and relative difference, for the completion and
 * summary lines, e.g. "412.3 MB -> 206.1 MB, 206.2 MB (50%) smaller".
 * A change that rounds to 0% but isn't zero shows as "<1%".
 * @param {number | null | undefined} beforeBytes
 * @param {number | null | undefined} afterBytes
 * @returns {string | null} null when either size is unknown
 */
function describeSizeChange(beforeBytes, afterBytes) {
  if (!(beforeBytes > 0) || !(afterBytes > 0)) return null;
  const sizes = `${formatBytes(beforeBytes)} -> ${formatBytes(afterBytes)}`;
  const delta = afterBytes - beforeBytes;
  if (delta === 0) return `${sizes}, same size`;
  const pct = Math.round((Math.abs(delta) / beforeBytes) * 100);
  const pctText = pct === 0 ? '<1%' : `${pct}%`;
  return `${sizes}, ${formatBytes(Math.abs(delta))} (${pctText}) ${delta < 0 ? 'smaller' : 'larger'}`;
}

/**
 * Compact before/after description of an item's audio files.
 * @param {Array<{ path: string | null, codec: string | null, bitrateKbps: number | null, sizeBytes?: number | null, channels: number | null }>} files
 */
function summarizeAudioFiles(files) {
  if (!files || files.length === 0) return null;
  const first = files[0];
  const kbps = sourceKbpsOf(files);
  return {
    fileCount: files.length,
    // For multi-file books log the containing folder, for single files the full path
    path: files.length === 1 ? first.path : (first.path ? first.path.substring(0, first.path.lastIndexOf('/')) : null),
    codec: first.codec,
    bitrate: kbps ? `${kbps}k` : null,
    sizeBytes: totalSizeBytes(files),
    durationSec: totalDurationSec(files),
    channels: first.channels,
  };
}

/** @param {string | null} path */
const isM4bPath = (path) => (path || '').toLowerCase().endsWith('.m4b');

/**
 * Target bitrate used to decide whether a single file needs re-encoding:
 * BITRATE_CAP if set, otherwise BITRATE (null for BITRATE=source).
 * @param {{ bitrateCapKbps: number | null, bitrateKbps: number | null }} config
 */
function singleFileTargetKbps(config) {
  return config.bitrateCapKbps || config.bitrateKbps || null;
}

/**
 * Bitrate for a multi-file merge.
 * - BITRATE_CAP: lower of source and cap (cap if source unknown)
 * - BITRATE=source: source (128k if unknown)
 * - otherwise: BITRATE
 * A source below MIN_SOURCE_KBPS counts as MIN_SOURCE_KBPS.
 * @param {{ bitrateSource: boolean, bitrateKbps: number | null, bitrateCapKbps: number | null }} config
 * @param {number | null} sourceKbps
 * @returns {number}
 */
function multiFileBitrate(config, sourceKbps) {
  const source = sourceKbps ? Math.max(sourceKbps, MIN_SOURCE_KBPS) : null;
  if (config.bitrateCapKbps) return source ? Math.min(source, config.bitrateCapKbps) : config.bitrateCapKbps;
  if (config.bitrateSource) return source || FALLBACK_KBPS;
  return config.bitrateKbps;
}

/**
 * Bitrate for a single-file re-encode: never above the source (or
 * MIN_SOURCE_KBPS), so nothing is upscaled; target (or 128k) when the source bitrate is unknown.
 * @param {{ bitrateKbps: number | null, bitrateCapKbps: number | null }} config
 * @param {number | null} sourceKbps
 * @returns {number}
 */
function singleFileBitrate(config, sourceKbps) {
  const target = singleFileTargetKbps(config);
  if (sourceKbps) return Math.min(Math.max(sourceKbps, MIN_SOURCE_KBPS), target || Infinity);
  return target || FALLBACK_KBPS;
}

/**
 * True if this converter already encoded the book at or below the current
 * target (+10%), so encoding it again could only lose quality. With no
 * bitrate target (CONVERT_NON_M4B only), any earlier encode counts.
 * @param {number | null} targetKbps
 * @param {number | null | undefined} encodedKbps kbps recorded when we encoded it
 */
function alreadyEncoded(targetKbps, encodedKbps) {
  if (typeof encodedKbps !== 'number' || encodedKbps <= 0) return false;
  return !targetKbps || encodedKbps <= targetKbps * SINGLE_FILE_TOLERANCE;
}

/**
 * Decide what to do with a single-file book.
 *
 * A book this converter already encoded at or below target is never
 * converted again, whatever bitrate Audiobookshelf reports for it. The one
 * exception: the encoder always writes an m4b, so a record for a file that
 * is (known to be) something else is stale — the encode never landed, e.g.
 * it failed while the converter was restarting — and is ignored.
 * @param {object} config
 * @param {{ path: string | null, bitrateKbps: number | null }} file
 * @param {number | null} [encodedKbps] kbps recorded when this converter encoded the book
 * @returns {{ convert: boolean, isM4b: boolean, targetKbps: number | null, aboveTarget: boolean, alreadyEncoded: boolean, encodedRecordStale: boolean }}
 */
function singleFileDecision(config, file, encodedKbps = null) {
  const targetKbps = singleFileTargetKbps(config);
  const sourceKbps = file.bitrateKbps || 0;
  const isM4b = isM4bPath(file.path);
  const recorded = alreadyEncoded(targetKbps, encodedKbps);
  const encodedRecordStale = recorded && file.path != null && !isM4b;
  const done = recorded && !encodedRecordStale;
  const aboveTarget = !!(targetKbps && sourceKbps > targetKbps * SINGLE_FILE_TOLERANCE);
  const wantsFormat = config.convertNonM4b && !isM4b;
  const wantsBitrate = !!config.convertSingleFiles && aboveTarget;
  return { convert: !done && (wantsFormat || wantsBitrate), isM4b, targetKbps, aboveTarget, alreadyEncoded: done, encodedRecordStale };
}

// Mirrors getFFMetadataObject() in Audiobookshelf: the tags ABS writes when
// embedding metadata, keyed by the field its scanner reads them back into.
const TAG_LABELS = {
  tagTitle: 'title',
  tagArtist: 'author',
  tagAlbum: 'album',
  tagComposer: 'narrator',
  tagGenre: 'genre',
  tagDate: 'year',
  tagGrouping: 'series',
};

/** Array elements that aren't null, or [] for anything that isn't an array */
const listOf = (v) => (Array.isArray(v) ? v.filter((e) => e != null) : []);

/** @param {object} metadata expanded ABS book metadata */
function getExpectedTags(metadata) {
  return {
    tagTitle: metadata.title,
    tagArtist: listOf(metadata.authors).map((a) => a.name).join(', '),
    tagAlbum: (metadata.title || '') + (metadata.subtitle ? `: ${metadata.subtitle}` : ''),
    tagComposer: listOf(metadata.narrators).join(', '),
    tagGenre: listOf(metadata.genres).join('; '),
    tagDate: metadata.publishedYear,
    tagGrouping: listOf(metadata.series).map((s) => s.name + (s.sequence ? ` #${s.sequence}` : '')).join('; '),
  };
}

/**
 * Labels of fields whose embedded tag differs from ABS. ABS skips empty
 * values instead of clearing the tag, so empty ABS fields are not compared.
 * @param {object} metadata
 * @param {Record<string, unknown>} metaTags
 * @returns {string[]}
 */
function getMetadataDifferences(metadata, metaTags) {
  const differences = [];
  for (const [tag, expected] of Object.entries(getExpectedTags(metadata || {}))) {
    const want = expected == null ? '' : String(expected).trim();
    if (!want) continue;
    const have = metaTags[tag] == null ? '' : String(metaTags[tag]).trim();
    if (want !== have) differences.push(TAG_LABELS[tag]);
  }
  return differences;
}

/**
 * Evaluate an encode once its task is no longer active.
 * ABS drops finished tasks from /api/tasks, so success is read from the
 * item's files: multi-file → exactly one m4b now; single-file → one m4b at
 * or below the requested bitrate (+10%), or one whose size changed: the
 * encoder can overshoot a very low bitrate, and encoding its output again
 * would only lose quality. With CODEC=copy the bitrate is not applied, so
 * one m4b is enough and no bitrate is compared.
 *
 * `lengthMatched` compares the result's length with the source's
 * (`pending.before.durationSec`); false means ABS replaced the book with a
 * file of the wrong length, which the caller must not count as converted.
 * @param {{ singleFile?: boolean, requestedKbps: number, codec?: string | null, reportedFailed?: boolean, before?: { durationSec?: number | null, sizeBytes?: number | null } | null }} pending
 * @param {Array<{ path: string | null, bitrateKbps: number | null, durationSec?: number | null }>} files
 * @returns {{ succeeded: boolean, bitrateMatched: boolean | null, lengthMatched: boolean | null }}
 */
function evaluateEncodeOutcome(pending, files) {
  const copy = pending.codec === 'copy';
  // The encoder always writes an m4b; an unknown path gets the benefit of the doubt
  const path = (files[0] && files[0].path) || '';
  let succeeded = files.length === 1 && (path === '' || isM4bPath(path));
  if (succeeded && pending.singleFile && !copy) {
    const actual = files[0].bitrateKbps || 0;
    const bitrateOk = pending.requestedKbps > 0 && actual > 0 && actual <= pending.requestedKbps * SINGLE_FILE_TOLERANCE;
    const beforeBytes = pending.before && pending.before.sizeBytes;
    const rewritten = !pending.reportedFailed && beforeBytes > 0 && files[0].sizeBytes > 0 && files[0].sizeBytes !== beforeBytes;
    succeeded = bitrateOk || rewritten;
  }

  // Encoders never hit the target exactly: allow 10% (at least 8 kbps)
  let bitrateMatched = null;
  const actualKbps = sourceKbpsOf(files);
  if (succeeded && !copy && pending.requestedKbps && actualKbps) {
    bitrateMatched = Math.abs(actualKbps - pending.requestedKbps) <= Math.max(pending.requestedKbps * 0.1, 8);
  }
  const lengthMatched = succeeded
    ? lengthMatches(pending.before && pending.before.durationSec, totalDurationSec(files))
    : null;
  return { succeeded, bitrateMatched, lengthMatched };
}

module.exports = {
  SINGLE_FILE_TOLERANCE,
  sourceKbpsOf,
  summarizeAudioFiles,
  totalSizeBytes,
  totalDurationSec,
  lengthMatches,
  isDamaged,
  hasAllChapters,
  isUnchanged,
  isMono,
  formatBytes,
  describeSizeChange,
  describeTotalSize,
  isM4bPath,
  singleFileTargetKbps,
  multiFileBitrate,
  singleFileBitrate,
  alreadyEncoded,
  singleFileDecision,
  getMetadataDifferences,
  evaluateEncodeOutcome,
};
