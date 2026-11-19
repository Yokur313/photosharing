/* eslint-disable no-control-regex */
import express from 'express';
import mime from 'mime-types';
import {
  signPutUrl,
  createMultipartUpload,
  signUploadPartUrl,
  completeMultipartUpload,
  abortMultipartUpload,
  headObject,
  invalidateListings,
  isManagedKey,
  isVideoKey,
  isNotFoundError,
} from '../s3.js';
import { webCopyKey, posterKey, parseDerivedName } from '../derived.js';

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const SINGLE_MAX = 32 * MiB;
const MIN_PART = 16 * MiB;
const MAX_PARTS = 1000;
const MAX_WEB_BYTES = 4 * GiB;
const MAX_POSTER_BYTES = 5 * MiB;
const MAX_NAME_LENGTH = 200;

function maxOriginalBytes() {
  const n = Number(process.env.MAX_UPLOAD_BYTES);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 50 * GiB;
}

/** '' (bucket root) or 'a/b/'. Returns null for unusable prefixes. */
export function normalizeFolder(raw) {
  let s = String(raw ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!s) return '';
  if (/[\x00-\x1f\x7f]/.test(s)) return null;
  const parts = s.split('/').filter(Boolean);
  if (parts.some((p) => p === '.' || p === '..')) return null;
  s = `${parts.join('/')}/`;
  if (parts[0] === '__app_metadata__' || isManagedKey(s)) return null;
  return s;
}

/** Strip path parts and control characters; returns null when the name is unusable. */
export function sanitizeFileName(name) {
  if (typeof name !== 'string') return null;
  const base = name.replace(/\\/g, '/').split('/').pop().replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!base || base === '.' || base === '..' || base.startsWith('.')) return null;
  if (base.length > MAX_NAME_LENGTH) return null;
  return base;
}

/** True if `key` may be written through the direct-upload API for this folder. */
export function isUploadableKey(folder, key) {
  if (typeof key !== 'string' || !key.startsWith(folder) || /[\x00-\x1f\x7f]/.test(key)) return false;
  if (key.split('/').some((p) => p === '.' || p === '..')) return false;
  const rest = key.slice(folder.length);
  if (!rest) return false;
  const slash = rest.lastIndexOf('/');
  const fileName = rest.slice(slash + 1);
  const dirPart = slash === -1 ? '' : rest.slice(0, slash + 1);
  if (dirPart) {
    if (key.startsWith('__app_metadata__/')) return false;
    const ownDerived = dirPart === '.derived/';
    const nestedDerived = folder === '' && /^.+\/\.derived\/$/.test(dirPart) && !/(^|\/)\.thumbnails\//.test(dirPart);
    return (ownDerived || nestedDerived) && parseDerivedName(fileName) !== null;
  }
  return sanitizeFileName(fileName) === fileName && !isManagedKey(key) && !key.startsWith('__app_metadata__/');
}

export function planMultipart(size) {
  const perPart = Math.ceil(size / MAX_PARTS);
  const partSize = Math.max(MIN_PART, Math.ceil(perPart / MiB) * MiB);
  return { partSize, partCount: Math.ceil(size / partSize) };
}

function fail(res, status, error, message) {
  return res.status(status).json(message ? { error, message } : { error });
}

function splitExt(name) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
}

async function pickFreeKey(folder, name) {
  const [stem, ext] = splitExt(name);
  for (let i = 0; i <= 50; i++) {
    const candidate = i === 0 ? name : `${stem} (${i})${ext}`;
    const key = `${folder}${candidate}`;
    if (!(await headObject(key))) return key;
  }
  return null;
}

/**
 * resolveFolder(req, res) -> { folder, allowOverwrite } | null (null after it has sent an error response).
 */
