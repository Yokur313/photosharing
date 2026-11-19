import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mock } from 'node:test';

process.env.PROD_S3_BUCKET = 'test-photos';
process.env.PROD_SHARES_S3_BUCKET = 'test-shares';
process.env.PROD_S3_ACCESS_KEY_ID = 'AKIATEST';
process.env.PROD_S3_SECRET_ACCESS_KEY = 'secret';

const { getS3 } = await import('../src/s3.js');
const { createApp } = await import('../src/createApp.js');
const { webCopyKey, posterKey } = await import('../src/derived.js');

const GOOD = '77777777-7777-4777-8777-777777777771';
const BROKEN = '77777777-7777-4777-8777-777777777772';
const shares = {
  [GOOD]: { id: GOOD, folderKey: 'album/', passwordHash: null, editable: false },
  [BROKEN]: { id: BROKEN, folderKey: 'broken/', passwordHash: null, editable: false },
};
const noSuchKey = () => Object.assign(new Error('missing'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
const VIDEO = { key: 'album/clip.mov', size: 5000 };
const PHOTO = { key: 'album/a.jpg', size: 10 };

let server;
let base;
let listCalls;

before(() => {
  listCalls = [];
  mock.method(console, 'warn', () => {});
  mock.method(getS3(), 'send', async (cmd) => {
    const name = cmd.constructor.name;
    if (name === 'GetObjectCommand') {
      const id = cmd.input.Key.split('/').pop().replace('.json', '');
      if (shares[id]) return { Body: { transformToString: async () => JSON.stringify(shares[id]) } };
      throw noSuchKey();
    }
    if (name === 'ListObjectsV2Command') {
      const prefix = cmd.input.Prefix;
      listCalls.push(prefix);
      if (prefix === 'album/') {
        return { Contents: [PHOTO, VIDEO, { key: 'x' }].filter((o) => o.key !== 'x').map((o) => ({ Key: o.key, Size: o.size })) };
      }
      if (prefix === 'album/.derived/') {
        return {
          Contents: [
            { Key: webCopyKey(VIDEO.key, VIDEO.size), Size: 100 },
            { Key: posterKey(VIDEO.key, VIDEO.size, 8300), Size: 10 },
            { Key: 'album/.derived/junk.txt', Size: 1 },
          ],
        };
      }
      if (prefix === 'broken/') return { Contents: [{ Key: 'broken/v.mp4', Size: 1 }, { Key: 'broken/.derived/x', Size: 1 }] };
      if (prefix === 'broken/.derived/') throw new Error('boom');
    }
    return {};
  });
  server = createApp().listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  mock.restoreAll();
  server.close();
});

test('video item gets web copy, poster and duration from the .derived listing', async () => {
  const res = await fetch(`${base}/api/share/${GOOD}/items`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.items.length, 2);
  const photo = body.items.find((i) => i.name === 'a.jpg');
  const video = body.items.find((i) => i.name === 'clip.mov');
  assert.equal(photo.isVideo, false);
  assert.equal(photo.webUrl, undefined);
  assert.match(photo.downloadUrl, /response-content-disposition=attachment/);
  assert.equal(video.isVideo, true);
  assert.equal(video.durationMs, 8300);
  assert.match(video.webUrl, /\.web\.mp4\?/);
  assert.match(video.posterUrl, /\.poster\.8300\.jpg\?/);
  assert.equal(listCalls.filter((p) => p === 'album/.derived/').length, 1);
});

test('.derived never appears as an item', async () => {
  const body = await (await fetch(`${base}/api/share/${BROKEN}`)).json();
  assert.ok(body.items.every((i) => !i.key.includes('.derived')));
});

test('a failing derived listing still returns 200 with nulls', async () => {
  const res = await fetch(`${base}/api/share/${BROKEN}/items`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.items.length, 1);
  assert.equal(body.items[0].isVideo, true);
  assert.equal(body.items[0].webUrl, null);
  assert.equal(body.items[0].posterUrl, null);
  assert.equal(body.items[0].durationMs, null);
});
