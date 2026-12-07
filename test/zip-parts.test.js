import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { planParts, serverZipMaxBytes } from '../src/lib/zipParts.js';

const f = (key, size) => ({ key, size });
const keys = (parts) => parts.map((p) => p.map((x) => x.key));

afterEach(() => {
  delete process.env.SERVER_ZIP_MAX_BYTES;
});

test('planParts: empty input gives no parts', () => {
  assert.deepEqual(planParts([], 100), []);
});

test('planParts: everything fits in one part', () => {
  assert.deepEqual(keys(planParts([f('a', 40), f('b', 60)], 100)), [['a', 'b']]);
});

test('planParts: splits greedily and keeps order', () => {
  const parts = planParts([f('a', 60), f('b', 60), f('c', 30), f('d', 30), f('e', 50)], 100);
  assert.deepEqual(keys(parts), [['a'], ['b', 'c'], ['d', 'e']]);
});

test('planParts: oversize file gets its own part', () => {
  const parts = planParts([f('a', 10), f('big', 500), f('b', 10)], 100);
  assert.deepEqual(keys(parts), [['a'], ['big'], ['b']]);
});

test('planParts: leading oversize file does not create an empty part', () => {
  assert.deepEqual(keys(planParts([f('big', 500), f('a', 1)], 100)), [['big'], ['a']]);
});

test('planParts: exact fit stays in the same part', () => {
  assert.deepEqual(keys(planParts([f('a', 50), f('b', 50), f('c', 1)], 100)), [['a', 'b'], ['c']]);
});

test('planParts: missing or invalid sizes count as zero', () => {
  const parts = planParts([{ key: 'a' }, f('b', 'x'), f('c', 100)], 100);
  assert.deepEqual(keys(parts), [['a', 'b', 'c']]);
});

test('planParts: is deterministic', () => {
  const files = [f('a', 70), f('b', 70), f('c', 70)];
  assert.deepEqual(planParts(files, 100), planParts(files, 100));
});

test('serverZipMaxBytes: defaults to 1 GiB', () => {
  assert.equal(serverZipMaxBytes(), 1024 * 1024 * 1024);
});

test('serverZipMaxBytes: honours the env var', () => {
  process.env.SERVER_ZIP_MAX_BYTES = '12345';
  assert.equal(serverZipMaxBytes(), 12345);
});

test('serverZipMaxBytes: ignores invalid, zero and negative values', () => {
  for (const v of ['abc', '0', '-5', '']) {
    process.env.SERVER_ZIP_MAX_BYTES = v;
    assert.equal(serverZipMaxBytes(), 1024 * 1024 * 1024, `value ${JSON.stringify(v)}`);
  }
});
