import test from 'node:test';
import assert from 'node:assert/strict';
import {
  planPhotoBatches, mimeFor, canSaveToPhotos, shareBatch, fetchBatch, createBatchPrefetcher,
} from '../public/save-to-photos.js';

const MB = 1024 * 1024;
const f = (path, size = 1) => ({ key: 'k/' + path, path, size, lastModified: 1700000000000, url: 'https://bucket/' + path });
const names = (batches) => batches.map((b) => b.map((x) => x.path));

test('planPhotoBatches splits by count and keeps order', () => {
  const files = Array.from({ length: 45 }, (_, i) => f('p' + i + '.jpg', MB));
  const b = planPhotoBatches(files);
  assert.deepEqual(b.map((x) => x.length), [20, 20, 5]);
  assert.deepEqual(b.flat().map((x) => x.path), files.map((x) => x.path));
});

test('planPhotoBatches splits by bytes', () => {
  const files = [f('a', 100 * MB), f('b', 40 * MB), f('c', 20 * MB), f('d', 10 * MB)];
  assert.deepEqual(names(planPhotoBatches(files)), [['a', 'b'], ['c', 'd']]);
  assert.deepEqual(names(planPhotoBatches(files, { maxBytes: 50 * MB })), [['a'], ['b'], ['c', 'd']]);
});

test('planPhotoBatches gives an oversized file its own batch', () => {
  const files = [f('a', 1), f('big', 500 * MB), f('b', 1)];
  assert.deepEqual(names(planPhotoBatches(files)), [['a'], ['big'], ['b']]);
  assert.deepEqual(names(planPhotoBatches([f('big', 500 * MB)])), [['big']]);
});

test('planPhotoBatches handles empty input and custom limits', () => {
  assert.deepEqual(planPhotoBatches([]), []);
  assert.deepEqual(planPhotoBatches(undefined), []);
  assert.deepEqual(names(planPhotoBatches([f('a'), f('b'), f('c')], { maxFiles: 2 })), [['a', 'b'], ['c']]);
  assert.deepEqual(names(planPhotoBatches([f('a', 10), f('b', 10)], { maxBytes: 20 })), [['a', 'b']]);
});

test('mimeFor maps extensions case-insensitively', () => {
  assert.equal(mimeFor('a/b/IMG_1.JPG'), 'image/jpeg');
  assert.equal(mimeFor('x.jpeg'), 'image/jpeg');
  assert.equal(mimeFor('x.png'), 'image/png');
  assert.equal(mimeFor('x.HEIC'), 'image/heic');
  assert.equal(mimeFor('x.heif'), 'image/heif');
  assert.equal(mimeFor('x.webp'), 'image/webp');
  assert.equal(mimeFor('x.gif'), 'image/gif');
  assert.equal(mimeFor('x.avif'), 'image/avif');
  assert.equal(mimeFor('x.tif'), 'image/tiff');
  assert.equal(mimeFor('x.tiff'), 'image/tiff');
  assert.equal(mimeFor('clip.MOV'), 'video/quicktime');
  assert.equal(mimeFor('clip.mp4'), 'video/mp4');
  assert.equal(mimeFor('clip.m4v'), 'video/x-m4v');
  assert.equal(mimeFor('clip.webm'), 'video/webm');
  assert.equal(mimeFor('clip.3gp'), 'video/3gpp');
});

test('mimeFor falls back to octet-stream', () => {
  assert.equal(mimeFor('notes.txt'), 'application/octet-stream');
  assert.equal(mimeFor('noext'), 'application/octet-stream');
  assert.equal(mimeFor(''), 'application/octet-stream');
  assert.equal(mimeFor('x.constructor'), 'application/octet-stream');
});

test('canSaveToPhotos needs canShare to accept files', () => {
  assert.equal(canSaveToPhotos({}), false);
  assert.equal(canSaveToPhotos(undefined), false);
  assert.equal(canSaveToPhotos({ canShare: () => false }), false);
  assert.equal(canSaveToPhotos({ canShare: () => { throw new Error('boom'); } }), false);
  let seen;
  const nav = { canShare: (d) => { seen = d; return true; } };
  assert.equal(canSaveToPhotos(nav), true);
  assert.equal(seen.files.length, 1);
  assert.equal(seen.files[0].type, 'image/jpeg');
});

test('canSaveToPhotos is false when File is missing', () => {
  const real = globalThis.File;
  globalThis.File = undefined;
  try {
    assert.equal(canSaveToPhotos({ canShare: () => true }), false);
  } finally {
    globalThis.File = real;
  }
});

test('shareBatch resolves saved / cancelled and rethrows other errors', async () => {
  const files = [new File(['a'], 'a.jpg', { type: 'image/jpeg' })];
  let got;
  assert.equal(await shareBatch(files, { share: async (d) => { got = d; } }), 'saved');
  assert.equal(got.files, files);
  const abort = new DOMException('dismissed', 'AbortError');
  assert.equal(await shareBatch(files, { share: async () => { throw abort; } }), 'cancelled');
  const denied = new DOMException('no gesture', 'NotAllowedError');
  await assert.rejects(shareBatch(files, { share: async () => { throw denied; } }), (e) => e === denied);
  await assert.rejects(shareBatch(files, { share: () => { throw new TypeError('sync'); } }), TypeError);
});

