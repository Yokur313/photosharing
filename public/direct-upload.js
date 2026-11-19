// Browser -> object storage uploads through presigned URLs issued by the app's upload API.
import {
  MAX_PART_URL_BATCH, PART_CONCURRENCY, PART_MAX_ATTEMPTS, SINGLE_MAX_ATTEMPTS,
  partRanges, backoffMs, aggregateProgress, isRetryableStatus,
} from './upload-core.js';

// Presigned part URLs are valid for 1 h; refresh any we have held for longer than this.
const URL_MAX_AGE_MS = 45 * 60 * 1000;
// Parts to sign per request. Small enough that URLs are used long before they expire on slow links.
const SIGN_BATCH = 20;

function abortError() {
  const e = new Error('Upload cancelled');
  e.name = 'AbortError';
  e.code = 'aborted';
  return e;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    const t = setTimeout(() => { cleanup(); resolve(); }, ms);
    function onAbort() { clearTimeout(t); cleanup(); reject(abortError()); }
    function cleanup() { if (signal) signal.removeEventListener('abort', onAbort); }
    if (signal) signal.addEventListener('abort', onAbort);
  });
}

async function postJson(base, path, body, signal) {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (signal && signal.aborted) throw abortError();
    try {
      const res = await fetch(base + path, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
      let data = null;
      try { data = await res.json(); } catch (_) { data = null; }
      if (res.ok) return data || {};
      const err = new Error((data && (data.message || data.error)) || ('Request failed (' + res.status + ')'));
      err.status = res.status;
      err.code = data && data.error;
      if (res.status < 500) throw err; // client errors will not fix themselves
      lastErr = err;
    } catch (e) {
      if (e && (e.name === 'AbortError' || e.status < 500)) throw e;
      lastErr = e;
    }
    if (attempt < 3) await sleep(backoffMs(attempt), signal);
  }
  throw lastErr;
}

// One XHR PUT. Resolves { status, etag } (status 0 on network error); rejects only on abort.
function putOnce(url, blob, headers, onBytes, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    Object.keys(headers || {}).forEach((k) => xhr.setRequestHeader(k, headers[k]));
    xhr.upload.onprogress = (ev) => { if (ev.lengthComputable) onBytes(ev.loaded); };
    function onAbort() { xhr.abort(); }
    if (signal) signal.addEventListener('abort', onAbort);
    function done(result, aborted) {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (aborted) reject(abortError());
      else resolve(result);
    }
    xhr.onload = () => done({ status: xhr.status, etag: xhr.getResponseHeader('ETag') });
    xhr.onerror = () => done({ status: 0, etag: null });
    xhr.ontimeout = () => done({ status: 0, etag: null });
    xhr.onabort = () => done(null, true);
    xhr.send(blob);
  });
}

async function uploadSingle({ base, init, blob, prefixBody, onBytes, signal }) {
  let lastStatus = 0;
  for (let attempt = 1; attempt <= SINGLE_MAX_ATTEMPTS; attempt++) {
    onBytes(0);
    const r = await putOnce(init.url, blob, { 'Content-Type': init.contentType }, onBytes, signal);
    if (r.status >= 200 && r.status < 300) {
      onBytes(blob.size);
      await postJson(base, '/complete', Object.assign({ key: init.key }, prefixBody), signal);
      return;
    }
    lastStatus = r.status;
    if (!isRetryableStatus(r.status) || attempt === SINGLE_MAX_ATTEMPTS) break;
    await sleep(backoffMs(attempt), signal);
  }
  const e = new Error('Upload to storage failed (' + (lastStatus || 'network error') + ')');
  e.status = lastStatus;
  throw e;
}

