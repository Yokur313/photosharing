// Pure helpers shared by the browser upload code. No DOM or network access here so
// they can be unit-tested from node (see test/upload-core.test.js).

export const MAX_PART_URL_BATCH = 100;
export const PART_CONCURRENCY = 4;
export const PART_MAX_ATTEMPTS = 5;
export const SINGLE_MAX_ATTEMPTS = 4;

const VIDEO_EXTENSIONS = ['mov', 'mp4', 'm4v', 'webm', 'mkv', 'avi', '3gp', 'mts', 'm2ts'];

export function extensionOf(name) {
  const s = String(name || '');
  const i = s.lastIndexOf('.');
  return i < 0 ? '' : s.slice(i + 1).toLowerCase();
}

// True when the file should get a web copy + poster. Looks at the MIME type first, then the extension
// (Windows often reports an empty type for .MOV).
export function isVideoFile(name, type) {
  if (type && /^video\//i.test(type)) return true;
  return VIDEO_EXTENSIONS.indexOf(extensionOf(name)) >= 0;
}

// Byte ranges [start, end) of each 1-based part.
export function partRanges(size, partSize) {
  const out = [];
  if (!(size > 0) || !(partSize > 0)) return out;
  const count = Math.ceil(size / partSize);
  for (let i = 0; i < count; i++) {
    out.push({ partNumber: i + 1, start: i * partSize, end: Math.min(size, (i + 1) * partSize) });
  }
  return out;
}

// Delay before retry number `attempt` (1-based: the delay after the 1st failure is ~1 s): 1, 2, 4, 8 s + jitter.
export function backoffMs(attempt, rand) {
  const r = typeof rand === 'number' ? rand : Math.random();
  const base = 1000 * Math.pow(2, Math.max(0, attempt - 1));
  return Math.round(Math.min(base, 30000) + r * 500);
}

// Bytes confirmed so far plus what in-flight parts have already sent. `inflight` is a plain object or Map of
// partNumber -> bytes sent for that part. Never exceeds `total`.
export function aggregateProgress(confirmed, inflight, total) {
  let sum = confirmed || 0;
  const values = inflight instanceof Map ? Array.from(inflight.values()) : Object.values(inflight || {});
  for (const v of values) sum += v || 0;
  return Math.max(0, Math.min(total, sum));
}

// 9000 -> "0:09", 83000 -> "1:23", 3723000 -> "1:02:03". Empty string for unknown values.
export function formatDuration(ms) {
  if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return '';
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, '0');
  return h > 0 ? h + ':' + String(m).padStart(2, '0') + ':' + ss : m + ':' + ss;
}

export function formatBytes(n) {
  if (!(n >= 0)) return '';
  if (n >= 1073741824) return (n / 1073741824).toFixed(1) + ' GB';
  if (n >= 1048576) return (n / 1048576).toFixed(n >= 104857600 ? 0 : 1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}

export function formatSpeed(bps) {
  if (!(bps > 0)) return '';
  if (bps >= 1048576) return (bps / 1048576).toFixed(1) + ' MB/s';
  if (bps >= 1024) return Math.round(bps / 1024) + ' KB/s';
  return Math.round(bps) + ' B/s';
}

// Whether a failed PUT is worth retrying. status 0 = network error.
export function isRetryableStatus(status) {
  return status === 0 || status === 403 || status === 408 || status === 429 || status >= 500;
}

// Web-copy encoding plan: output size (even numbers, long edge <= maxEdge, never upscaled) and video bitrate.
// Throws an Error with code 'too_long' when even the minimum bitrate would exceed maxBytes.
export function planWebCopy({ width, height, durationSec }, opts) {
  const o = Object.assign({ maxEdge: 1920, maxBytes: 600 * 1000 * 1000, audioBps: 128000, minVideoBps: 1500000, refBps: 5000000 }, opts);
  if (!(width > 0) || !(height > 0)) {
    const e = new Error('Unknown video dimensions');
    e.code = 'unsupported';
    throw e;
  }
  const scale = Math.min(1, o.maxEdge / Math.max(width, height));
  const even = (v) => Math.max(2, Math.round((v * scale) / 2) * 2);
  const outW = even(width);
  const outH = even(height);
  const refPixels = 1920 * 1080;
  let videoBps = Math.round(o.refBps * Math.min(1, (outW * outH) / refPixels));
  videoBps = Math.max(o.minVideoBps, videoBps);
  if (durationSec > 0) {
    const budget = Math.floor((o.maxBytes * 8) / durationSec) - o.audioBps;
    videoBps = Math.min(videoBps, budget);
  }
  if (videoBps < o.minVideoBps) {
    const e = new Error('This video is too long to make a web copy on this device');
    e.code = 'too_long';
    throw e;
  }
  return { width: outW, height: outH, videoBps };
}

// Poster size: long edge <= maxEdge, never upscaled.
export function planPoster({ width, height }, maxEdge) {
  const edge = maxEdge || 1280;
  const scale = Math.min(1, edge / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

// Poster timestamp: min(1 s, duration / 2).
export function posterTime(durationSec) {
  return Math.max(0, Math.min(1, (durationSec || 0) / 2));
}
