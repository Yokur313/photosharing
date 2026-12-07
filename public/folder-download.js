// Download a shared folder straight from the bucket, in the browser. Three ways to write it out:
//  - saveZipToHandle: a ZIP written to a file the user picked (File System Access API, desktop Chrome/Edge)
//  - saveZipViaServiceWorker: a ZIP streamed into the browser's download manager (Android Chrome, Firefox, Safari)
//  - saveToFolder: loose files written into a folder the user picked; re-running it skips files already saved
import { downloadZip, makeZip, predictLength } from './vendor/client-zip.js';
import { resilientFileStream, runPool, FILE_CONCURRENCY, safeZipPath } from './download-core.js';

const MiB = 1024 * 1024;
const PREFETCH_BYTES = 96 * MiB; // small files fetched ahead of the ZIP writer, held as Blobs
const STREAM_DIRECTLY = 32 * MiB; // bigger files (videos) are streamed into the ZIP without buffering

function zipMeta(f) {
  return { name: safeZipPath(f.path), size: f.size, lastModified: f.lastModified ? new Date(f.lastModified) : undefined };
}

/** Exact size of the ZIP that zipEntries() will produce for `files`. */
export function zipLength(files) {
  return Number(predictLength(files.map((f) => ({ name: safeZipPath(f.path), size: f.size }))));
}

/**
 * Entries for client-zip, in file order. Up to `concurrency` small files download in parallel ahead of the
 * writer (bounded by PREFETCH_BYTES), so the network stays busy while the ZIP is written sequentially.
 */
async function* zipEntries(files, { signal, onBytes, refreshUrl, onFileDone, concurrency = FILE_CONCURRENCY }) {
  const queue = [];
  let next = 0;
  let buffered = 0;
  const streamOpts = { signal, onBytes, refreshUrl };
  function fill() {
    while (next < files.length && queue.length < concurrency) {
      const f = files[next];
      if (f.size > STREAM_DIRECTLY) {
        if (queue.length === 0) {
          queue.push({ file: f, big: true });
          next++;
        }
        return;
      }
      if (queue.length > 0 && buffered + f.size > PREFETCH_BYTES) return;
      buffered += f.size;
      const blob = new Response(resilientFileStream(f, streamOpts)).blob();
      blob.catch(() => {}); // surfaced when awaited below
      queue.push({ file: f, blob });
      next++;
    }
  }
  for (;;) {
    fill();
    const head = queue.shift();
    if (!head) return;
    const f = head.file;
    if (head.big) {
      yield { ...zipMeta(f), input: resilientFileStream(f, streamOpts) };
    } else {
      let blob;
      try {
        blob = await head.blob;
      } finally {
        buffered -= f.size;
      }
      fill();
      yield { ...zipMeta(f), input: blob };
    }
    if (onFileDone) onFileDone(f);
  }
}

/** ZIP into a file handle from showSaveFilePicker(). Must have been picked during the user's click. */
export async function saveZipToHandle(handle, files, opts) {
  const writable = await handle.createWritable();
  try {
    await makeZip(zipEntries(files, opts)).pipeTo(writable, { signal: opts.signal });
  } catch (e) {
    try {
      await writable.abort();
    } catch {
      /* already closed */
    }
    throw e;
  }
}

async function activeWorker() {
  const reg = await navigator.serviceWorker.register('/public/download-sw.js', { scope: '/public/__download/' });
  const sw = reg.active || reg.waiting || reg.installing;
  if (sw.state === 'activated') return sw;
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('The download helper did not start')), 15000);
    sw.addEventListener('statechange', () => {
      if (sw.state === 'activated') {
        clearTimeout(t);
        resolve();
      }
    });
  });
  return sw;
}

function ownBuffer(u8) {
  return u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength ? u8.buffer : u8.slice().buffer;
}

/** ZIP streamed into the browser's download manager through download-sw.js, with the exact size announced. */
export async function saveZipViaServiceWorker(filename, files, opts) {
  const sw = await activeWorker();
  const size = zipLength(files);
  const id = (crypto.randomUUID && crypto.randomUUID()) || String(Math.random()).slice(2);
  const { port1, port2 } = new MessageChannel();
  const ready = new Promise((resolve) => {
    port1.onmessage = (e) => {
      if (e.data && e.data.type === 'ready') resolve();
    };
  });
  sw.postMessage({ type: 'register', id, filename, size }, [port2]);
  await ready;

  const reader = makeZip(zipEntries(files, opts)).getReader();
  const iframe = document.createElement('iframe');
  iframe.hidden = true;
  const keepAlive = setInterval(() => sw.postMessage({ type: 'ping' }), 10000);
  try {
    await new Promise((resolve, reject) => {
      const onAbort = () => {
        port1.postMessage({ type: 'error', message: 'cancelled' });
        reader.cancel().catch(() => {});
        reject(Object.assign(new Error('Download cancelled'), { name: 'AbortError' }));
      };
      if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true });
      port1.onmessage = async (e) => {
        const msg = e.data || {};
        if (msg.type === 'cancel') {
          reader.cancel().catch(() => {});
          reject(Object.assign(new Error('The download was cancelled in the browser'), { name: 'AbortError' }));
          return;
        }
        if (msg.type !== 'pull') return;
        try {
          const r = await reader.read();
          if (r.done) {
            port1.postMessage({ type: 'done' });
            resolve();
          } else {
            const buf = ownBuffer(r.value);
            port1.postMessage({ type: 'chunk', value: buf }, [buf]);
          }
        } catch (err) {
          port1.postMessage({ type: 'error', message: (err && err.message) || 'Download failed' });
          reject(err);
        }
      };
      iframe.src = '/public/__download/' + encodeURIComponent(id) + '/' + encodeURIComponent(filename);
      document.body.appendChild(iframe);
    });
  } finally {
    clearInterval(keepAlive);
    setTimeout(() => iframe.remove(), 5000);
  }
}

async function dirFor(root, parts) {
  let dir = root;
  for (const p of parts) dir = await dir.getDirectoryHandle(p, { create: true });
  return dir;
}

/**
 * Loose files into a folder from showDirectoryPicker(). Files already there with the right size are skipped,
 * so starting again after an interruption carries on where it stopped.
 * Returns { saved, skipped, failures: [{ item, error }] }.
 */
export async function saveToFolder(root, files, { signal, onBytes, refreshUrl, onFileDone, onSkip }) {
  let saved = 0;
  let skipped = 0;
  const failures = await runPool(
    files,
    FILE_CONCURRENCY,
    async (f) => {
      const parts = safeZipPath(f.path).split('/');
      const name = parts.pop();
      const dir = await dirFor(root, parts);
      try {
        const existing = await (await dir.getFileHandle(name)).getFile();
        if (existing.size === f.size) {
          skipped++;
          if (onSkip) onSkip(f);
          if (onFileDone) onFileDone(f);
          return;
        }
      } catch {
        /* not there yet */
      }
      const handle = await dir.getFileHandle(name, { create: true });
      const writable = await handle.createWritable();
      try {
        await resilientFileStream(f, { signal, onBytes, refreshUrl }).pipeTo(writable, { signal });
      } catch (e) {
        try {
          await writable.abort();
        } catch {
          /* ignore */
        }
        throw e;
      }
      saved++;
      if (onFileDone) onFileDone(f);
    },
    signal
  );
  if (signal && signal.aborted) throw Object.assign(new Error('Download cancelled'), { name: 'AbortError' });
  return { saved, skipped, failures };
}

export { downloadZip };
