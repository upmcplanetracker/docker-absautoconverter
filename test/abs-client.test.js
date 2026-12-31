'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const { AbsClient, UnexpectedResponseError, tracksFilter, metadataKey, fileBitrateKbps } = require('../src/abs-client');

/** axios instance whose adapter records requests instead of sending them */
function recordingHttp(responseData = {}) {
  const requests = [];
  const http = axios.create({
    baseURL: 'https://abs.example.com',
    headers: { Authorization: 'Bearer secret-token' },
    adapter: async (config) => {
      requests.push({ url: http.getUri(config), headers: config.headers, method: config.method });
      return { data: responseData, status: 200, statusText: 'OK', headers: {}, config };
    },
  });
  return { http, requests };
}

test('encode uses Bearer auth and never puts the token in the URL', async () => {
  const { http, requests } = recordingHttp();
  const client = new AbsClient({}, http);
  await client.encodeM4b('li_1', 64, 'aac');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'post');
  assert.equal(requests[0].url, 'https://abs.example.com/api/tools/item/li_1/encode-m4b?bitrate=64k&codec=aac');
  assert.doesNotMatch(requests[0].url, /token/);
  assert.equal(requests[0].headers.Authorization, 'Bearer secret-token');
});

test('a mono encode asks for one channel; ABS makes two otherwise', async () => {
  const { http, requests } = recordingHttp();
  await new AbsClient({}, http).encodeM4b('li_1', 64, null, { mono: true });
  assert.equal(requests[0].url, 'https://abs.example.com/api/tools/item/li_1/encode-m4b?bitrate=64k&channels=1');
});

test('listItems maps results and builds the base64 filter', async () => {
  const { http, requests } = recordingHttp({
    results: [
      { id: 'li_1', updatedAt: 5, isFile: true, media: { metadata: { title: 'A' } } },
      { id: 'li_2', media: { metadata: {} } }, // no title → ignored
    ],
  });
  const { items, hasMore } = await new AbsClient({}, http).listItems('lib 1', 'multi', 2);
  assert.equal(items.length, 1);
  assert.equal(hasMore, false);
  assert.deepEqual({ ...items[0], metadataKey: undefined }, { id: 'li_1', title: 'A', updatedAt: 5, isFile: true, isMissing: false, metadataKey: undefined, tags: [], addedAt: null });
  assert.equal(items[0].metadataKey, metadataKey({ title: 'A' }));
  assert.equal(tracksFilter('multi'), 'tracks.bXVsdGk=');
  assert.equal(requests[0].url, 'https://abs.example.com/api/libraries/lib%201/items?limit=100&page=2&sort=addedAt&filter=tracks.bXVsdGk%3D');
});

test('getTasks splits encode and embed work', async () => {
  const { http } = recordingHttp({
    tasks: [
      { action: 'encode-m4b', data: { libraryItemId: 'a' } },
      { action: 'encode-m4b', isFinished: true, data: { libraryItemId: 'b' } },
      { action: 'embed-metadata', data: { libraryItemId: 'c' } },
    ],
    queuedTaskData: { embedMetadata: [{ libraryItemId: 'd' }] },
  });
  const tasks = await new AbsClient({}, http).getTasks();
  assert.equal(tasks.activeCount, 1);
  assert.deepEqual([...tasks.activeItemIds], ['a']);
  assert.deepEqual([...tasks.embedBusyItemIds].sort(), ['c', 'd']);
});

test('fileBitrateKbps corrects a stale Audiobookshelf bitRate from size and duration', () => {
  // Real case: ABS said 126k for a file ffprobe measured at 64.8k (165,681,358 bytes, 19,990.9 s)
  assert.deepEqual(
    fileBitrateKbps({ bitRate: 126000, duration: 19990.918, metadata: { size: 165681358 } }),
    { bitrateKbps: 66, reportedKbps: 126 },
  );
  // Accurate ABS value wins: the size-based average includes cover/container overhead
  assert.deepEqual(
    fileBitrateKbps({ bitRate: 64000, duration: 3600, metadata: { size: 30_000_000 } }),
    { bitrateKbps: 64, reportedKbps: 64 },
  );
  // Either source alone, or neither
  assert.deepEqual(fileBitrateKbps({ bitRate: 128000 }), { bitrateKbps: 128, reportedKbps: 128 });
  assert.deepEqual(fileBitrateKbps({ duration: 100, metadata: { size: 800_000 } }), { bitrateKbps: 64, reportedKbps: null });
  assert.deepEqual(fileBitrateKbps({ duration: 0, metadata: { size: 1 } }), { bitrateKbps: null, reportedKbps: null });
});

test('getItemDetails reports the effective bitrate', async () => {
  const { http } = recordingHttp({
    updatedAt: 7,
    media: {
      metadata: { title: 'A' },
      audioFiles: [{ codec: 'aac', bitRate: 126000, duration: 1000, channels: 2, metadata: { path: '/lib/A/a.m4b', size: 8_250_000 } }],
    },
  });
  const details = await new AbsClient({}, http).getItemDetails('li_1');
  assert.equal(details.files[0].bitrateKbps, 66);
  assert.equal(details.files[0].reportedKbps, 126);
  assert.equal(details.files[0].sizeBytes, 8_250_000);
});