// A fake bucket: path -> bytes. `calls` records every request.
function fakeBucket(contents, { failFirst = [], missing = [] } = {}) {
  const calls = [];
  const failed = new Set();
  const fetchImpl = async (url, init) => {
    const path = url.replace('https://bucket/', '');
    calls.push({ path, headers: init && init.headers });
    if (failFirst.includes(path) && !failed.has(path)) {
      failed.add(path);
      throw new TypeError('network down');
    }
    if (missing.includes(path)) return new Response('gone', { status: 404 });
    return new Response(contents[path]);
  };
  return { fetchImpl, calls };
}

const now = () => Promise.resolve();
const bytesOf = (n, v) => new Uint8Array(n).fill(v);

test('fetchBatch returns Files in batch order with name, type and lastModified', async () => {
  const contents = { 'a/one.jpg': bytesOf(10, 1), 'two.MOV': bytesOf(5, 2), 'three.heic': bytesOf(7, 3) };
  const batch = [f('a/one.jpg', 10), f('two.MOV', 5), f('three.heic', 7)];
  const { fetchImpl } = fakeBucket(contents);
  let total = 0;
  const files = await fetchBatch(batch, { fetchImpl, wait: now, concurrency: 2, onBytes: (n) => { total += n; } });
  assert.deepEqual(files.map((x) => x.name), ['one.jpg', 'two.MOV', 'three.heic']);
  assert.deepEqual(files.map((x) => x.type), ['image/jpeg', 'video/quicktime', 'image/heic']);
  assert.deepEqual(files.map((x) => x.size), [10, 5, 7]);
  assert.equal(files[0].lastModified, 1700000000000);
  assert.deepEqual(new Uint8Array(await files[1].arrayBuffer()), bytesOf(5, 2));
  assert.equal(total, 22);
});

test('fetchBatch retries after a network error', async () => {
  const contents = { 'a.jpg': bytesOf(8, 9) };
  const { fetchImpl, calls } = fakeBucket(contents, { failFirst: ['a.jpg'] });
  const files = await fetchBatch([f('a.jpg', 8)], { fetchImpl, wait: now });
  assert.equal(calls.length, 2);
  assert.equal(files[0].size, 8);
  assert.deepEqual(new Uint8Array(await files[0].arrayBuffer()), bytesOf(8, 9));
});

test('fetchBatch rejects with .failures listing the files that failed', async () => {
  const contents = { 'ok.jpg': bytesOf(4, 1) };
  const { fetchImpl } = fakeBucket(contents, { missing: ['gone.jpg'] });
  await assert.rejects(
    fetchBatch([f('ok.jpg', 4), f('dir/gone.jpg', 4)], { fetchImpl: (u, i) => fetchImpl(u.replace('dir/', ''), i), wait: now }),
    (e) => {
      assert.ok(e instanceof Error);
      assert.equal(e.failures.length, 1);
      assert.equal(e.failures[0].path, 'dir/gone.jpg');
      assert.match(e.failures[0].message, /no longer in the folder/);
      return true;
    }
  );
});

test('fetchBatch rejects with AbortError when the signal is aborted', async () => {
  const ctl = new AbortController();
  ctl.abort();
  const { fetchImpl } = fakeBucket({ 'a.jpg': bytesOf(1, 1) });
  await assert.rejects(fetchBatch([f('a.jpg', 1)], { fetchImpl, wait: now, signal: ctl.signal }), { name: 'AbortError' });
});

test('prefetcher: get(0) fetches batch 1 but not batch 2, and release drops references', async () => {
  const contents = {};
  const batches = [0, 1, 2].map((n) => {
    const p = 'b' + n + '.jpg';
    contents[p] = bytesOf(3, n);
    return [f(p, 3)];
  });
  const { fetchImpl, calls } = fakeBucket(contents);
  const pre = createBatchPrefetcher(batches, { fetchImpl, wait: now });
  const first = await pre.get(0);
  assert.equal(first[0].name, 'b0.jpg');
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls.map((c) => c.path).sort(), ['b0.jpg', 'b1.jpg']);

  const second = await pre.get(1);
  assert.equal(second[0].name, 'b1.jpg');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls.filter((c) => c.path === 'b1.jpg').length, 1, 'batch 1 not fetched twice');
  assert.equal(calls.filter((c) => c.path === 'b2.jpg').length, 1);

  pre.release(0);
  await pre.get(0);
  assert.equal(calls.filter((c) => c.path === 'b0.jpg').length, 2, 'released batch is fetched again');
  await assert.rejects(pre.get(3), RangeError);
});

test('prefetcher: a failed batch is refetched on the next get', async () => {
  const contents = { 'a.jpg': bytesOf(2, 1) };
  let n = 0;
  const fetchImpl = async () => (++n === 1 ? new Response('x', { status: 404 }) : new Response(contents['a.jpg']));
  const pre = createBatchPrefetcher([[f('a.jpg', 2)]], { fetchImpl, wait: now });
  await assert.rejects(pre.get(0), (e) => e.failures.length === 1);
  const files = await pre.get(0);
  assert.equal(files[0].size, 2);
});
