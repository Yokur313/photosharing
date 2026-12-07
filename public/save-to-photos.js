/* global navigator, File, Response */
// Save a shared folder to the iOS Photos app through the system share sheet (Web Share API Level 2 with files).
// No DOM access here, so the logic is testable under node --test. The UI calls these helpers.
import { FILE_CONCURRENCY, resilientFileStream, runPool } from './download-core.js';

export const PHOTO_BATCH_MAX_FILES = 20;
export const PHOTO_BATCH_MAX_BYTES = 150 * 1024 * 1024;

const MIME_BY_EXTENSION = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  heic: 'image/heic',
  heif: 'image/heif',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  mov: 'video/quicktime',
  mp4: 'video/mp4',
  m4v: 'video/x-m4v',
  webm: 'video/webm',
  '3gp': 'video/3gpp',
};

/** Split files into consecutive batches of at most `maxFiles` files and `maxBytes` bytes (order preserved). */
export function planPhotoBatches(files, { maxFiles = PHOTO_BATCH_MAX_FILES, maxBytes = PHOTO_BATCH_MAX_BYTES } = {}) {
  const batches = [];
  let current = [];
  let bytes = 0;
  for (const f of files || []) {
    const size = Number(f && f.size) || 0;
    if (current.length > 0 && (current.length >= maxFiles || bytes + size > maxBytes)) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(f);
    bytes += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** MIME type from the file extension. The share sheet only offers "Save Image/Video" for image/* and video/*. */
export function mimeFor(path) {
  const s = String(path || '');
  const i = s.lastIndexOf('.');
  const ext = i < 0 ? '' : s.slice(i + 1).toLowerCase();
  return Object.prototype.hasOwnProperty.call(MIME_BY_EXTENSION, ext) ? MIME_BY_EXTENSION[ext] : 'application/octet-stream';
}

/** True when this browser can share image files through the share sheet. */
export function canSaveToPhotos(nav = typeof navigator === 'undefined' ? undefined : navigator) {
  if (!nav || typeof nav.canShare !== 'function' || typeof File === 'undefined') return false;
  try {
    return nav.canShare({ files: [new File([new Uint8Array(1)], 'x.jpg', { type: 'image/jpeg' })] }) === true;
  } catch {
    return false;
  }
}

function abortError() {
  return Object.assign(new Error('Download cancelled'), { name: 'AbortError' });
}

function baseName(path) {
  const parts = String(path).split('/').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : String(path);
}

/**
 * Download every file of a batch into memory as File objects, in batch order.
 * opts: { signal, onBytes, refreshUrl, concurrency, fetchImpl, wait, maxAttempts }
 * Rejects with an Error whose `.failures` is [{ path, message }] if any file could not be fetched.
 */
export async function fetchBatch(batch, opts = {}) {
  const { signal, onBytes, refreshUrl, concurrency = FILE_CONCURRENCY, fetchImpl, wait, maxAttempts } = opts;
  const streamOpts = { signal, onBytes, refreshUrl };
  if (fetchImpl) streamOpts.fetchImpl = fetchImpl;
  if (wait) streamOpts.wait = wait;
  if (maxAttempts) streamOpts.maxAttempts = maxAttempts;
  const out = new Array(batch.length);
  const failed = await runPool(
    batch,
    concurrency,
    async (f, i) => {
      const blob = await new Response(resilientFileStream(f, streamOpts)).blob();
      // The manifest gives an ISO date string; File wants milliseconds.
      const ms = typeof f.lastModified === 'number' ? f.lastModified : Date.parse(f.lastModified);
      const fileOpts = { type: mimeFor(f.path) };
      if (Number.isFinite(ms)) fileOpts.lastModified = ms;
      out[i] = new File([blob], baseName(f.path), fileOpts);
    },
    signal
  );
  if (signal && signal.aborted) throw abortError();
  if (failed.length > 0) {
    const failures = failed.map(({ item, error }) => ({
      path: item.path,
      message: (error && error.message) || String(error),
    }));
    throw Object.assign(new Error(failures.length + ' file(s) could not be downloaded'), { failures });
  }
  return out;
}

/**
 * Open the share sheet for `files`. Resolves 'saved' or 'cancelled' (user dismissed); rethrows anything else.
 *
 * IMPORTANT: navigator.share() needs transient user activation, so this must be called synchronously from a tap
 * handler (no await before it). Browsers reject it with NotAllowedError after a slow download. That is why the UI
 * prefetches the whole batch first and then shows a "Save batch N" button whose handler calls this.
 */
export function shareBatch(files, nav = navigator) {
  let p;
  try {
    p = Promise.resolve(nav.share({ files }));
  } catch (e) {
    p = Promise.reject(e);
  }
  return p.then(
    () => 'saved',
    (e) => {
      if (e && e.name === 'AbortError') return 'cancelled';
      throw e;
    }
  );
}

/**
 * Prefetches batches one ahead of the one being saved (never more, to keep iOS memory low).
 * get(i) -> Promise<File[]> and starts batch i+1; release(i) drops the references to batch i.
 * opts: same as fetchBatch.
 */
export function createBatchPrefetcher(batches, opts = {}) {
  const cache = new Map();
  function start(i) {
    if (i < 0 || i >= batches.length) return null;
    if (!cache.has(i)) {
      const p = fetchBatch(batches[i], opts);
      // A failed fetch must not stay cached (so a retry refetches), nor raise an unhandled rejection
      // when it was only prefetched and nobody has asked for it yet.
      p.catch(() => {
        if (cache.get(i) === p) cache.delete(i);
      });
      cache.set(i, p);
    }
    return cache.get(i);
  }
  return {
    get(i) {
      const p = start(i);
      if (!p) return Promise.reject(new RangeError('No batch ' + i));
      start(i + 1);
      return p;
    },
    release(i) {
      cache.delete(i);
    },
  };
}
