import express from 'express';
import { listPrefixCached, signGetUrl, isManagedKey, isImageKey, isVideoKey } from '../s3.js';
import { loadDerivedIndex, derivedFor } from '../derived.js';
import { getShareByIdAsync } from '../shareStore.js';

const router = express.Router();

function shareSessionOk(req, share) {
  if (!share.passwordHash) return true;
  return Boolean(req.session[`share:${share.id}:ok`]);
}

async function safeSign(key) {
  try {
    return await signGetUrl(key, 3600);
  } catch {
    return null;
  }
}

/** Build API items for a slice of listed files (derived index loaded at most once, only if a video is present). */
async function buildItems(share, files) {
  let index = null;
  if (files.some((f) => isVideoKey(f.key))) {
    try {
      index = await loadDerivedIndex(share.folderKey);
    } catch (e) {
      console.warn('derived listing failed for share', share.id, e && e.message);
    }
  }
  const items = [];
  for (const f of files) {
    const name = f.key.split('/').pop();
    const isVideo = isVideoKey(f.key);
    const item = {
      key: f.key,
      name,
      size: f.size,
      url: await signGetUrl(f.key, 3600),
      isImage: isImageKey(f.key),
      isVideo,
      downloadUrl: await signGetUrl(f.key, 3600, name),
    };
    if (isVideo) {
      const d = index ? derivedFor(index, f.key, f.size) : null;
      item.webUrl = d && d.webKey ? await safeSign(d.webKey) : null;
      item.posterUrl = d && d.posterKey ? await safeSign(d.posterKey) : null;
      item.durationMs = d && typeof d.durationMs === 'number' ? d.durationMs : null;
    }
    items.push(item);
  }
  return items;
}

/** Paginated file list + presigned URLs (session cookie for password shares). */
router.get('/share/:id/items', async (req, res) => {
  const share = await getShareByIdAsync(req.params.id);
  if (!share) return res.status(404).json({ error: 'not_found' });
  if (share.passwordHash && !shareSessionOk(req, share)) {
    return res.status(403).json({ error: 'password_required' });
  }
  const offset = Math.max(0, parseInt(String(req.query.offset || '0'), 10) || 0);
  const limit = Math.min(80, Math.max(1, parseInt(String(req.query.limit || '40'), 10) || 40));
  try {
    const { files } = await listPrefixCached(share.folderKey);
    const visible = files.filter((f) => !isManagedKey(f.key));
    const total = visible.length;
    const slice = visible.slice(offset, offset + limit);
    const items = await buildItems(share, slice);
    res.json({
      id: share.id,
      folderKey: share.folderKey,
      editable: !!share.editable,
      items,
      total,
      offset,
      limit,
      hasMore: offset + items.length < total,
    });
  } catch {
    res.status(500).json({ error: 'server_error' });
  }
});

/** Full list (legacy); prefer /items for large folders. */
router.get('/share/:id', async (req, res) => {
  const share = await getShareByIdAsync(req.params.id);
  if (!share) return res.status(404).json({ error: 'not_found' });
  if (share.passwordHash && !shareSessionOk(req, share)) {
    return res.status(403).json({ error: 'password_required' });
  }
  try {
    const { files } = await listPrefixCached(share.folderKey);
    const visible = files.filter((f) => !isManagedKey(f.key));
    const items = await buildItems(share, visible);
    res.json({ id: share.id, folderKey: share.folderKey, editable: !!share.editable, items });
  } catch {
    res.status(500).json({ error: 'server_error' });
  }
});

export const apiRoutes = router;
