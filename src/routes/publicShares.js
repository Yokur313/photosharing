import express from 'express';
import { pipeline as streamPipeline } from 'node:stream';
import multer from 'multer';
import sharp from 'sharp';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import {
  putObject,
  joinKey,
  listAllRecursive,
  getEnvConfig,
  getS3,
  isNotFoundError,
  isThumbnailCacheKey,
  isManagedKey,
  isImageKey,
  signGetUrl,
} from '../s3.js';
import { getShareByIdAsync, verifySharePassword } from '../shareStore.js';
import { thumbCacheObjectKey } from '../thumbCacheKey.js';
import { buildShareCard } from '../lib/shareCard.js';
import { streamZip } from '../lib/zipStream.js';
import { planParts, serverZipMaxBytes } from '../lib/zipParts.js';

function zipBucket() {
  return getEnvConfig().bucket || process.env.PROD_S3_BUCKET || process.env.S3_BUCKET;
}

const parseNone = multer().none();

const MANIFEST_URL_TTL_S = 12 * 3600;

function folderName(folderKey, fallback) {
  return folderKey.split('/').filter(Boolean).pop() || fallback;
}

/** Downloadable files of a share folder (sub-folders included, app-managed files excluded), sorted by key. */
async function listShareFiles(folderKey) {
  const objects = await listAllRecursive(folderKey);
  return objects
    .filter((o) => o.Key && !isManagedKey(o.Key))
    .map((o) => ({
      key: o.Key,
      size: Number(o.Size) || 0,
      lastModified: o.LastModified instanceof Date ? o.LastModified.toISOString() : o.LastModified || null,
    }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/**
 * Server-built ZIP of the whole share, or of the selected keys. Anything over serverZipMaxBytes() is only
 * served in parts (?part=1..N), so no single request can outlast the platform's request timeout.
 */
async function sendServerZip(req, res, share, selected, suffix) {
  const folderKey = share.folderKey.replace(/\/?$/, '/');
  try {
    let files = await listShareFiles(folderKey);
    if (selected.length > 0) {
      const wanted = new Set(
        selected
          .filter((k) => typeof k === 'string' && k.trim().length > 0)
          .map((k) => (k.startsWith(folderKey) ? k : folderKey + k.replace(/^\/+/, '')))
      );
      files = files.filter((f) => wanted.has(f.key));
      if (files.length === 0) return res.status(400).send('Invalid files');
    }
    const maxBytes = serverZipMaxBytes();
    const parts = planParts(files, maxBytes);
    const name = folderName(folderKey, 'folder') + suffix;
    let chosen = files;
    let filename = `${name}.zip`;
    const partRaw = req.query.part;
    if (partRaw !== undefined) {
      const n = Number.parseInt(String(partRaw), 10);
      if (!(n >= 1 && n <= parts.length)) return res.status(400).send('Invalid part');
      chosen = parts[n - 1];
      filename = parts.length > 1 ? `${name} (part ${n} of ${parts.length}).zip` : `${name}.zip`;
    } else if (parts.length > 1) {
      const gb = (maxBytes / 1024 ** 3).toFixed(1);
      return res
        .status(413)
        .send(
          `This download is too large for a single ZIP (limit ${gb} GB). ` +
            `Use "Download all" on the share page, or download it in ${parts.length} parts with ?part=1 … ?part=${parts.length}.`
        );
    }
    await streamZip({
      res,
      s3: getS3(),
      bucket: zipBucket(),
      entries: chosen.map((f) => ({ key: f.key, name: f.key.slice(folderKey.length) })),
      filename,
    });
  } catch (e) {
    console.error('ZIP error', e);
    if (!res.headersSent) return res.status(500).send('Failed to create zip');
    res.destroy();
  }
}

export async function renderShareGallery(req, res, share) {
  const card = await buildShareCard(req, share);
  if (share.passwordHash && !req.session[`share:${share.id}:ok`]) {
    return res.render('public/enter-password', { id: share.id, error: null, card, title: card.title });
  }
  try {
    res.render('public/gallery', { share, folders: [], items: [], card, title: card.title });
  } catch {
    res.status(500).send('Error loading shared folder');
  }
}

export function createPublicShareRouter(upload) {
  const router = express.Router();

  router.get('/:id/thumb', async (req, res) => {
    const share = await getShareByIdAsync(req.params.id);
    if (!share) return res.status(404).send('Share not found');
    if (share.passwordHash && !req.session[`share:${share.id}:ok`]) {
      return res.status(403).send('Password required');
    }
    const key = (req.query.key || '').toString();
    if (!key || !key.startsWith(share.folderKey.replace(/\/?$/, '/'))) {
      return res.status(400).send('Invalid key');
    }
    if (isThumbnailCacheKey(key)) {
      return res.status(400).send('Invalid key');
    }
    if (!isImageKey(key)) {
      // Reject before touching S3: buffering a whole video/other file just to have sharp
      // reject it wastes memory and has caused container OOM crashes under concurrent viewers.
      return res.status(415).send('Not an image');
    }
    const fitRaw = (req.query.fit || 'cover').toString().toLowerCase();
    const fitMode = fitRaw === 'inside' ? 'inside' : 'cover';
    const width = Math.max(32, Math.min(2048, parseInt(req.query.w, 10) || 256));
    const height = Math.max(32, Math.min(4096, parseInt(req.query.h, 10) || width));
    const maxH = Math.max(64, Math.min(4096, parseInt(req.query.maxh, 10) || 3200));
    const bucketName = getEnvConfig().bucket || process.env.PROD_S3_BUCKET || process.env.S3_BUCKET;
    const cacheDisabled =
      process.env.DISABLE_THUMB_CACHE === '1' || String(process.env.DISABLE_THUMB_CACHE || '').toLowerCase() === 'true';
    const cacheKey = cacheDisabled
      ? null
      : thumbCacheObjectKey(share.folderKey, key, width, maxH, fitMode);

    try {
      const s3Client = getS3();
      if (cacheKey) {
        let cached = null;
        try {
          cached = await s3Client.send(new GetObjectCommand({ Bucket: bucketName, Key: cacheKey }));
        } catch (e) {
          if (!isNotFoundError(e)) console.warn('thumb cache read failed', cacheKey, e && e.message);
        }
        if (cached) {
          res.setHeader('Cache-Control', 'public, max-age=31536000');
          res.setHeader('Content-Type', 'image/jpeg');
          // pipeline (not .pipe) destroys the bucket response if the viewer disconnects mid-image,
          // so an abandoned thumbnail can't keep an S3 socket checked out.
          return streamPipeline(cached.Body, res, () => {});
        }
      }

      const cmd = new GetObjectCommand({
        Bucket: bucketName,
        Key: key,
      });
      const data = await s3Client.send(cmd);
      const input = Buffer.from(await data.Body.transformToByteArray());
      let pipeline = sharp(input).rotate();
      if (fitMode === 'inside') {
        pipeline = pipeline.resize({
          width,
          height: maxH,
          fit: 'inside',
          withoutEnlargement: true,
        });
      } else {
        pipeline = pipeline.resize({ width, height, fit: 'cover' });
      }
      const outBuf = await pipeline.jpeg({ quality: 70, mozjpeg: true }).toBuffer();
      if (cacheKey) {
        try {
          await putObject(cacheKey, outBuf, 'image/jpeg');
        } catch (e) {
          console.warn('thumb cache write failed', cacheKey, e && e.message);
        }
      }
      res.setHeader('Cache-Control', cacheKey ? 'public, max-age=31536000' : 'public, max-age=86400');
      res.setHeader('Content-Type', 'image/jpeg');
      res.send(outBuf);
    } catch {
      return res.status(500).send('Failed to create thumbnail');
    }
  });

  // Everything a browser needs to download the folder itself, straight from the bucket: one presigned
  // URL per file plus sizes (so progress can show the total). The container never touches the bytes.
  router.get('/:id/manifest', async (req, res) => {
    const share = await getShareByIdAsync(req.params.id);
    if (!share) return res.status(404).json({ error: 'not_found' });
    if (share.passwordHash && !req.session[`share:${share.id}:ok`]) {
      return res.status(403).json({ error: 'password_required' });
    }
    const folderKey = share.folderKey.replace(/\/?$/, '/');
    try {
      const files = await listShareFiles(folderKey);
      const maxBytes = serverZipMaxBytes();
      const out = [];
      for (const f of files) {
        out.push({
          key: f.key,
          path: f.key.slice(folderKey.length),
          size: f.size,
          lastModified: f.lastModified,
          url: await signGetUrl(f.key, MANIFEST_URL_TTL_S),
        });
      }
      res.setHeader('Cache-Control', 'no-store');
      return res.json({
        name: folderName(folderKey, 'folder'),
        count: out.length,
        totalBytes: out.reduce((n, f) => n + f.size, 0),
        urlExpiresInSeconds: MANIFEST_URL_TTL_S,
        serverZip: { maxBytes, parts: planParts(files, maxBytes).length },
        files: out,
      });
    } catch (e) {
      console.error('manifest error', e);
      return res.status(500).json({ error: 'manifest_failed' });
    }
  });

  router.get('/:id/download.zip', async (req, res) => {
    const share = await getShareByIdAsync(req.params.id);
    if (!share) return res.status(404).send('Share not found');
    if (share.passwordHash && !req.session[`share:${share.id}:ok`]) {
      return res.status(403).send('Password required');
    }
    const qArrBracket = req.query['keys[]'];
    const qNoBracket = req.query.keys;
    let selected = [];
    if (Array.isArray(qArrBracket) && qArrBracket.length) selected = qArrBracket;
    else if (typeof qArrBracket === 'string' && qArrBracket) selected = [qArrBracket];
    else if (Array.isArray(qNoBracket) && qNoBracket.length) selected = qNoBracket;
    else if (typeof qNoBracket === 'string' && qNoBracket)
      selected = qNoBracket.includes(',') ? qNoBracket.split(',') : [qNoBracket];
    return sendServerZip(req, res, share, selected, '');
  });

  router.post('/:id/download-selected.zip', parseNone, async (req, res) => {
    const share = await getShareByIdAsync(req.params.id);
    if (!share) return res.status(404).send('Share not found');
    if (share.passwordHash && !req.session[`share:${share.id}:ok`]) {
      return res.status(403).send('Password required');
    }
    const rawKeysBody = req.body?.keys;
    const rawKeysArrBody = req.body?.['keys[]'];
    const rawKeysQuery = req.query?.keys;
    const rawKeysArrQuery = req.query?.['keys[]'];
    let keys = [];
    if (Array.isArray(rawKeysArrBody) && rawKeysArrBody.length) keys = rawKeysArrBody;
    else if (typeof rawKeysBody === 'string' && rawKeysBody.length) keys = rawKeysBody.split(',');
    else if (Array.isArray(rawKeysArrQuery) && rawKeysArrQuery.length) keys = rawKeysArrQuery;
    else if (typeof rawKeysQuery === 'string' && rawKeysQuery.length) keys = rawKeysQuery.split(',');
    if (!Array.isArray(keys) || keys.length === 0) return res.status(400).send('No files selected');
    return sendServerZip(req, res, share, keys, '-selected');
  });

  router.get('/:id', async (req, res) => {
    const share = await getShareByIdAsync(req.params.id);
    if (!share) return res.status(404).send('Share not found');
    return renderShareGallery(req, res, share);
  });

  router.post('/:id', async (req, res) => {
    const share = await getShareByIdAsync(req.params.id);
    if (!share) return res.status(404).send('Share not found');
    const { password } = req.body;
    if (verifySharePassword(share, password)) {
      req.session[`share:${share.id}:ok`] = true;
      return res.redirect(`/s/${share.id}`);
    }
    return res.status(401).render('public/enter-password', { id: share.id, error: 'Invalid password' });
  });

  router.post('/:id/upload', upload.array('photos'), async (req, res) => {
    const share = await getShareByIdAsync(req.params.id);
    if (!share) return res.status(404).send('Share not found');
    if (share.passwordHash && !req.session[`share:${share.id}:ok`]) {
      return res.status(403).send('Password required');
    }
    if (!share.editable) return res.status(403).send('Uploads disabled');
    try {
      const prefix = share.folderKey.replace(/\/?$/, '/');
      for (const file of req.files || []) {
        const key = joinKey(prefix, file.originalname);
        await putObject(key, file.buffer, file.mimetype);
      }
      res.redirect(`/s/${share.id}`);
    } catch {
      res.status(500).send('Upload failed');
    }
  });

  return router;
}