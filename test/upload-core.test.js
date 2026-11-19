import test from 'node:test';
import assert from 'node:assert/strict';
import {
  partRanges, backoffMs, aggregateProgress, formatDuration, isVideoFile, planWebCopy, planPoster, posterTime,
  isRetryableStatus, formatBytes,
} from '../public/upload-core.js';

test('partRanges covers the file exactly', () => {
  const r = partRanges(250, 100);
  assert.deepEqual(r, [
    { partNumber: 1, start: 0, end: 100 },
    { partNumber: 2, start: 100, end: 200 },
    { partNumber: 3, start: 200, end: 250 },
  ]);
  assert.equal(partRanges(200, 100).length, 2);
  assert.deepEqual(partRanges(0, 100), []);
});

test('backoff doubles from 1 s with bounded jitter', () => {
  assert.equal(backoffMs(1, 0), 1000);
  assert.equal(backoffMs(2, 0), 2000);
  assert.equal(backoffMs(3, 0), 4000);
  assert.equal(backoffMs(4, 0), 8000);
  assert.ok(backoffMs(1, 1) <= 1500);
});

test('aggregateProgress adds in-flight bytes and clamps', () => {
  assert.equal(aggregateProgress(100, { 1: 10, 2: 20 }, 1000), 130);
  assert.equal(aggregateProgress(100, new Map([[1, 5]]), 1000), 105);
  assert.equal(aggregateProgress(990, { 1: 50 }, 1000), 1000);
});

test('formatDuration', () => {
  assert.equal(formatDuration(9000), '0:09');
  assert.equal(formatDuration(83000), '1:23');
  assert.equal(formatDuration(3723000), '1:02:03');
  assert.equal(formatDuration(null), '');
  assert.equal(formatDuration(-1), '');
});

test('isVideoFile', () => {
  assert.ok(isVideoFile('DSC_1.MOV', ''));
  assert.ok(isVideoFile('a.bin', 'video/mp4'));
  assert.ok(!isVideoFile('a.jpg', 'image/jpeg'));
  assert.ok(!isVideoFile('noext', ''));
});

test('isRetryableStatus', () => {
  assert.ok(isRetryableStatus(0) && isRetryableStatus(403) && isRetryableStatus(503));
  assert.ok(!isRetryableStatus(400) && !isRetryableStatus(404));
});

test('formatBytes', () => {
  assert.equal(formatBytes(176 * 1048576), '176 MB');
  assert.equal(formatBytes(1536), '2 KB');
});

test('planWebCopy scales 4K down, keeps portrait, never upscales', () => {
  const uhd = planWebCopy({ width: 3840, height: 2160, durationSec: 30 });
  assert.deepEqual([uhd.width, uhd.height], [1920, 1080]);
  assert.equal(uhd.videoBps, 5000000);
  const portrait = planWebCopy({ width: 1080, height: 1920, durationSec: 10 });
  assert.deepEqual([portrait.width, portrait.height], [1080, 1920]);
  const small = planWebCopy({ width: 640, height: 360, durationSec: 10 });
  assert.deepEqual([small.width, small.height], [640, 360]);
  assert.ok(small.videoBps >= 1500000 && small.videoBps < 5000000);
});

test('planWebCopy lowers bitrate for long clips and rejects very long ones', () => {
  const long = planWebCopy({ width: 1920, height: 1080, durationSec: 1800 });
  assert.ok(long.videoBps < 5000000 && long.videoBps >= 1500000);
  assert.ok(((long.videoBps + 128000) * 1800) / 8 <= 600e6 + 1);
  assert.throws(() => planWebCopy({ width: 1920, height: 1080, durationSec: 7200 }), (e) => e.code === 'too_long');
  assert.throws(() => planWebCopy({ width: 0, height: 0, durationSec: 5 }), (e) => e.code === 'unsupported');
});

test('planPoster and posterTime', () => {
  assert.deepEqual(planPoster({ width: 3840, height: 2160 }), { width: 1280, height: 720 });
  assert.deepEqual(planPoster({ width: 640, height: 480 }), { width: 640, height: 480 });
  assert.equal(posterTime(0.6), 0.3);
  assert.equal(posterTime(30), 1);
});
