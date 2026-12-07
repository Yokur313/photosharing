// Browser-side building blocks for downloading a shared folder straight from the bucket.
// No DOM access here, so the logic is testable under node --test.
import { backoffMs } from './upload-core.js';

export const FILE_CONCURRENCY = 6;
export const FILE_MAX_ATTEMPTS = 6;

/** Fetch the share's manifest: { name, count, totalBytes, serverZip, files: [{ key, path, size, lastModified, url }] }. */
export async function fetchManifest(shareId, fetchImpl = fetch) {
  const res = await fetchImpl('/s/' + encodeURIComponent(shareId) + '/manifest', {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (res.status === 403) throw Object.assign(new Error('Password required'), { code: 'password_required' });
  if (!res.ok) throw new Error('Could not list the folder (HTTP ' + res.status + ')');
  return res.json();
}

/**
 * Re-fetches the manifest (at most once per `minGapMs`) and returns a fresh presigned URL for `key`.
 * Used when a presigned URL has expired (403) during a long download.
 */
export function urlRefresher(shareId, fetchImpl = fetch, minGapMs = 30000) {
  let last = 0;
  let pending = null;
  let urls = new Map();
  return async function refresh(key) {
    if (!pending && Date.now() - last > minGapMs) {
      last = Date.now();
      pending = fetchManifest(shareId, fetchImpl)
        .then((m) => {
          urls = new Map(m.files.map((f) => [f.key, f.url]));
        })
        .finally(() => {
          pending = null;
        });
    }
    if (pending) await pending;
    return urls.get(key) || null;
  };
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    const t = setTimeout(resolve, ms);
    if (signal) {
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(t);
          reject(abortError());
        },
        { once: true }
      );
    }
  });
}

function abortError() {
  return Object.assign(new Error('Download cancelled'), { name: 'AbortError' });
}

/**
 * A ReadableStream of one file's bytes that survives network hiccups: if the connection drops mid-file it
 * re-requests the rest with a Range header, and if the presigned URL has expired it asks `refreshUrl` for a
 * new one. `onBytes(n)` is called for every chunk delivered downstream (never twice for the same byte).
 *
 * opts: { signal, onBytes, refreshUrl, maxAttempts, fetchImpl, wait }
 */
export function resilientFileStream(file, opts = {}) {
  const {
    signal,
    onBytes = () => {},
    refreshUrl = null,
    maxAttempts = FILE_MAX_ATTEMPTS,
    fetchImpl = (...a) => fetch(...a),
    wait = sleep,
  } = opts;
  let url = file.url;
  let got = 0;
  let reader = null;
  let failures = 0;

  async function open() {
    for (;;) {
      if (signal && signal.aborted) throw abortError();
      let res;
      try {
        const headers = got > 0 ? { Range: 'bytes=' + got + '-' } : {};
        res = await fetchImpl(url, { signal, headers, cache: 'no-store' });
      } catch (e) {
        if (e && e.name === 'AbortError') throw e;
        res = null;
      }
      if (res && (res.status === 200 || res.status === 206)) {
        if (got > 0 && res.status === 200) {
          // Server ignored the Range: skip what was already delivered.
          return skipping(res.body.getReader(), got);
        }
        return res.body.getReader();
      }
      if (res && res.status === 416 && got >= file.size) return null; // nothing left
      failures++;
      if (res && (res.status === 404 || res.status === 410)) {
        throw Object.assign(new Error(file.path + ': no longer in the folder'), { fatal: true });
      }
      if (failures >= maxAttempts) {
        throw new Error(file.path + ': failed after ' + failures + ' attempts' + (res ? ' (HTTP ' + res.status + ')' : ''));
      }
      if (res && (res.status === 403 || res.status === 400) && refreshUrl) {
        const fresh = await refreshUrl(file.key).catch(() => null);
        if (fresh) url = fresh;
      }
      await wait(backoffMs(failures), signal);
    }
  }

  return new ReadableStream({
    async pull(controller) {
      for (;;) {
        if (!reader) {
          reader = await open();
          if (!reader) {
            controller.close();
            return;
          }
        }
        let chunk;
        try {
          chunk = await reader.read();
        } catch {
          if (signal && signal.aborted) throw abortError();
          reader = null;
          failures++;
          if (failures >= maxAttempts) throw new Error(file.path + ': connection kept dropping');
          await wait(backoffMs(failures), signal);
          continue;
        }
        if (chunk.done) {
          if (got < file.size) {
            // Stream ended early without an error: ask for the rest.
            reader = null;
            failures++;
            if (failures >= maxAttempts) throw new Error(file.path + ': download kept ending early');
            await wait(backoffMs(failures), signal);
            continue;
          }
          controller.close();
          return;
        }
        got += chunk.value.byteLength;
        // Attempts count consecutive failures: a long video that reconnects now and then, making progress
        // each time, never runs out of retries.
        failures = 0;
        onBytes(chunk.value.byteLength);
        controller.enqueue(chunk.value);
        return;
      }
    },
    cancel() {
      if (reader) reader.cancel().catch(() => {});
    },
  });
}

