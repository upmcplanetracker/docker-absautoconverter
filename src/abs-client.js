'use strict';

const crypto = require('crypto');
const { posix } = require('path');
const axios = require('axios');

const PAGE_SIZE = 100;
/**
 * Sent with every paged list. Without a sort, ABS leaves the order to SQLite,
 * and a page could then repeat or miss books another page did not.
 */
const PAGE_SORT = 'addedAt';

/**
 * Thrown when ABS answers 2xx with a body that isn't what the endpoint
 * returns (an HTML login page from a proxy, a changed API). Reading such a
 * body as "empty" would look like "nothing running" or "no audio files" and
 * start duplicate work, so it is an error instead; `code` lets callers treat
 * it as transient.
 */
class UnexpectedResponseError extends Error {
  /** @param {string} endpoint e.g. "GET /api/tasks" */
  constructor(endpoint) {
    super(`${endpoint} returned an unexpected response body (is DOMAIN pointing at Audiobookshelf?)`);
    this.name = 'UnexpectedResponseError';
    this.code = 'EBADRESPONSE';
  }
}

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** ABS list filters are `<group>.<base64 value>` */
const tracksFilter = (value) => 'tracks.' + Buffer.from(value).toString('base64');

/**
 * Stable key for an item's metadata as returned by the library list endpoint.
 * Changes whenever the user edits the book's metadata in Audiobookshelf; used
 * to reset failure counts after a fix.
 * @param {object} metadata
 * @returns {string}
 */
function metadataKey(metadata) {
  return crypto.createHash('sha1').update(JSON.stringify(metadata || {})).digest('hex').slice(0, 16);
}

/**
 * Effective bitrate of an Audiobookshelf audio file, in kbps.
 *
 * ABS's stored `bitRate` can be stale: it has reported 126k for files already
 * re-encoded to 64k, which made the single-file scan re-encode them every
 * cycle. The file's average rate (size × 8 / duration) includes cover art and
 * container overhead, so it is never below the real audio bitrate; taking the
 * lower of the two only ever corrects an over-report.
 * @param {{ bitRate?: number, duration?: number, metadata?: { size?: number } }} f ABS audioFile
 * @returns {{ bitrateKbps: number | null, reportedKbps: number | null }}
 */
function fileBitrateKbps(f) {
  const reported = f.bitRate > 0 ? f.bitRate / 1000 : null;
  const size = f.metadata && f.metadata.size;
  const averaged = size > 0 && f.duration > 0 ? (size * 8) / f.duration / 1000 : null;
  const known = [reported, averaged].filter((v) => v != null);
  return {
    bitrateKbps: known.length > 0 ? Math.round(Math.min(...known)) : null,
    reportedKbps: reported != null ? Math.round(reported) : null,
  };
}

/**
 * Thin wrapper around the Audiobookshelf HTTP API. Every request uses Bearer
 * auth from a single axios instance with a timeout, so the token never
 * appears in a URL. The timeout covers the whole request: axios's own only
 * runs while no data arrives, so a body that trickles in would never end. Redirects are not followed: on a 301/302 the HTTP stack
 * would replay a POST as a GET, so a DOMAIN that redirects (http → https)
 * fails loudly with its status instead. Response bodies are checked for the
 * shape each endpoint returns (UnexpectedResponseError otherwise).
 */
class AbsClient {
  /**
   * @param {{ domain: string, token: string, httpTimeoutMs: number }} config
   * @param {import('axios').AxiosInstance} [http] injectable for tests
   */
  constructor(config, http) {
    this.http = http || createHttp(config);
  }

  /**
   * Active encode tasks plus embeds that are running or queued.
   * @returns {Promise<{ activeCount: number, activeItemIds: Set<string>, embedBusyItemIds: Set<string> }>}
   */
  async getTasks() {
    // include=queue also returns embeds waiting in ABS's metadata queue,
    // which only show up as tasks once they start running
    const { data } = await this.http.get('/api/tasks', { params: { include: 'queue' } });
    if (!isObject(data) || !Array.isArray(data.tasks)) throw new UnexpectedResponseError('GET /api/tasks');
    const tasks = data.tasks.filter(isObject);
    const isRunning = (t) => !t.isFinished && !t.isFailed;
    const active = tasks.filter((t) => typeof t.action === 'string' && t.action.includes('encode-m4b') && isRunning(t));
    return {
      activeCount: active.length,
      activeItemIds: new Set(active.map((t) => t.data && t.data.libraryItemId).filter(Boolean)),
      embedBusyItemIds: new Set([
        ...tasks.filter((t) => t.action === 'embed-metadata' && isRunning(t)).map((t) => t.data && t.data.libraryItemId),
        ...asArray(data.queuedTaskData && data.queuedTaskData.embedMetadata).filter(isObject).map((d) => d.libraryItemId),
      ].filter(Boolean)),
    };
  }

