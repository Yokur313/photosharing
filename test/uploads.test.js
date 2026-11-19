import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import jwt from 'jsonwebtoken';

process.env.PROD_S3_BUCKET = 'test-photos';
process.env.PROD_SHARES_S3_BUCKET = 'test-shares';
process.env.PROD_S3_ACCESS_KEY_ID = 'AKIATEST';
process.env.PROD_S3_SECRET_ACCESS_KEY = 'secret';

const { getS3 } = await import('../src/s3.js');
const { createApp } = await import('../src/createApp.js');
const { webCopyKey, posterKey } = await import('../src/derived.js');

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const OPEN = '66666666-6666-4666-8666-666666666661';
const LOCKED = '66666666-6666-4666-8666-666666666662';
const shares = {
  [OPEN]: { id: OPEN, folderKey: 'album/', passwordHash: null, editable: true },
  [LOCKED]: { id: LOCKED, folderKey: 'album/', passwordHash: null, editable: false },
};
const existing = new Map([
  ['album/clip.mov', 1000],
  ['album/taken.jpg', 10],
  ['outside/clip.mov', 1000],
  ['rootclip.mp4', 2000],
]);
const noSuchKey = () => Object.assign(new Error('missing'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });

let server;
let base;
let sent;
const adminCookie = `admin_jwt=${jwt.sign({ role: 'admin' }, 'dev-secret')}`;

before(() => {
  sent = [];
  mock.method(getS3(), 'send', async (cmd) => {
    const name = cmd.constructor.name;
    const key = cmd.input.Key;
    sent.push({ name, input: cmd.input });
    if (name === 'GetObjectCommand' && key.startsWith('__app_metadata__/shares/')) {
      const id = key.split('/').pop().replace('.json', '');
      if (shares[id]) return { Body: { transformToString: async () => JSON.stringify(shares[id]) } };
      throw noSuchKey();
    }
    if (name === 'HeadObjectCommand') {
      if (!existing.has(key)) throw noSuchKey();
      return { ContentLength: existing.get(key), ContentType: 'x' };
    }
    if (name === 'CreateMultipartUploadCommand') return { UploadId: 'UP1' };
    return {};
  });
  server = createApp().listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  mock.restoreAll();
  server.close();
});

async function post(path, body, { admin = false } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(admin ? { Cookie: adminCookie } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}
const admin = (action, body) => post(`/admin/uploads/${action}`, { prefix: 'album/', ...body }, { admin: true });
const guest = (action, body, id = OPEN) => post(`/s/${id}/uploads/${action}`, body);

test('admin init: small file gets a single presigned PUT', async () => {
  const r = await admin('init', { kind: 'original', name: 'beach.jpg', size: 5 * MiB });
  assert.equal(r.status, 200);
  assert.equal(r.json.mode, 'single');
  assert.equal(r.json.key, 'album/beach.jpg');
  assert.equal(r.json.contentType, 'image/jpeg');
  assert.match(r.json.url, /^https:\/\/.*X-Amz-Signature=/);
});

test('admin init: multipart partSize/partCount math', async () => {
  const a = await admin('init', { kind: 'original', name: 'big.mov', size: 100_000_000 });
  assert.equal(a.json.mode, 'multipart');
  assert.equal(a.json.uploadId, 'UP1');
  assert.equal(a.json.partSize, 16 * MiB);
  assert.equal(a.json.partCount, 6);
  const b = await admin('init', { kind: 'original', name: 'huge.mov', size: 20 * GiB });
  assert.equal(b.json.partSize, 21 * MiB);
  assert.equal(b.json.partCount, 976);
  assert.ok(b.json.partCount <= 1000);
});

test('admin init: validation errors', async () => {
  assert.equal((await admin('init', { kind: 'original', name: 'a.jpg', size: 0 })).json.error, 'invalid_size');
  assert.equal((await admin('init', { kind: 'original', name: 'a.jpg', size: 100 * GiB })).status, 413);
  assert.equal((await admin('init', { kind: 'nope', size: 5 })).json.error, 'invalid_kind');
  const r = await post('/admin/uploads/init', { prefix: '__app_metadata__/x/', kind: 'original', name: 'a.jpg', size: 5 }, { admin: true });
  assert.equal(r.json.error, 'invalid_prefix');
});

test('admin routes need admin auth', async () => {
  const res = await fetch(`${base}/admin/uploads/init`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', redirect: 'manual',
  });
  assert.equal(res.status, 302);
});

test('names: traversal is stripped, hidden and derived names rejected', async () => {
  const t = await admin('init', { kind: 'original', name: '../../etc/passwd.txt', size: 5 });
  assert.equal(t.json.key, 'album/passwd.txt');
  const w = await admin('init', { kind: 'original', name: 'C:\\x\\evil.png', size: 5 });
  assert.equal(w.json.key, 'album/evil.png');
  for (const name of ['.hidden', '..', '.', '', '.derived', 'dir/.derived', '   ']) {
    const r = await admin('init', { kind: 'original', name, size: 5 });
    assert.equal(r.status, 400, `name "${name}"`);
    assert.equal(r.json.error, 'invalid_name');
  }
  const d = await post('/admin/uploads/init', { prefix: 'album/.derived/', kind: 'original', name: 'a.jpg', size: 5 }, { admin: true });
  assert.equal(d.json.error, 'invalid_prefix');
});

