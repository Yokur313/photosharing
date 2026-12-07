import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';

process.env.PROD_S3_BUCKET = 'test-photos';
process.env.PROD_SHARES_S3_BUCKET = 'test-shares';
process.env.PROD_S3_ACCESS_KEY_ID = 'AKIATEST';
process.env.PROD_S3_SECRET_ACCESS_KEY = 'secret';
process.env.SERVER_ZIP_MAX_BYTES = '100';

const { getS3 } = await import('../src/s3.js');
const { createApp } = await import('../src/createApp.js');

const OPEN = '88888888-8888-4888-8888-888888888881';
const LOCKED = '88888888-8888-4888-8888-888888888882';
const SMALL = '88888888-8888-4888-8888-888888888883';
const shares = {
  [OPEN]: { id: OPEN, folderKey: 'album/', passwordHash: null, editable: false },
  [LOCKED]: { id: LOCKED, folderKey: 'locked/', passwordHash: 'x', editable: false },
  [SMALL]: { id: SMALL, folderKey: 'small/', passwordHash: null, editable: false },
};
const noSuchKey = () => Object.assign(new Error('missing'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
const date = new Date('2026-01-02T03:04:05Z');
// Deliberately unsorted; three 60-byte files exceed the 100-byte limit and form 3 parts.
const listing = {
  'album/': [
    { Key: 'album/sub/c.jpg', Size: 60, LastModified: date },
    { Key: 'album/.derived/v.web.mp4', Size: 5, LastModified: date },
    { Key: 'album/b.jpg', Size: 60, LastModified: date },
    { Key: 'album/.thumbnails/t.jpg', Size: 5, LastModified: date },
    { Key: 'album/a.jpg', Size: 60, LastModified: date },
    { Key: 'album/sub/', Size: 0, LastModified: date },
  ],
  'locked/': [{ Key: 'locked/a.jpg', Size: 1, LastModified: date }],
  'small/': [{ Key: 'small/a.jpg', Size: 10, LastModified: date }],
};
const secret = { Key: 'other/x.jpg', Size: 10, LastModified: date };

let server;
let base;
let fetched;

before(() => {
  fetched = [];
  mock.method(console, 'warn', () => {});
  mock.method(getS3(), 'send', async (cmd) => {
    const name = cmd.constructor.name;
    if (name === 'GetObjectCommand') {
      const key = cmd.input.Key;
      const id = key.split('/').pop().replace('.json', '');
      if (key.endsWith('.json') && shares[id]) {
        return { Body: { transformToString: async () => JSON.stringify(shares[id]) } };
      }
      if (key.endsWith('.json')) throw noSuchKey();
      fetched.push(key);
      return { Body: Readable.from([Buffer.from(`data:${key}`)]), LastModified: date };
    }
    if (name === 'ListObjectsV2Command') {
      return { Contents: listing[cmd.input.Prefix] || [] };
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

async function manifest(id) {
  const r = await fetch(`${base}/s/${id}/manifest`);
  return { r, body: await r.json() };
}

test('manifest: shape and totals', async () => {
  const { r, body } = await manifest(OPEN);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /application\/json/);
  assert.equal(body.name, 'album');
  assert.equal(body.count, 3);
  assert.equal(body.totalBytes, 180);
  assert.equal(typeof body.urlExpiresInSeconds, 'number');
  assert.deepEqual(body.serverZip, { maxBytes: 100, parts: 3 });
  const f = body.files[0];
  assert.deepEqual(Object.keys(f).sort(), ['key', 'lastModified', 'path', 'size', 'url']);
  assert.equal(f.lastModified, date.toISOString());
});

test('manifest: excludes managed keys and folder markers', async () => {
  const { body } = await manifest(OPEN);
  for (const f of body.files) {
    assert.ok(!f.key.includes('/.derived/'), f.key);
    assert.ok(!f.key.includes('/.thumbnails/'), f.key);
    assert.ok(!f.key.endsWith('/'), f.key);
  }
});

test('manifest: files sorted by key, sub-folder paths relative to share', async () => {
  const { body } = await manifest(OPEN);
  assert.deepEqual(body.files.map((f) => f.key), ['album/a.jpg', 'album/b.jpg', 'album/sub/c.jpg']);
  assert.deepEqual(body.files.map((f) => f.path), ['a.jpg', 'b.jpg', 'sub/c.jpg']);
});

test('manifest: each file has a presigned URL for its own key', async () => {
  const { body } = await manifest(OPEN);
  for (const f of body.files) {
    const u = new URL(f.url);
    assert.ok(u.pathname.includes(f.key.split('/').map(encodeURIComponent).join('/')), f.url);
    assert.ok(u.searchParams.has('X-Amz-Signature'), f.url);
  }
});

test('manifest: 403 JSON for password share without session', async () => {
  const { r, body } = await manifest(LOCKED);
  assert.equal(r.status, 403);
  assert.ok(body.error);
});

test('manifest: 404 JSON for unknown share', async () => {
  const { r, body } = await manifest('88888888-8888-4888-8888-888888888899');
  assert.equal(r.status, 404);
  assert.ok(body.error);
});

test('download.zip: 413 when over the limit and no part given', async () => {
  const r = await fetch(`${base}/s/${OPEN}/download.zip`);
  assert.equal(r.status, 413);
  await r.text();
});

test('download.zip: invalid part numbers give 400', async () => {
  for (const p of ['0', '4', '-1', 'abc', '']) {
    const r = await fetch(`${base}/s/${OPEN}/download.zip?part=${p}`);
    assert.equal(r.status, 400, `part=${JSON.stringify(p)}`);
    await r.text();
  }
});

test('download.zip: part streams a ZIP with names and a part filename', async () => {
  const r = await fetch(`${base}/s/${OPEN}/download.zip?part=2`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-disposition'), /album \(part 2 of 3\)\.zip/);
  const buf = Buffer.from(await r.arrayBuffer());
  assert.equal(buf.subarray(0, 2).toString(), 'PK');
  assert.ok(buf.includes(Buffer.from('b.jpg')));
  assert.ok(!buf.includes(Buffer.from('a.jpg')));
  assert.ok(buf.includes(Buffer.from([0x50, 0x4b, 0x05, 0x06])), 'end of central directory');
  assert.deepEqual(buf.subarray(buf.length - 22, buf.length - 18), Buffer.from([0x50, 0x4b, 0x05, 0x06]));
});

test('download.zip: last part contains the sub-folder path', async () => {
  const r = await fetch(`${base}/s/${OPEN}/download.zip?part=3`);
  assert.equal(r.status, 200);
  const buf = Buffer.from(await r.arrayBuffer());
  assert.ok(buf.includes(Buffer.from('sub/c.jpg')));
});

test('download.zip: small share needs no part and has a plain filename', async () => {
  const r = await fetch(`${base}/s/${SMALL}/download.zip`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-disposition'), /small\.zip/);
  assert.doesNotMatch(r.headers.get('content-disposition'), /part/);
  const buf = Buffer.from(await r.arrayBuffer());
  assert.ok(buf.includes(Buffer.from('a.jpg')));
  assert.ok(buf.includes(Buffer.from([0x50, 0x4b, 0x05, 0x06])));
});

test('download.zip: selection via keys[] and comma keys', async () => {
  const r1 = await fetch(`${base}/s/${OPEN}/download.zip?${new URLSearchParams([['keys[]', 'a.jpg']])}`);
  assert.equal(r1.status, 200);
  const b1 = Buffer.from(await r1.arrayBuffer());
  assert.ok(b1.includes(Buffer.from('a.jpg')));
  assert.ok(!b1.includes(Buffer.from('b.jpg')));

  const r2 = await fetch(`${base}/s/${OPEN}/download.zip?keys=${encodeURIComponent('album/a.jpg,sub/c.jpg')}`);
  assert.equal(r2.status, 413); // 120 bytes > limit
  await r2.text();
  const r3 = await fetch(`${base}/s/${OPEN}/download.zip?keys=${encodeURIComponent('album/a.jpg,sub/c.jpg')}&part=1`);
  assert.equal(r3.status, 200);
  const b3 = Buffer.from(await r3.arrayBuffer());
  assert.ok(b3.includes(Buffer.from('a.jpg')));
});

test('download.zip: path traversal and foreign keys are ignored', async () => {
  fetched.length = 0;
  listing['album/'].push(secret);
  try {
    const r = await fetch(`${base}/s/${OPEN}/download.zip?keys=${encodeURIComponent('../other/x.jpg')}`);
    assert.equal(r.status, 400);
    await r.text();
    const r2 = await fetch(`${base}/s/${OPEN}/download.zip?keys=${encodeURIComponent('other/x.jpg')}`);
    assert.equal(r2.status, 400);
    await r2.text();
  } finally {
    listing['album/'].pop();
  }
  assert.ok(!fetched.some((k) => k.startsWith('other/')));
});

test('download.zip: traversal mixed with a valid key only zips the valid one', async () => {
  const r = await fetch(`${base}/s/${OPEN}/download.zip?keys=${encodeURIComponent('../other/x.jpg,a.jpg')}`);
  assert.equal(r.status, 200);
  const buf = Buffer.from(await r.arrayBuffer());
  assert.ok(buf.includes(Buffer.from('a.jpg')));
  assert.ok(!buf.includes(Buffer.from('x.jpg')));
});

test('download.zip: hidden managed files cannot be selected', async () => {
  const r = await fetch(`${base}/s/${OPEN}/download.zip?keys=${encodeURIComponent('.derived/v.web.mp4')}`);
  assert.equal(r.status, 400);
  await r.text();
});

test('download.zip: 403 for password share without session', async () => {
  const r = await fetch(`${base}/s/${LOCKED}/download.zip`);
  assert.equal(r.status, 403);
  await r.text();
});

test('vendor route serves client-zip as javascript', async () => {
  const r = await fetch(`${base}/public/vendor/client-zip.js`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /javascript/);
  const text = await r.text();
  assert.ok(text.length > 100);
});