export function createUploadRouter({ resolveFolder }) {
  const router = express.Router({ mergeParams: true });
  router.use(express.json({ limit: '1mb' }));

  const handler = (fn) => async (req, res) => {
    try {
      const ctx = await resolveFolder(req, res);
      if (!ctx || res.headersSent) return undefined;
      return await fn(req, res, ctx);
    } catch (e) {
      console.error('upload api error', e && e.message);
      if (!res.headersSent) return fail(res, 500, 'server_error');
      return undefined;
    }
  };

  router.post('/init', handler(async (req, res, { folder, allowOverwrite }) => {
    const body = req.body || {};
    const kind = body.kind;
    const size = Number(body.size);
    if (!Number.isSafeInteger(size) || size <= 0) return fail(res, 400, 'invalid_size');
    let key;
    let contentType;
    let limit;
    if (kind === 'original') {
      const name = sanitizeFileName(body.name);
      if (!name || isManagedKey(`${folder}${name}`)) return fail(res, 400, 'invalid_name');
      contentType = mime.lookup(name) || 'application/octet-stream';
      limit = maxOriginalBytes();
      if (size > limit) return fail(res, 413, 'too_large');
      if (allowOverwrite) key = `${folder}${name}`;
      else {
        key = await pickFreeKey(folder, name);
        if (!key) return fail(res, 409, 'name_conflict');
      }
    } else if (kind === 'web' || kind === 'poster') {
      const sourceKey = body.sourceKey;
      const sourceSize = Number(body.sourceSize);
      if (typeof sourceKey !== 'string' || !sourceKey.startsWith(folder) || isManagedKey(sourceKey)
        || sourceKey.startsWith('__app_metadata__/') || sourceKey.split('/').some((p) => p === '..' || p === '.')
        || !isVideoKey(sourceKey) || !Number.isSafeInteger(sourceSize) || sourceSize <= 0) {
        return fail(res, 400, 'invalid_source');
      }
      limit = kind === 'web' ? MAX_WEB_BYTES : MAX_POSTER_BYTES;
      if (size > limit) return fail(res, 413, 'too_large');
      if (kind === 'poster' && !(Number(body.durationMs) >= 0 && Number.isFinite(Number(body.durationMs)))) {
        return fail(res, 400, 'invalid_duration');
      }
      const head = await headObject(sourceKey);
      if (!head || Number(head.size) !== sourceSize) return fail(res, 409, 'source_mismatch');
      key = kind === 'web' ? webCopyKey(sourceKey, sourceSize) : posterKey(sourceKey, sourceSize, body.durationMs);
      contentType = kind === 'web' ? 'video/mp4' : 'image/jpeg';
      if (!isUploadableKey(folder, key)) return fail(res, 400, 'invalid_source');
    } else {
      return fail(res, 400, 'invalid_kind');
    }

    if (size <= SINGLE_MAX) {
      const url = await signPutUrl(key, contentType);
      return res.json({ key, mode: 'single', url, contentType });
    }
    const { partSize, partCount } = planMultipart(size);
    const uploadId = await createMultipartUpload(key, contentType);
    return res.json({ key, mode: 'multipart', uploadId, partSize, partCount, contentType });
  }));

  router.post('/parts', handler(async (req, res, { folder }) => {
    const { key, uploadId, partNumbers } = req.body || {};
    if (!isUploadableKey(folder, key)) return fail(res, 400, 'invalid_key');
    if (typeof uploadId !== 'string' || !uploadId) return fail(res, 400, 'invalid_upload_id');
    if (!Array.isArray(partNumbers) || partNumbers.length === 0 || partNumbers.length > 100
      || !partNumbers.every((n) => Number.isInteger(n) && n >= 1 && n <= 10000)) {
      return fail(res, 400, 'invalid_parts');
    }
    const urls = {};
    for (const n of new Set(partNumbers)) urls[String(n)] = await signUploadPartUrl(key, uploadId, n);
    return res.json({ urls });
  }));

  router.post('/complete', handler(async (req, res, { folder }) => {
    const { key, uploadId, parts } = req.body || {};
    if (!isUploadableKey(folder, key)) return fail(res, 400, 'invalid_key');
    if (uploadId === undefined || uploadId === null || uploadId === '') {
      invalidateListings();
      return res.json({ ok: true, key });
    }
    if (typeof uploadId !== 'string') return fail(res, 400, 'invalid_upload_id');
    if (!Array.isArray(parts) || parts.length === 0 || parts.length > 10000) return fail(res, 400, 'invalid_parts');
    const clean = [];
    const seen = new Set();
    for (const p of parts) {
      const n = p && p.PartNumber;
      const etag = p && p.ETag;
      if (!Number.isInteger(n) || n < 1 || n > 10000 || seen.has(n) || typeof etag !== 'string' || !etag) {
        return fail(res, 400, 'invalid_parts');
      }
      seen.add(n);
      clean.push({ PartNumber: n, ETag: etag });
    }
    clean.sort((a, b) => a.PartNumber - b.PartNumber);
    await completeMultipartUpload(key, uploadId, clean);
    return res.json({ ok: true, key });
  }));

  router.post('/abort', handler(async (req, res, { folder }) => {
    const { key, uploadId } = req.body || {};
    if (!isUploadableKey(folder, key)) return fail(res, 400, 'invalid_key');
    if (typeof uploadId !== 'string' || !uploadId) return fail(res, 400, 'invalid_upload_id');
    try {
      await abortMultipartUpload(key, uploadId);
    } catch (e) {
      if (!(isNotFoundError(e) || (e && e.name === 'NoSuchUpload'))) throw e;
    }
    return res.json({ ok: true });
  }));

  // eslint-disable-next-line no-unused-vars
  router.use((err, req, res, next) => {
    if (err && err.type === 'entity.too.large') return fail(res, 413, 'too_large');
    return fail(res, 400, 'bad_request');
  });

  return router;
}