function skipping(reader, n) {
  let left = n;
  return {
    async read() {
      for (;;) {
        const r = await reader.read();
        if (r.done || left === 0) return r;
        if (r.value.byteLength <= left) {
          left -= r.value.byteLength;
          continue;
        }
        const v = r.value.subarray(left);
        left = 0;
        return { done: false, value: v };
      }
    },
    cancel: () => reader.cancel(),
  };
}

/** Rolling transfer-rate meter: add(bytes) as data arrives, rate() in bytes/s over the last `windowMs`. */
export function rateMeter(windowMs = 8000, now = () => Date.now()) {
  const samples = [];
  let total = 0;
  return {
    add(n) {
      total += n;
      samples.push([now(), total]);
      const cutoff = now() - windowMs;
      while (samples.length > 2 && samples[0][0] < cutoff) samples.shift();
    },
    rate() {
      if (samples.length < 2) return 0;
      const [t0, b0] = samples[0];
      const [t1, b1] = samples[samples.length - 1];
      return t1 > t0 ? ((b1 - b0) * 1000) / (t1 - t0) : 0;
    },
    get total() {
      return total;
    },
  };
}

/** Seconds left at the current rate, or null when unknown. */
export function etaSeconds(doneBytes, totalBytes, bytesPerSecond) {
  if (!(bytesPerSecond > 0) || !(totalBytes > 0)) return null;
  return Math.max(0, (totalBytes - doneBytes) / bytesPerSecond);
}

/**
 * Run `worker(item, index)` over items with at most `limit` running at once, in order of start.
 * Resolves once every item has settled; failures are collected, not thrown.
 */
export async function runPool(items, limit, worker, signal) {
  const failures = [];
  let next = 0;
  async function lane() {
    while (next < items.length) {
      if (signal && signal.aborted) return;
      const i = next++;
      try {
        await worker(items[i], i);
      } catch (e) {
        if (e && e.name === 'AbortError') return;
        failures.push({ item: items[i], error: e });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return failures;
}

/** Which download method this browser can use for a folder. */
export function pickMethod(env = globalThis) {
  const nav = env.navigator || {};
  const ua = String(nav.userAgent || '');
  const iOS = /iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && (nav.maxTouchPoints || 0) > 1);
  if (iOS) return 'photos';
  if (typeof env.showSaveFilePicker === 'function') return 'save-picker';
  if (nav.serviceWorker && typeof env.ReadableStream === 'function' && env.isSecureContext !== false) return 'service-worker';
  return 'server-parts';
}

/** Turn a share path into a file name that is safe on every OS (keeps sub-folders as "/"). */
export function safeZipPath(p) {
  return String(p)
    .split('/')
    .filter((s) => s && s !== '.' && s !== '..')
    // eslint-disable-next-line no-control-regex
    .map((s) => s.replace(/[<>:"\\|?*\u0000-\u001f]/g, '_'))
    .join('/');
}

/** Same split as the server's planParts (src/lib/zipParts.js), so part links match what the server builds. */
export function planZipParts(files, maxBytes) {
  const parts = [];
  let cur = [];
  let curBytes = 0;
  for (const f of files) {
    const size = Number(f.size) || 0;
    if (cur.length && curBytes + size > maxBytes) {
      parts.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(f);
    curBytes += size;
  }
  if (cur.length) parts.push(cur);
  return parts;
}
