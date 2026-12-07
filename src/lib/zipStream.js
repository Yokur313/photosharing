import archiver from 'archiver';
import { GetObjectCommand } from '@aws-sdk/client-s3';

function isMissing(err) {
  const code = err && (err.name || err.Code || err.code);
  return code === 'NoSuchKey' || code === 'NotFound' || (err && err.$metadata && err.$metadata.httpStatusCode === 404);
}

export function attachmentHeader(filename) {
  const ascii = String(filename).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/** Resolves when archiver has written `body` as entry `name`, or as soon as the download is aborted. */
function appendAndWait(archive, body, entry, signal) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      archive.off('entry', onEntry);
      archive.off('error', onError);
      body.off('error', onError);
      signal.removeEventListener('abort', onAbort);
    };
    const onEntry = () => {
      cleanup();
      resolve();
    };
    const onError = (e) => {
      cleanup();
      reject(e);
    };
    const onAbort = () => {
      cleanup();
      resolve();
    };
    archive.on('entry', onEntry);
    archive.on('error', onError);
    body.on('error', onError);
    signal.addEventListener('abort', onAbort, { once: true });
    archive.append(body, entry);
  });
}

/**
 * Stream a ZIP (stored, not compressed) of bucket objects to `res`.
 *
 * Files are fetched one at a time, only when the archive is ready for them, so at most one bucket
 * response is open per download. If the client goes away (or the platform cuts the request), the
 * open response is destroyed and nothing else is fetched: an aborted download used to leave dozens of
 * unread bucket responses holding the S3 client's whole socket pool, which hung every other route.
 *
 * entries: [{ key, name }] where name is the path inside the zip.
 */
export async function streamZip({ res, s3, bucket, entries, filename, log = console }) {
  const archive = archiver('zip', { store: true });
  const controller = new AbortController();
  let current = null;
  let done = false;

  const abort = () => {
    if (done || controller.signal.aborted) return;
    controller.abort();
    if (current) current.destroy();
    current = null;
    archive.abort();
  };
  res.on('close', abort);
  archive.on('warning', (w) => log.warn('zip warning', w && w.message));
  // Always have an 'error' listener: an unhandled one would crash the process for every visitor.
  archive.on('error', () => {});

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', attachmentHeader(filename));
  res.setHeader('Cache-Control', 'no-store');
  if (typeof res.setTimeout === 'function') res.setTimeout(0);
  archive.pipe(res);
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  let skipped = 0;
  try {
    for (const entry of entries) {
      if (controller.signal.aborted) break;
      let data;
      try {
        data = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: entry.key }), {
          abortSignal: controller.signal,
        });
      } catch (err) {
        if (controller.signal.aborted) break;
        if (isMissing(err)) {
          skipped++;
          log.warn('zip: skipping missing object', entry.key);
          continue;
        }
        throw err;
      }
      current = data.Body;
      if (controller.signal.aborted) {
        current.destroy();
        break;
      }
      const date = data.LastModified instanceof Date ? data.LastModified : undefined;
      await appendAndWait(archive, current, { name: entry.name, date }, controller.signal);
      current = null;
    }
    if (!controller.signal.aborted) {
      await archive.finalize();
      done = true;
    }
  } catch (err) {
    log.error('zip failed', err && (err.message || err));
    if (current) current.destroy();
    current = null;
    controller.abort();
    archive.abort();
    // Headers are already sent: cutting the connection makes the browser report a failed download
    // instead of saving a truncated archive as if it were complete.
    res.destroy(err);
  } finally {
    res.off('close', abort);
  }
  return { aborted: controller.signal.aborted && !done, skipped };
}
