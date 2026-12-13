'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createNotifier } = require('../src/notify');

const base = { appriseUrl: 'http://apprise:8000/notify', appriseUrls: null, httpTimeoutMs: 1000 };
const recorder = () => {
  const posts = [];
  return { posts, post: async (url, data) => { posts.push({ url, data }); } };
};

test('posts to Apprise, adding urls only when set', async () => {
  const http = recorder();
  await createNotifier(base, () => {}, http)('done');
  await createNotifier({ ...base, appriseUrls: 'ntfy://x' }, () => {}, http)('bad', 'warning');
  assert.deepEqual(http.posts[0], { url: base.appriseUrl, data: { title: 'abs-autoconverter', body: 'done', type: 'success' } });
  assert.equal(http.posts[1].data.urls, 'ntfy://x');
});

test('does nothing when unset or in a dry run', async () => {
  const http = recorder();
  await createNotifier({ ...base, appriseUrl: null }, () => {}, http)('x');
  await createNotifier({ ...base, dryRun: true }, () => {}, http)('x');
  assert.equal(http.posts.length, 0);
});

test('a failed send only logs a warning, without the URL', async () => {
  const logs = [];
  const http = { post: async () => { throw new Error('boom'); } };
  await createNotifier({ ...base, appriseUrl: 'http://a/notify/secret' }, (m) => logs.push(m), http)('x');
  assert.equal(logs.length, 1);
  assert.ok(!logs[0].includes('secret'));
});