  /**
   * Libraries visible to the token's user.
   * @returns {Promise<Array<{ id: string, name: string, isPodcast: boolean }>>}
   */
  async listLibraries() {
    const { data } = await this.http.get('/api/libraries');
    if (!isObject(data) || !Array.isArray(data.libraries)) throw new UnexpectedResponseError('GET /api/libraries');
    return data.libraries.filter((l) => l && l.id).map((l) => ({ id: l.id, name: l.name || '', isPodcast: l.mediaType === 'podcast' }));
  }

  /**
   * One page of library items filtered by track count.
   *
   * Results without an id or title are dropped, so `items` can be shorter
   * than a full page while more pages follow. `hasMore` is therefore decided
   * from the raw result count and ABS's `total`, never from `items.length`.
   * @param {string} libraryId
   * @param {'single' | 'multi'} tracks
   * @param {number} page zero-based
   * @returns {Promise<{ items: Array<{ id: string, title: string, updatedAt: number | null, addedAt: number | null, isFile: boolean, isMissing: boolean, metadataKey: string, tags: string[] }>, hasMore: boolean }>}
   *   `tags` are the book's ABS tags, lower-cased for EXCLUDE_TAG; `addedAt`
   *   is when ABS added the book (ms), for NEW_BOOK_HOLD_MINUTES;
   *   `isMissing`: ABS marks the book missing or invalid (files not reachable)
   */
  async listItems(libraryId, tracks, page) {
    const { data } = await this.http.get(`/api/libraries/${encodeURIComponent(libraryId)}/items`, {
      params: { limit: PAGE_SIZE, page, sort: PAGE_SORT, filter: tracksFilter(tracks) },
    });
    if (!isObject(data) || !Array.isArray(data.results)) throw new UnexpectedResponseError('GET /api/libraries/:id/items');
    const { results } = data;
    const total = typeof data.total === 'number' ? data.total : null;
    const fullPage = results.length >= PAGE_SIZE;
    const hasMore = fullPage && (total == null || (page + 1) * PAGE_SIZE < total);
    const items = results
      .filter((r) => r && r.id && r.media && r.media.metadata && r.media.metadata.title)
      .map((r) => ({
        id: r.id,
        title: String(r.media.metadata.title),
        updatedAt: r.updatedAt || null,
        addedAt: typeof r.addedAt === 'number' && r.addedAt > 0 ? r.addedAt : null,
        isFile: !!r.isFile,
        isMissing: !!r.isMissing || !!r.isInvalid,
        metadataKey: metadataKey(r.media.metadata),
        tags: asArray(r.media.tags).filter((t) => typeof t === 'string').map((t) => t.trim().toLowerCase()),
      }));
    return { items, hasMore };
  }

  /**
   * One page of every item ID in a library, with no track filter and no
   * title requirement: an untitled or odd book still exists, so it must not
   * look deleted. Used to find cache entries for books removed from ABS.
   * @param {string} libraryId
   * @param {number} page zero-based
   * @returns {Promise<{ ids: string[], paths: string[], hasMore: boolean, total: number | null }>}
   *   `paths` are the books' folders, or files for books in the library root;
   *   `total` is ABS's item count at the time of this page, so the caller can
   *   tell when the library changed while it was paging
   */
  async listItemIds(libraryId, page) {
    const { data } = await this.http.get(`/api/libraries/${encodeURIComponent(libraryId)}/items`, {
      params: { limit: PAGE_SIZE, page, sort: PAGE_SORT, minified: 1 },
    });
    if (!isObject(data) || !Array.isArray(data.results)) throw new UnexpectedResponseError('GET /api/libraries/:id/items');
    const { results } = data;
    const total = typeof data.total === 'number' ? data.total : null;
    const hasMore = results.length >= PAGE_SIZE && (total == null || (page + 1) * PAGE_SIZE < total);
    const books = results.filter((r) => r && r.id);
    return { ids: books.map((r) => r.id), paths: books.map((r) => r.path).filter((p) => typeof p === 'string'), hasMore, total };
  }

  /**
   * Whether ABS still has an item, in any library.
   * @param {string} itemId
   * @returns {Promise<boolean>} false only for a 404
   * @throws when ABS gave no usable answer
   */
  async itemExists(itemId) {
    try {
      const { data } = await this.http.get(`/api/items/${encodeURIComponent(itemId)}`);
      if (!isObject(data) || !data.id) throw new UnexpectedResponseError('GET /api/items/:id');
      return true;
    } catch (error) {
      const status = error.response && error.response.status;
      if (status === 404) return false;
      // The item is there, in a library this key may not see
      if (status === 403) return true;
      throw error;
    }
  }

