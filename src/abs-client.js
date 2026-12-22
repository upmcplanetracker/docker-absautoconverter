'use strict';

const crypto = require('crypto');
const axios = require('axios');

const PAGE_SIZE = 100;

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
 * appears in a URL. Redirects are not followed: on a 301/302 the HTTP stack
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
    this.http = http || axios.create({
      baseURL: config.domain,
      timeout: config.httpTimeoutMs,
      maxRedirects: 0,
      headers: { Authorization: `Bearer ${config.token}` },
    });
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
   * @returns {Promise<Array<{ id: string, name: string }>>}
   */
  async listLibraries() {
    const { data } = await this.http.get('/api/libraries');
    if (!isObject(data) || !Array.isArray(data.libraries)) throw new UnexpectedResponseError('GET /api/libraries');
    return data.libraries.filter((l) => l && l.id).map((l) => ({ id: l.id, name: l.name || '' }));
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
      params: { limit: PAGE_SIZE, page, filter: tracksFilter(tracks) },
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
   * @returns {Promise<{ ids: string[], hasMore: boolean, total: number | null }>}
   *   `total` is ABS's item count at the time of this page, so the caller can
   *   tell when the library changed while it was paging
   */
  async listItemIds(libraryId, page) {
    const { data } = await this.http.get(`/api/libraries/${encodeURIComponent(libraryId)}/items`, {
      params: { limit: PAGE_SIZE, page, minified: 1 },
    });
    if (!isObject(data) || !Array.isArray(data.results)) throw new UnexpectedResponseError('GET /api/libraries/:id/items');
    const { results } = data;
    const total = typeof data.total === 'number' ? data.total : null;
    const hasMore = results.length >= PAGE_SIZE && (total == null || (page + 1) * PAGE_SIZE < total);
    return { ids: results.filter((r) => r && r.id).map((r) => r.id), hasMore, total };
  }

  /**
   * Expanded item with its audio files. Files the user excluded in ABS are
   * left out: its encoder ignores them too, so counting them would make a
   * finished merge look unfinished.
   * @param {string} itemId
   */
  async getItemDetails(itemId) {
    const { data } = await this.http.get(`/api/items/${encodeURIComponent(itemId)}`, { params: { expanded: 1 } });
    // A book always has media.audioFiles (possibly empty); anything else is not an item
    if (!isObject(data) || !isObject(data.media) || !Array.isArray(data.media.audioFiles)) {
      throw new UnexpectedResponseError('GET /api/items/:id');
    }
    return {
      updatedAt: data.updatedAt || null,
      metadata: isObject(data.media.metadata) ? data.media.metadata : {},
      files: data.media.audioFiles.filter((f) => isObject(f) && !f.exclude).map((f) => ({
        path: (f.metadata && String(f.metadata.path || f.metadata.filename || '')) || null,
        codec: f.codec || null,
        ...fileBitrateKbps(f),
        sizeBytes: (f.metadata && f.metadata.size > 0) ? f.metadata.size : null,
        durationSec: f.duration > 0 ? f.duration : null,
        channels: f.channels || null,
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
   */
  async encodeM4b(itemId, bitrateKbps, codec) {
    const params = { bitrate: `${bitrateKbps}k` };
    if (codec) params.codec = codec;
    await this.http.post(`/api/tools/item/${encodeURIComponent(itemId)}/encode-m4b`, null, { params });
  }

  /** Quick metadata embed (in place, no backup copy). */
  async embedMetadata(itemId) {
    await this.http.post(`/api/tools/item/${encodeURIComponent(itemId)}/embed-metadata`, null, { params: { backup: 0 } });
  }
}

/** @param {unknown} v */
function asArray(v) {
  return Array.isArray(v) ? v : [];
}

module.exports = { AbsClient, UnexpectedResponseError, PAGE_SIZE, metadataKey, tracksFilter, fileBitrateKbps };
