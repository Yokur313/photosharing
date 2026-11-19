import express from 'express';
import {
  listPrefix,
  putObject,
  deleteObject,
  copyObject,
  joinKey,
  signGetUrl,
  createFolder,
  deleteFolderRecursive,
  isManagedKey,
  isVideoKey,
  headObject,
} from '../s3.js';
import { loadDerivedIndex, derivedFor, webCopyKey, posterKey } from '../derived.js';
import { listSharesAsync, createShareAsync, deleteShareAsync, getLatestShareForFolderPrefix } from '../shareStore.js';
import { requireAdmin } from '../middleware/auth.js';
import { warmShareCard } from '../lib/shareCard.js';
import { SHARE_GALLERY_THUMB_CACHE, thumbCacheObjectKey } from '../thumbCacheKey.js';
import { folderModuleDescriptors, getFolderModule } from '../folderModules/index.js';

const IMAGE_EXT = /\.(jpe?g|png|gif|webp|heic|heif|avif|bmp|tiff?)$/i;

function isImageFileName(name) {
  return IMAGE_EXT.test(name || '');
}

function normalizeShareFolderPrefix(fk) {
  let s = (fk || '').replace(/^\//, '');
  if (!s) return '';
  return s.endsWith('/') ? s : `${s}/`;
}

/** Longest share folder prefix that contains this object key (share thumbnails live under that root). */
function longestShareRootForObjectKey(objectKey, shares) {
  const k = objectKey.replace(/^\//, '');
  let best = null;
  let bestLen = 0;
  for (const s of shares) {
    const fk = normalizeShareFolderPrefix(s.folderKey);
    if (!fk) continue;
    const matches = k === fk.slice(0, -1) || k.startsWith(fk);
    if (matches && fk.length > bestLen) {
      best = fk;
      bestLen = fk.length;
    }
  }
  return best;
}

function thumbListPrefixForShareRoot(shareRoot) {
  const base = shareRoot.replace(/^\//, '').replace(/\/?$/, '');
  return `${joinKey(base, '.thumbnails')}/`;
}

function isAppMetadataKey(k) {
  const normalized = (k || '').replace(/^\//, '');
  if (normalized === '__app_metadata__' || normalized.startsWith('__app_metadata__/')) return true;
  return isManagedKey(k);
}

/**
 * Existing derived objects (web copy + poster) for a video, found via one listing of its .derived folder.
 * Returns { webKey, posterKey, durationMs } (any may be undefined). Throws if the listing fails.
 */
async function findDerived(videoKey, size) {
  const slash = videoKey.lastIndexOf('/');
  const index = await loadDerivedIndex(slash === -1 ? '' : videoKey.slice(0, slash + 1));
  return derivedFor(index, videoKey, size) || {};
}

async function deleteDerivedFor(key) {
  try {
    const head = await headObject(key);
    if (!head) return;
    const d = await findDerived(key, head.size);
    for (const k of [d.webKey, d.posterKey]) if (k) await deleteObject(k);
  } catch (e) {
    console.warn('derived cleanup failed for', key, e && e.message);
  }
}

/** Copy previews to the derived keys of the new location; returns old derived keys that were copied. */
async function copyDerivedFor(fromKey, toKey) {
  try {
    const head = await headObject(fromKey);
    if (!head) return [];
    const d = await findDerived(fromKey, head.size);
    const old = [];
    if (d.webKey) {
      await copyObject(d.webKey, webCopyKey(toKey, head.size));
      old.push(d.webKey);
    }
    if (d.posterKey) {
      await copyObject(d.posterKey, posterKey(toKey, head.size, d.durationMs));
      old.push(d.posterKey);
    }
    return old;
  } catch (e) {
    console.warn('derived copy failed for', fromKey, e && e.message);
    return [];
  }
}

function formatSize(bytes) {
  if (bytes < 100 * 1024) {
    const kb = Math.max(1, Math.round(bytes / 1024));
    return `${kb} KB`;
  }
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(1)} MB`;
}

export function createAdminRouter(upload) {
  const router = express.Router();

  router.get('/', requireAdmin, async (req, res) => {
    const prefix = (req.query.prefix || '').toString();
    try {
      const { folders, files } = await listPrefix(prefix);
      const folderEntries = (folders || [])
        .filter((f) => !isAppMetadataKey(f))
        .map((f) => ({
          type: 'folder',
          key: f,
          name: f.replace(prefix, '').replace(/\/$/, ''),
          size: null,
          lastModified: null,
        }));
      const fileEntriesRaw = (files || [])
        .filter((o) => !isAppMetadataKey(o.key))
        .map((o) => ({
          type: 'file',
          key: o.key,
          name: o.key.replace(prefix, ''),
          size: o.size,
          sizeDisplay: formatSize(o.size || 0),
          lastModified: o.lastModified,
        }));
      const shares = await listSharesAsync();
      const shareRootByKey = new Map();
      for (const fe of fileEntriesRaw) {
        if (!isImageFileName(fe.name)) continue;
        const root = longestShareRootForObjectKey(fe.key, shares);
        if (root) shareRootByKey.set(fe.key, root);
      }
      const rootsNeeded = new Set(shareRootByKey.values());
      const cachedThumbKeys = new Set();
      for (const root of rootsNeeded) {
        try {
          const { files: tf } = await listPrefix(thumbListPrefixForShareRoot(root));
          (tf || []).forEach((f) => cachedThumbKeys.add(f.key));
        } catch {
          /* ignore */
        }
      }
      const { width: tw, maxH: tmh, fitMode: tfit } = SHARE_GALLERY_THUMB_CACHE;
      let derivedIndex = null;
      if (fileEntriesRaw.some((fe) => isVideoKey(fe.key))) {
        try {
          derivedIndex = await loadDerivedIndex(prefix);
        } catch (e) {
          console.warn('derived listing failed for', prefix, e && e.message);
        }
      }
      const fileEntries = [];
      for (const fe of fileEntriesRaw) {
        let thumbPreviewUrl = null;
        let thumbPending = false;
        const shareRoot = shareRootByKey.get(fe.key);
        if (shareRoot) {
          const ck = thumbCacheObjectKey(shareRoot, fe.key, tw, tmh, tfit);
          if (cachedThumbKeys.has(ck)) {
            try {
              thumbPreviewUrl = await signGetUrl(ck, 3600);
            } catch {
              thumbPreviewUrl = null;
            }
          } else {
            thumbPending = true;
          }
        }
        const extra = {};
        if (isVideoKey(fe.key)) {
          const d = derivedIndex ? derivedFor(derivedIndex, fe.key, fe.size) : null;
          extra.isVideo = true;
          extra.hasWebCopy = Boolean(d && d.webKey);
          extra.posterUrl = null;
          if (d && d.posterKey) {
            try {
              extra.posterUrl = await signGetUrl(d.posterKey, 3600);
            } catch {
              extra.posterUrl = null;
            }
          }
        }
        try {
          const url = await signGetUrl(fe.key, 3600);
          fileEntries.push({ ...fe, ...extra, url, thumbPreviewUrl, thumbPending });
        } catch {
          fileEntries.push({ ...fe, ...extra, url: null, thumbPreviewUrl, thumbPending });
        }
      }
      const entries = [...folderEntries, ...fileEntries];
      const crumbs = [];
      const parts = (prefix || '').replace(/\/$/, '').split('/').filter(Boolean);
      let walk = '';
      crumbs.push({ name: 'Root', prefix: '' });
      for (const p of parts) {
        walk = walk ? `${walk}/${p}` : p;
        crumbs.push({ name: p, prefix: `${walk}/` });
      }
      const latestShare = await getLatestShareForFolderPrefix(prefix, shares);
      res.render('admin/index', { prefix, entries, crumbs, latestShare, folderModules: folderModuleDescriptors() });
    } catch (e) {
      console.error('Error listing objects', e);
      res.status(500).send('Error listing objects');
    }
  });

  router.post('/upload', requireAdmin, upload.array('photos'), async (req, res) => {
    const prefix = (req.body.prefix || '').toString();
    try {
      for (const file of req.files || []) {
        const key = joinKey(prefix, file.originalname);
        await putObject(key, file.buffer, file.mimetype);
      }
      res.redirect(`/admin?prefix=${encodeURIComponent(prefix)}`);
    } catch {
      res.status(500).send('Upload failed');
    }
  });

  router.post('/delete', requireAdmin, async (req, res) => {
    const { key } = req.body;
    if (isAppMetadataKey(key)) {
      return res.status(403).send('Cannot delete application metadata from this UI');
    }
    try {
      const wasVideo = isVideoKey(key);
      if (wasVideo) await deleteDerivedFor(key); // needs the original's size, so before the original goes
      await deleteObject(key);
      const parent = key.includes('/') ? key.slice(0, key.lastIndexOf('/')) : '';
      res.redirect(`/admin?prefix=${encodeURIComponent(parent)}`);
    } catch {
      res.status(500).send('Delete failed');
    }
  });

  router.post('/move', requireAdmin, async (req, res) => {
    const { fromKey, toFolder } = req.body;
    if (isAppMetadataKey(fromKey) || isAppMetadataKey(toFolder)) {
      return res.status(403).send('Cannot move into or out of application metadata');
    }
    try {
      const fileName = fromKey.split('/').pop();
      const toKey = joinKey(toFolder, fileName);
      await copyObject(fromKey, toKey);
      const oldDerived = isVideoKey(fromKey) ? await copyDerivedFor(fromKey, toKey) : [];
      await deleteObject(fromKey);
      for (const k of oldDerived) {
        try {
          await deleteObject(k);
        } catch (e) {
          console.warn('derived delete after move failed', k, e && e.message);
        }
      }
      res.redirect(`/admin?prefix=${encodeURIComponent(toFolder)}`);
    } catch {
      res.status(500).send('Move failed');
    }
  });

  router.post('/folder/create', requireAdmin, async (req, res) => {
    const { prefix, name } = req.body;
    try {
      await createFolder(joinKey(prefix || '', name));
      res.redirect(`/admin?prefix=${encodeURIComponent(prefix || '')}`);
    } catch {
      res.status(500).send('Folder create failed');
    }
  });

  router.post('/folder/delete', requireAdmin, async (req, res) => {
    const { prefix: folderPrefix } = req.body;
    if (isAppMetadataKey(folderPrefix)) {
      return res.status(403).send('Cannot delete application metadata tree');
    }
    try {
      const parent = (folderPrefix || '').split('/').slice(0, -2).join('/');
      await deleteFolderRecursive(folderPrefix);
      res.redirect(`/admin?prefix=${encodeURIComponent(parent)}`);
    } catch {
      res.status(500).send('Folder delete failed');
    }
  });

  // Generic entry point for folder modules (collage is the first). Runs the named
  // module against a single, non-root folder and returns a JSON result/error.
  router.post('/folder/module', requireAdmin, async (req, res) => {
    const prefix = (req.body.prefix || '').toString();
    const moduleId = (req.body.moduleId || '').toString();
    if (!prefix || prefix === '/') {
      return res.status(400).json({ error: 'This action is only available inside a folder, not at the root.' });
    }
    if (isAppMetadataKey(prefix)) {
      return res.status(403).json({ error: 'Not available on application metadata.' });
    }
    const mod = getFolderModule(moduleId);
    if (!mod) {
      return res.status(404).json({ error: `Unknown module "${moduleId}".` });
    }
    try {
      const result = await mod.run({ prefix });
      return res.json({ ok: true, ...result });
    } catch (e) {
      if (e && e.userError) {
        return res.status(400).json({ error: e.message });
      }
      console.error(`Folder module "${moduleId}" failed on ${prefix}`, e);
      return res.status(500).json({ error: 'The operation failed unexpectedly. Check the server logs.' });
    }
  });

  router.post('/share/create', requireAdmin, async (req, res) => {
    const { folderKey, password, editable } = req.body;
    if (!folderKey) return res.status(400).json({ error: 'folderKey required' });
    try {
      const share = await createShareAsync({ folderKey, password, editable: !!editable });
      warmShareCard(share).catch(() => {});
      return res.json({ id: share.id, url: `/s/${share.id}` });
    } catch {
      return res.status(500).json({ error: 'Failed to create share' });
    }
  });

  router.get('/sign', requireAdmin, async (req, res) => {
    const key = (req.query.key || '').toString();
    if (!key) return res.status(400).json({ error: 'key required' });
    if (isAppMetadataKey(key)) return res.status(403).json({ error: 'forbidden' });
    try {
      const url = await signGetUrl(key, 3600);
      return res.json({ url });
    } catch {
      return res.status(500).json({ error: 'Failed to sign' });
    }
  });

  router.get('/shares', requireAdmin, async (req, res) => {
    res.render('admin/shares', { shares: await listSharesAsync() });
  });

  router.post('/shares', requireAdmin, async (req, res) => {
    const { folderKey, password, editable } = req.body;
    const allowUpload = editable === '1' || editable === 'on' || editable === true;
    const share = await createShareAsync({ folderKey, password, editable: allowUpload });
    warmShareCard(share).catch(() => {});
    res.redirect('/admin/shares');
  });

  router.post('/shares/delete', requireAdmin, async (req, res) => {
    const { id } = req.body;
    await deleteShareAsync(id);
    res.redirect('/admin/shares');
  });

  return router;
}