  /**
   * Expanded item with its audio files. Files the user excluded in ABS are
   * left out: its encoder ignores them too, so counting them would make a
   * finished merge look unfinished.
   *
   * `targetPath` is where ABS puts the m4b (`<folder>/<folder name>.m4b`, or
   * the same name for a file in the library root). `overwrites` is that path
   * when the book already has such a file that isn't part of the encode
   * (excluded in ABS, or not usable as audio), else null: ABS backs up only
   * the files it encodes and replaces this one without a trace.
   *
   * `chapterCount` is how many chapters ABS has for the book; that of a file,
   * how many ABS found in it.
   * @param {string} itemId
   */
  async getItemDetails(itemId) {
    const { data } = await this.http.get(`/api/items/${encodeURIComponent(itemId)}`, { params: { expanded: 1 } });
    // A book always has media.audioFiles (possibly empty); anything else is not an item
    if (!isObject(data) || !isObject(data.media) || !Array.isArray(data.media.audioFiles)) {
      throw new UnexpectedResponseError('GET /api/items/:id');
    }
    const targetPath = encodeTarget(data.path, !!data.isFile);
    const included = new Set(data.media.audioFiles.filter((f) => isObject(f) && !f.exclude).map((f) => f.metadata && f.metadata.path));
    const present = [...asArray(data.libraryFiles), ...data.media.audioFiles].some((f) => isObject(f) && f.metadata && f.metadata.path === targetPath);
    return {
      targetPath,
      overwrites: targetPath && present && !included.has(targetPath) ? targetPath : null,
      updatedAt: data.updatedAt || null,
      chapterCount: Array.isArray(data.media.chapters) ? data.media.chapters.length : null,
      metadata: isObject(data.media.metadata) ? data.media.metadata : {},
      files: data.media.audioFiles.filter((f) => isObject(f) && !f.exclude).map((f) => ({
        path: (f.metadata && String(f.metadata.path || f.metadata.filename || '')) || null,
        codec: f.codec || null,
        ...fileBitrateKbps(f),
        sizeBytes: (f.metadata && f.metadata.size > 0) ? f.metadata.size : null,
        durationSec: f.duration > 0 ? f.duration : null,
        channels: f.channels || null,
        chapterCount: Array.isArray(f.chapters) ? f.chapters.length : null,
        metaTags: isObject(f.metaTags) ? f.metaTags : {},
      })),
    };
  }

  /** Ask ABS to rescan an item's files. */
  async scanItem(itemId) {
    await this.http.post(`/api/items/${encodeURIComponent(itemId)}/scan`, null);
  }

  /**
   * Start an m4b encode.
   * @param {string} itemId
   * @param {number} bitrateKbps
   * @param {string | null} codec
   * @param {{ mono?: boolean }} [options] `mono`: one channel instead of ABS's default, two
   */
  async encodeM4b(itemId, bitrateKbps, codec, { mono = false } = {}) {
    const params = { bitrate: `${bitrateKbps}k` };
    if (codec) params.codec = codec;
    if (mono) params.channels = 1;
    await this.http.post(`/api/tools/item/${encodeURIComponent(itemId)}/encode-m4b`, null, { params });
  }

  /** Quick metadata embed (in place, no backup copy). */
  async embedMetadata(itemId) {
    await this.http.post(`/api/tools/item/${encodeURIComponent(itemId)}/embed-metadata`, null, { params: { backup: 0 } });
  }
}

/**
 * Where ABS puts an encoded book (AbMergeManager.startAudiobookMerge).
 * @param {unknown} itemPath the item's folder, or its file in the library root
 * @param {boolean} isFile
 * @returns {string | null}
 */
function encodeTarget(itemPath, isFile) {
  if (typeof itemPath !== 'string' || !itemPath) return null;
  return isFile
    ? posix.join(posix.dirname(itemPath), `${posix.basename(itemPath, posix.extname(itemPath))}.m4b`)
    : posix.join(itemPath, `${posix.basename(itemPath)}.m4b`);
}

/**
 * The axios instance for all requests, with a deadline on each.
 * @param {{ domain: string, token: string, httpTimeoutMs: number }} config
 */
function createHttp({ domain, token, httpTimeoutMs }) {
  const http = axios.create({
    baseURL: domain,
    timeout: httpTimeoutMs,
    maxRedirects: 0,
    headers: { Authorization: `Bearer ${token}` },
  });
  http.interceptors.request.use((request) => Object.assign(request, { signal: AbortSignal.timeout(httpTimeoutMs) }));
  http.interceptors.response.use(undefined, (error) => {
    // Nothing else cancels requests; "canceled" would say nothing in the log
    if (axios.isCancel(error)) Object.assign(error, { code: 'ECONNABORTED', message: `no complete answer within ${httpTimeoutMs} ms` });
    throw error;
  });
  return http;
}

/** @param {unknown} v */
function asArray(v) {
  return Array.isArray(v) ? v : [];
}

module.exports = { AbsClient, UnexpectedResponseError, PAGE_SIZE, metadataKey, tracksFilter, fileBitrateKbps };
