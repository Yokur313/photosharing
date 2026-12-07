import {
  S3Client,
  ListObjectsV2Command,
  PutObjectCommand,
  DeleteObjectCommand,
  CopyObjectCommand,
  HeadObjectCommand,
  GetObjectCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createTtlCache } from './lib/ttlCache.js';

function normalizeEndpoint(ep, b) {
  if (!ep || !b) return ep;
  try {
    const u = new URL(ep);
    const host = u.hostname; // e.g. photo-storage-313.s3.fr-par.scw.cloud or s3.fr-par.scw.cloud
    const bucketPrefix = `${b}.`;
    if (host.startsWith(bucketPrefix)) {
      u.hostname = host.slice(bucketPrefix.length);
      return u.toString();
    }
    return ep;
  } catch (_) {
    return ep;
  }
}

export function getEnvConfig() {
  const region = process.env.PROD_S3_REGION || process.env.S3_REGION || 'fr-par';
  const bucket = process.env.PROD_S3_BUCKET || process.env.S3_BUCKET;
  const rawEndpoint = process.env.PROD_S3_ENDPOINT || process.env.S3_ENDPOINT || `https://s3.${region}.scw.cloud`;
  const endpoint = normalizeEndpoint(rawEndpoint, bucket);
  return { region, bucket, endpoint };
}

let s3Client = null;
export function getS3() {
  if (!s3Client) {
    const { region, endpoint } = getEnvConfig();
    s3Client = new S3Client({
      region,
      endpoint,
      forcePathStyle: false,
      // SDK >= 3.729 adds CRC32 checksums by default. In presigned browser uploads that bakes the checksum of
      // an EMPTY body into the URL (x-amz-checksum-crc32=AAAAAA==), so the real upload is rejected; it also
      // makes multipart uploads demand per-part checksums. Only send checksums when an operation requires them.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      // Without limits a stalled bucket call waits forever and holds one of the pool's 50 sockets.
      // connectionTimeout/requestTimeout cover connecting and waiting for response headers; socketTimeout
      // destroys a response body nobody has read for 2 minutes, so a leaked stream frees its socket.
      requestHandler: {
        connectionTimeout: 10_000,
        requestTimeout: 120_000,
        throwOnRequestTimeout: true,
        socketTimeout: 120_000,
      },
      credentials: {
        accessKeyId: process.env.PROD_S3_ACCESS_KEY_ID || process.env.S3_ACCESS_KEY_ID || '',
        secretAccessKey: process.env.PROD_S3_SECRET_ACCESS_KEY || process.env.S3_SECRET_ACCESS_KEY || '',
      },
    });
  }
  return s3Client;
}

