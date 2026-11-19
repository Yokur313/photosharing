import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.PROD_S3_BUCKET = 'test-photos';

const { webCopyKey, posterKey, parseDerivedName, derivedId, derivedDir, derivedFor } = await import('../src/derived.js');

test('key naming round-trips through parseDerivedName', () => {
  const web = webCopyKey('trip/clip.MOV', 1234);
  const poster = posterKey('trip/clip.MOV', 1234, 5400.4);
  assert.match(web, /^trip\/\.derived\/[0-9a-f]{24}\.web\.mp4$/);
  assert.match(poster, /^trip\/\.derived\/[0-9a-f]{24}\.poster\.5400\.jpg$/);
  const w = parseDerivedName(web.split('/').pop());
  const p = parseDerivedName(poster.split('/').pop());
  assert.deepEqual(w, { id: derivedId('trip/clip.MOV', 1234), kind: 'web' });
  assert.deepEqual(p, { id: derivedId('trip/clip.MOV', 1234), kind: 'poster', durationMs: 5400 });
});

test('parseDerivedName rejects junk', () => {
  for (const n of ['', 'clip.mp4', 'abc.web.mp4', `${'a'.repeat(24)}.web.mov`, `${'a'.repeat(24)}.poster.jpg`,
    `${'A'.repeat(24)}.web.mp4`, `${'a'.repeat(24)}.poster.x.jpg`, `${'a'.repeat(24)}.web.mp4.bak`]) {
    assert.equal(parseDerivedName(n), null, n);
  }
});

test('id depends on key and size', () => {
  assert.notEqual(derivedId('a/x.mov', 1), derivedId('a/x.mov', 2));
  assert.notEqual(derivedId('a/x.mov', 1), derivedId('a/y.mov', 1));
  assert.equal(derivedId('/a/x.mov', 1), derivedId('a/x.mov', 1));
});

test('root-level keys use a top-level .derived folder', () => {
  assert.equal(derivedDir('clip.mp4'), '.derived/');
  assert.match(webCopyKey('clip.mp4', 5), /^\.derived\/[0-9a-f]{24}\.web\.mp4$/);
});

test('derivedFor looks up by id', () => {
  const index = new Map([[derivedId('a/x.mov', 7), { webKey: 'k' }]]);
  assert.deepEqual(derivedFor(index, 'a/x.mov', 7), { webKey: 'k' });
  assert.equal(derivedFor(index, 'a/x.mov', 8), null);
});