test('guest: not editable -> 403 uploads_disabled; unknown share -> 404', async () => {
  const r = await guest('init', { kind: 'original', name: 'a.jpg', size: 5 }, LOCKED);
  assert.equal(r.status, 403);
  assert.equal(r.json.error, 'uploads_disabled');
  const missing = await guest('init', { kind: 'original', name: 'a.jpg', size: 5 }, '66666666-6666-4666-8666-6666666666ff');
  assert.equal(missing.status, 404);
});

test('guest: name collision gets " (1)" and never overwrites; admin overwrites', async () => {
  const g = await guest('init', { kind: 'original', name: 'taken.jpg', size: 5 });
  assert.equal(g.json.key, 'album/taken (1).jpg');
  const a = await admin('init', { kind: 'original', name: 'taken.jpg', size: 5 });
  assert.equal(a.json.key, 'album/taken.jpg');
});

test('derived init: size mismatch and foreign source rejected, valid source gets derived keys', async () => {
  const bad = await admin('init', { kind: 'web', sourceKey: 'album/clip.mov', sourceSize: 999, size: 5 });
  assert.equal(bad.status, 409);
  assert.equal(bad.json.error, 'source_mismatch');
  const outside = await admin('init', { kind: 'web', sourceKey: 'outside/clip.mov', sourceSize: 1000, size: 5 });
  assert.equal(outside.status, 400);
  const guestOutside = await guest('init', { kind: 'poster', sourceKey: 'outside/clip.mov', sourceSize: 1000, size: 5, durationMs: 10 });
  assert.equal(guestOutside.status, 400);
  const notVideo = await admin('init', { kind: 'web', sourceKey: 'album/taken.jpg', sourceSize: 10, size: 5 });
  assert.equal(notVideo.status, 400);
  const web = await admin('init', { kind: 'web', sourceKey: 'album/clip.mov', sourceSize: 1000, size: 5 });
  assert.equal(web.json.key, webCopyKey('album/clip.mov', 1000));
  assert.equal(web.json.contentType, 'video/mp4');
  const poster = await guest('init', { kind: 'poster', sourceKey: 'album/clip.mov', sourceSize: 1000, size: 5, durationMs: 4200 });
  assert.equal(poster.json.key, posterKey('album/clip.mov', 1000, 4200));
  assert.equal(poster.json.contentType, 'image/jpeg');
  assert.equal((await guest('init', { kind: 'poster', sourceKey: 'album/clip.mov', sourceSize: 1000, size: 6 * MiB, durationMs: 1 })).status, 413);
  const root = await post('/admin/uploads/init', { prefix: '', kind: 'web', sourceKey: 'rootclip.mp4', sourceSize: 2000, size: 5 }, { admin: true });
  assert.equal(root.json.key, webCopyKey('rootclip.mp4', 2000));
});

test('parts: foreign keys rejected, own keys signed', async () => {
  for (const key of ['other/a.jpg', 'album/sub/a.jpg', 'album/.hidden', 'album/.thumbnails/x.jpg', 'album/../x.jpg', 'album/.derived/junk.txt']) {
    const r = await admin('parts', { key, uploadId: 'UP1', partNumbers: [1] });
    assert.equal(r.status, 400, key);
  }
  const ok = await admin('parts', { key: 'album/a.mov', uploadId: 'UP1', partNumbers: [1, 2] });
  assert.equal(ok.status, 200);
  assert.deepEqual(Object.keys(ok.json.urls), ['1', '2']);
  assert.match(ok.json.urls['1'], /partNumber=1/);
  const derived = await guest('parts', { key: webCopyKey('album/clip.mov', 1000), uploadId: 'UP1', partNumbers: [3] });
  assert.equal(derived.status, 200);
  assert.equal((await admin('parts', { key: 'album/a.mov', uploadId: 'UP1', partNumbers: [0] })).status, 400);
});

test('complete sorts parts; without uploadId it only succeeds', async () => {
  sent.length = 0;
  const r = await admin('complete', {
    key: 'album/a.mov', uploadId: 'UP1',
    parts: [{ PartNumber: 3, ETag: '"c"' }, { PartNumber: 1, ETag: '"a"' }, { PartNumber: 2, ETag: '"b"' }],
  });
  assert.deepEqual(r.json, { ok: true, key: 'album/a.mov' });
  const call = sent.find((c) => c.name === 'CompleteMultipartUploadCommand');
  assert.deepEqual(call.input.MultipartUpload.Parts.map((p) => p.PartNumber), [1, 2, 3]);
  assert.equal(call.input.UploadId, 'UP1');
  const dup = await admin('complete', { key: 'album/a.mov', uploadId: 'UP1', parts: [{ PartNumber: 1, ETag: 'a' }, { PartNumber: 1, ETag: 'b' }] });
  assert.equal(dup.status, 400);
  sent.length = 0;
  const single = await admin('complete', { key: 'album/a.jpg' });
  assert.equal(single.json.ok, true);
  assert.equal(sent.length, 0);
});

test('abort ignores NoSuchUpload', async () => {
  const r = await admin('abort', { key: 'album/a.mov', uploadId: 'UP1' });
  assert.deepEqual(r.json, { ok: true });
  const cmd = sent.at(-1);
  assert.equal(cmd.name, 'AbortMultipartUploadCommand');
});

test('mediabunny bundle is served', async () => {
  const res = await fetch(`${base}/public/vendor/mediabunny.mjs`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /javascript/);
  assert.equal(res.headers.get('cache-control'), 'public, max-age=604800');
  await res.arrayBuffer();
});
