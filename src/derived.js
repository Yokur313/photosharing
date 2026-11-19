// Video derivatives: a browser-friendly web copy (H.264/AAC MP4) and a poster JPEG per video.
//
// They live next to the original in a hidden `.derived/` folder, flat, so ONE listing of that folder tells
// us which videos have previews (no per-video HEAD/GET):
//
//   <folder>/clip.MOV                                  original (untouched)
//   <folder>/.derived/<id>.web.mp4                     web copy
//   <folder>/.derived/<id>.poster.<durationMs>.jpg     poster; the video duration is encoded in the name
//
// <id> hashes the source key AND its size, so replacing a video with a different file orphans the old
// previews instead of showing the wrong ones. The web copy is the "ready" marker: the browser uploads the
// poster first and the web copy last.
import { createHash } from 'crypto';
import { listPrefixCached } from './s3.js';

const NAME_RE = /^([0-9a-f]{24})\.(?:web\.mp4|poster\.(\d{1,10})\.jpg)$/;

export function derivedDir(sourceKey) {
  const k = String(sourceKey).replace(/^\//, '');
  const slash = k.lastIndexOf('/');
  return slash === -1 ? '.derived/' : `${k.slice(0, slash + 1)}.derived/`;
}

export function derivedId(sourceKey, size) {
  return createHash('sha256')
    .update(`${String(sourceKey).replace(/^\//, '')}|${Number(size)}`)
    .digest('hex')
    .slice(0, 24);
}

export function webCopyKey(sourceKey, size) {
  return `${derivedDir(sourceKey)}${derivedId(sourceKey, size)}.web.mp4`;
}

export function posterKey(sourceKey, size, durationMs) {
  const d = Math.max(0, Math.round(Number(durationMs) || 0));
  return `${derivedDir(sourceKey)}${derivedId(sourceKey, size)}.poster.${d}.jpg`;
}

/** Parse a file name inside `.derived/`; returns { id, kind: 'web'|'poster', durationMs? } or null. */
export function parseDerivedName(fileName) {
  const m = NAME_RE.exec(String(fileName));
  if (!m) return null;
  if (m[2] === undefined) return { id: m[1], kind: 'web' };
  return { id: m[1], kind: 'poster', durationMs: Number(m[2]) };
}

/**
 * List `<folderPrefix>.derived/` (cached like other listings) and index it by id:
 * Map<id, { webKey?, posterKey?, durationMs? }>.
 */
export async function loadDerivedIndex(folderPrefix) {
  const base = String(folderPrefix || '').replace(/^\//, '');
  const dir = base ? `${base.replace(/\/?$/, '/')}.derived/` : '.derived/';
  const { files } = await listPrefixCached(dir);
  const index = new Map();
  for (const f of files) {
    const parsed = parseDerivedName(f.key.slice(dir.length));
    if (!parsed) continue;
    const entry = index.get(parsed.id) || {};
    if (parsed.kind === 'web') entry.webKey = f.key;
    else {
      entry.posterKey = f.key;
      entry.durationMs = parsed.durationMs;
    }
    index.set(parsed.id, entry);
  }
  return index;
}

/** Previews for one source object, from an index built by loadDerivedIndex. */
export function derivedFor(index, sourceKey, size) {
  return index.get(derivedId(sourceKey, size)) || null;
}