async function uploadMultipart({ base, init, blob, prefixBody, onBytes, signal: outerSignal }) {
  // Inner controller: a fatal error in one part cancels the other in-flight parts right away.
  const ctrl = new AbortController();
  if (outerSignal && outerSignal.aborted) ctrl.abort();
  else if (outerSignal) outerSignal.addEventListener('abort', () => ctrl.abort(), { once: true });
  const signal = ctrl.signal;
  const { key, uploadId, partSize } = init;
  const ranges = partRanges(blob.size, partSize);
  const total = blob.size;
  const urls = new Map(); // partNumber -> { url, at }
  const etags = new Map();
  const inflight = new Map();
  let confirmed = 0;
  let nextIndex = 0;
  let fatal = null;
  let signing = null;

  function report() { onBytes(aggregateProgress(confirmed, inflight, total)); }

  async function sign(partNumbers) {
    const res = await postJson(base, '/parts', Object.assign({ key, uploadId, partNumbers }, prefixBody), signal);
    const map = (res && res.urls) || {};
    const now = Date.now();
    partNumbers.forEach((n) => { if (map[n]) urls.set(n, { url: map[n], at: now }); });
  }

  // Sign a batch lazily: the requested part plus the next few that are still to be uploaded.
  async function ensureUrl(n, force) {
    for (;;) {
      const cur = urls.get(n);
      if (!force && cur && Date.now() - cur.at < URL_MAX_AGE_MS) return cur.url;
      if (signing) { await signing; force = false; continue; }
      const want = [n];
      for (let i = n; i < ranges.length && want.length < Math.min(SIGN_BATCH, MAX_PART_URL_BATCH); i++) {
        const num = i + 1;
        if (num !== n && !etags.has(num) && !inflight.has(num) && !urls.has(num)) want.push(num);
      }
      urls.delete(n);
      signing = sign(want).finally(() => { signing = null; });
      await signing;
      force = false;
      if (!urls.has(n)) throw new Error('Server did not return an upload URL for part ' + n);
    }
  }

  async function uploadPart(range) {
    const n = range.partNumber;
    const piece = blob.slice(range.start, range.end);
    let lastStatus = 0;
    let resign = false;
    for (let attempt = 1; attempt <= PART_MAX_ATTEMPTS; attempt++) {
      if (fatal) throw fatal;
      const url = await ensureUrl(n, resign);
      resign = false;
      inflight.set(n, 0);
      report();
      const r = await putOnce(url, piece, null, (loaded) => { inflight.set(n, loaded); report(); }, signal);
      inflight.delete(n);
      if (r.status >= 200 && r.status < 300) {
        if (!r.etag) {
          const e = new Error('Storage did not expose the ETag header (check the bucket CORS settings)');
          e.fatal = true;
          throw e;
        }
        etags.set(n, r.etag);
        confirmed += piece.size;
        report();
        return;
      }
      report();
      lastStatus = r.status;
      if (r.status === 403) resign = true; // expired or invalid signature: fetch a fresh URL
      if (!isRetryableStatus(r.status) || attempt === PART_MAX_ATTEMPTS) break;
      await sleep(backoffMs(attempt), signal);
    }
    const e = new Error('Part ' + n + ' failed (' + (lastStatus || 'network error') + ')');
    e.status = lastStatus;
    throw e;
  }

  async function worker() {
    while (!fatal && nextIndex < ranges.length) {
      const range = ranges[nextIndex++];
      try {
        await uploadPart(range);
      } catch (e) {
        if (!fatal) { fatal = e; ctrl.abort(); }
        throw e;
      }
    }
  }

  try {
    const workers = [];
    for (let i = 0; i < Math.min(PART_CONCURRENCY, ranges.length); i++) workers.push(worker());
    const results = await Promise.allSettled(workers);
    const failed = results.find((r) => r.status === 'rejected');
    if (failed) throw fatal || failed.reason;
    const parts = ranges.map((r) => ({ PartNumber: r.partNumber, ETag: etags.get(r.partNumber) }));
    await postJson(base, '/complete', Object.assign({ key, uploadId, parts }, prefixBody), signal);
  } catch (err) {
    // Fire-and-forget: free the half-uploaded parts on the server side.
    try {
      fetch(base + '/abort', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.assign({ key, uploadId }, prefixBody)),
        keepalive: true,
      }).catch(() => {});
    } catch (_) { /* ignore */ }
    throw err;
  }
}

/**
 * @param {{ base: string, body: object, blob: Blob, onProgress?: (p: {loaded: number, total: number}) => void, signal?: AbortSignal }} opts
 * @returns {Promise<{ key: string }>}
 */
export async function uploadBlob({ base, body, blob, onProgress, signal }) {
  const total = blob.size;
  const onBytes = (loaded) => { if (onProgress) onProgress({ loaded, total }); };
  const prefixBody = body && body.prefix != null ? { prefix: body.prefix } : {};
  const init = await postJson(base, '/init', Object.assign({}, body, { size: total }), signal);
  if (!init || !init.key) throw new Error('Upload could not be started');
  onBytes(0);
  if (init.mode === 'multipart') {
    await uploadMultipart({ base, init, blob, prefixBody, onBytes, signal });
  } else {
    await uploadSingle({ base, init, blob, prefixBody, onBytes, signal });
  }
  onBytes(total);
  return { key: init.key };
}