export async function listPrefix(prefix = '') {
  const { bucket } = getEnvConfig();
  if (!bucket) throw new Error('S3_BUCKET not set');
  const s3 = getS3();
  const sanitized = prefix === '/' ? '' : prefix.replace(/^\//, '');
  const folders = [];
  const files = [];
  let ContinuationToken = undefined;
  do {
    const cmd = new ListObjectsV2Command({ Bucket: bucket, Prefix: sanitized, Delimiter: '/', ContinuationToken });
    const data = await s3.send(cmd);
    (data.CommonPrefixes || []).forEach(p => folders.push(p.Prefix));
    (data.Contents || [])
      .filter(o => o.Key !== sanitized)
      .forEach(o => files.push({ key: o.Key, size: o.Size, lastModified: o.LastModified }));
    ContinuationToken = data.IsTruncated ? data.NextContinuationToken : undefined;
  } while (ContinuationToken);
  return { folders, files };
}

// Short-lived cache of folder listings for the public gallery (the S3 LIST is the slow part of every page).
// Any write through the helpers below clears it, except server-managed thumbnail cache objects, which never
// appear in a folder's direct listing. Other instances may serve a stale listing for up to LISTING_TTL_MS.
const LISTING_TTL_MS = 30 * 1000;
const listingCache = createTtlCache(LISTING_TTL_MS);

export function listPrefixCached(prefix = '') {
  const cacheKey = prefix === '/' ? '' : prefix.replace(/^\//, '');
  const hit = listingCache.get(cacheKey);
  if (hit) return hit;
  const pending = listPrefix(prefix);
  listingCache.set(cacheKey, pending);
  pending.catch(() => {
    if (listingCache.get(cacheKey) === pending) listingCache.delete(cacheKey);
  });
  return pending;
}

/** Drop every cached folder listing (call after any write that bypasses putObject/deleteObject/copyObject). */
export function invalidateListings() {
  listingCache.clear();
}

export function isNotFoundError(e) {
  return Boolean(e && (e.name === 'NoSuchKey' || e.name === 'NotFound' || (e.$metadata && e.$metadata.httpStatusCode === 404)));
}

export async function putObject(key, body, contentType) {
  const { bucket } = getEnvConfig();
  if (!bucket) throw new Error('S3_BUCKET not set');
  const s3 = getS3();
  const k = key.replace(/^\//, '');
  await s3.send(new PutObjectCommand({ Bucket: bucket, Key: k, Body: body, ContentType: contentType }));
  if (!isThumbnailCacheKey(k)) listingCache.clear();
}

export async function deleteObject(key) {
  const { bucket } = getEnvConfig();
  if (!bucket) throw new Error('S3_BUCKET not set');
  const s3 = getS3();
  const k = key.replace(/^\//, '');
  await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: k }));
  if (!isThumbnailCacheKey(k)) listingCache.clear();
}

export async function copyObject(fromKey, toKey) {
  const { bucket } = getEnvConfig();
  if (!bucket) throw new Error('S3_BUCKET not set');
  const s3 = getS3();
  const srcKey = fromKey.replace(/^\//, '');
  const dstKey = toKey.replace(/^\//, '');
  await s3.send(new CopyObjectCommand({ Bucket: bucket, CopySource: `/${bucket}/${srcKey}` , Key: dstKey }));
  if (!isThumbnailCacheKey(dstKey)) listingCache.clear();
}

export async function objectExists(key) {
  try {
    const { bucket } = getEnvConfig();
    if (!bucket) throw new Error('S3_BUCKET not set');
    const s3 = getS3();
    await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key.replace(/^\//, '') }));
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * Presigned GET. Pass `downloadName` to make the browser save the file (Content-Disposition: attachment)
 * instead of trying to display it.
 */
export async function signGetUrl(key, expiresInSeconds = 3600, downloadName = null) {
  const { bucket } = getEnvConfig();
  if (!bucket) throw new Error('S3_BUCKET not set');
  const s3 = getS3();
  const input = { Bucket: bucket, Key: key.replace(/^\//, '') };
  if (downloadName) {
    const ascii = String(downloadName).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    input.ResponseContentDisposition = `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(downloadName)}`;
  }
  return await getSignedUrl(s3, new GetObjectCommand(input), { expiresIn: expiresInSeconds });
}

// --- Direct browser uploads (presigned PUT / multipart). The browser sends bytes straight to the bucket,
// so the container never buffers large files. Requires bucket CORS (see scripts/setup-bucket.js).

function bucketOrThrow() {
  const { bucket } = getEnvConfig();
  if (!bucket) throw new Error('S3_BUCKET not set');
  return bucket;
}

/** Presigned single PUT. The browser must send exactly this Content-Type header. */
export async function signPutUrl(key, contentType, expiresInSeconds = 3600) {
  const cmd = new PutObjectCommand({ Bucket: bucketOrThrow(), Key: key.replace(/^\//, ''), ContentType: contentType });
  return await getSignedUrl(getS3(), cmd, { expiresIn: expiresInSeconds });
}

export async function createMultipartUpload(key, contentType) {
  const out = await getS3().send(
    new CreateMultipartUploadCommand({ Bucket: bucketOrThrow(), Key: key.replace(/^\//, ''), ContentType: contentType })
  );
  return out.UploadId;
}

export async function signUploadPartUrl(key, uploadId, partNumber, expiresInSeconds = 3600) {
  const cmd = new UploadPartCommand({
    Bucket: bucketOrThrow(),
    Key: key.replace(/^\//, ''),
    UploadId: uploadId,
    PartNumber: partNumber,
  });
  return await getSignedUrl(getS3(), cmd, { expiresIn: expiresInSeconds });
}

/** parts: [{ PartNumber, ETag }] in ascending PartNumber order. */
export async function completeMultipartUpload(key, uploadId, parts) {
  await getS3().send(
    new CompleteMultipartUploadCommand({
      Bucket: bucketOrThrow(),
      Key: key.replace(/^\//, ''),
      UploadId: uploadId,
      MultipartUpload: { Parts: parts },
    })
  );
  invalidateListings();
}

export async function abortMultipartUpload(key, uploadId) {
  await getS3().send(
    new AbortMultipartUploadCommand({ Bucket: bucketOrThrow(), Key: key.replace(/^\//, ''), UploadId: uploadId })
  );
}

/** HEAD an object; returns { size, contentType } or null when it does not exist. */
export async function headObject(key) {
  try {
    const out = await getS3().send(new HeadObjectCommand({ Bucket: bucketOrThrow(), Key: key.replace(/^\//, '') }));
    return { size: out.ContentLength, contentType: out.ContentType };
  } catch (e) {
    if (isNotFoundError(e)) return null;
    throw e;
  }
}

export function joinKey(...parts) {
  const joined = parts.join('/').replace(/\\/g, '/');
  return joined.replace(/^\/+/, '').replace(/\/+/g, '/');
}

/** True if key is under a `.thumbnails` cache directory (server-managed; hide from listings and zips). */
export function isThumbnailCacheKey(key) {
  if (!key || typeof key !== 'string') return false;
  const k = key.replace(/^\//, '');
  return k.includes('/.thumbnails/') || k === '.thumbnails' || k.startsWith('.thumbnails/');
}

/** True if key is under a `.derived` directory (server-managed video web copies + posters). */
export function isDerivedKey(key) {
  if (!key || typeof key !== 'string') return false;
  const k = key.replace(/^\//, '');
  return k.includes('/.derived/') || k === '.derived' || k.startsWith('.derived/') || k.endsWith('/.derived');
}

/** Anything the app manages itself (thumbnail cache, video derivatives): hidden from listings and zips. */
export function isManagedKey(key) {
  return isThumbnailCacheKey(key) || isDerivedKey(key);
}

const VIDEO_EXTENSIONS = new Set(['mov', 'mp4', 'm4v', 'webm', '3gp', 'mkv', 'avi', 'mts', 'm2ts']);

/** True if key's extension is a video container. */
export function isVideoKey(key) {
  if (!key || typeof key !== 'string') return false;
  const match = /\.([a-z0-9]+)$/i.exec(key);
  return !!match && VIDEO_EXTENSIONS.has(match[1].toLowerCase());
}

const IMAGE_EXTENSIONS = new Set([
  'jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'tiff', 'tif', 'bmp', 'heic', 'heif',
]);

/** True if key's extension is a raster format the thumbnailer can decode (excludes video/audio/other files). */
export function isImageKey(key) {
  if (!key || typeof key !== 'string') return false;
  const match = /\.([a-z0-9]+)$/i.exec(key);
  return !!match && IMAGE_EXTENSIONS.has(match[1].toLowerCase());
}

export async function createFolder(prefix) {
  const key = joinKey(prefix).replace(/\/?$/, '/')
  // S3-style folders are zero-byte objects ending with '/'
  await putObject(key, Buffer.alloc(0), 'application/x-directory');
}

export async function deleteFolderRecursive(prefix) {
  const { files, folders } = await listPrefix(prefix);
  for (const f of files) {
    await deleteObject(f.key);
  }
  for (const sub of folders) {
    await deleteFolderRecursive(sub);
  }
  // delete the folder marker if exists
  if (await objectExists(joinKey(prefix).replace(/\/?$/, '/'))) {
    await deleteObject(joinKey(prefix).replace(/\/?$/, '/'));
  }
}

export async function listAllRecursive(prefix = '') {
  const { bucket } = getEnvConfig();
  if (!bucket) throw new Error('S3_BUCKET not set');
  const s3 = getS3();
  const sanitized = prefix === '/' ? '' : prefix.replace(/^\//, '');
  const objects = [];
  let ContinuationToken = undefined;
  do {
    const cmd = new ListObjectsV2Command({ Bucket: bucket, Prefix: sanitized, ContinuationToken });
    const data = await s3.send(cmd);
    (data.Contents || []).forEach(o => { if (o.Key && !o.Key.endsWith('/')) objects.push(o); });
    ContinuationToken = data.IsTruncated ? data.NextContinuationToken : undefined;
  } while (ContinuationToken);
  return objects;
}