test('listLibraries returns id, name and whether it holds podcasts', async () => {
  const { http, requests } = recordingHttp({ libraries: [{ id: 'l1', name: 'Audiobooks', folders: [], mediaType: 'book' }, { id: 'l2' }, { id: 'l3', name: 'Shows', mediaType: 'podcast' }, null] });
  const client = new AbsClient({}, http);
  assert.deepEqual(await client.listLibraries(), [
    { id: 'l1', name: 'Audiobooks', isPodcast: false },
    { id: 'l2', name: '', isPodcast: false },
    { id: 'l3', name: 'Shows', isPodcast: true },
  ]);
  assert.equal(requests[0].url, 'https://abs.example.com/api/libraries');
});

test('listItems decides hasMore from the raw page and total, not the filtered items', async () => {
  const full = Array.from({ length: 100 }, (_, i) => ({ id: `li_${i}`, media: { metadata: i === 5 ? {} : { title: `T${i}` } } }));
  const run = async (data, page = 0) => new AbsClient({}, recordingHttp(data).http).listItems('lib', 'single', page);

  const withMore = await run({ results: full, total: 250 });
  assert.equal(withMore.items.length, 99); // untitled one dropped...
  assert.equal(withMore.hasMore, true); // ...but the page was full and more remain
  assert.equal((await run({ results: full, total: 300 }, 2)).hasMore, false); // 300 = exactly 3 pages
  assert.equal((await run({ results: full })).hasMore, true); // no total: a full page may have a successor
  assert.equal((await run({ results: full.slice(0, 40), total: 40 })).hasMore, false);
});

test('bodies of the wrong shape are errors, not empty results', async () => {
  const html = '<html>Sign in</html>';
  const client = new AbsClient({}, recordingHttp(html).http);
  for (const call of [() => client.getTasks(), () => client.listItems('l', 'single', 0), () => client.listLibraries(), () => client.getItemDetails('i')]) {
    await assert.rejects(call(), (error) => error instanceof UnexpectedResponseError && error.code === 'EBADRESPONSE');
  }
  const noAudio = new AbsClient({}, recordingHttp({ id: 'i', media: { metadata: {} } }).http);
  await assert.rejects(noAudio.getItemDetails('i'), UnexpectedResponseError);
  const odd = new AbsClient({}, recordingHttp({ tasks: [null, { action: 5 }, { action: 'encode-m4b', data: { libraryItemId: 'x' } }] }).http);
  assert.equal((await odd.getTasks()).activeCount, 1);
});

test('redirects are not followed', () => {
  const client = new AbsClient({ domain: 'http://abs', token: 't', httpTimeoutMs: 1000 });
  assert.equal(client.http.defaults.maxRedirects, 0);
});

test('listItemIds lists every item without a track filter or title requirement', async () => {
  const { http, requests } = recordingHttp({ results: [{ id: 'a', path: '/lib/a' }, { id: 'b', media: {} }, {}], total: 3 });
  const result = await new AbsClient({}, http).listItemIds('lib 1', 0);
  assert.deepEqual(result, { ids: ['a', 'b'], paths: ['/lib/a'], hasMore: false, total: 3 });
  assert.doesNotMatch(requests[0].url, /filter=/);
  assert.match(requests[0].url, /\/api\/libraries\/lib%201\/items\?/);
});

test('listItems returns lower-cased tags; getItemDetails returns each file length', async () => {
  const list = recordingHttp({ results: [{ id: 'a', media: { metadata: { title: 'A' }, tags: ['No-Convert ', 3, 'x'] } }, { id: 'b', media: { metadata: { title: 'B' } } }], total: 2 });
  const { items } = await new AbsClient({}, list.http).listItems('lib', 'single', 0);
  assert.deepEqual(items.map((i) => i.tags), [['no-convert', 'x'], []]);

  const details = recordingHttp({ media: { chapters: [{}, {}], audioFiles: [{ duration: 3600.5, metadata: {}, chapters: [{}] }, { duration: 0, metadata: {} }] } });
  const { files, chapterCount } = await new AbsClient({}, details.http).getItemDetails('a');
  assert.equal(chapterCount, 2);
  assert.deepEqual(files.map((f) => f.chapterCount), [1, null]);
  assert.deepEqual(files.map((f) => f.durationSec), [3600.5, null]);
});

test('listItems returns addedAt only when it is a usable timestamp', async () => {
  const meta = { metadata: { title: 'T' } };
  const { http } = recordingHttp({ results: [{ id: 'a', addedAt: 1765650000000, media: meta }, { id: 'b', addedAt: '2026', media: meta }, { id: 'c', media: meta }], total: 3 });
  const { items } = await new AbsClient({}, http).listItems('lib', 'multi', 0);
  assert.deepEqual(items.map((i) => i.addedAt), [1765650000000, null, null]);
});
