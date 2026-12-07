const MiB = 1024 * 1024;

/**
 * Largest server-built ZIP. The container streams ZIPs at a few MB/s and Scaleway ends any request after its
 * configured timeout, so bigger folders are split into parts (or downloaded by the browser directly).
 */
export function serverZipMaxBytes() {
  const n = Number(process.env.SERVER_ZIP_MAX_BYTES);
  return Number.isFinite(n) && n > 0 ? n : 1024 * MiB;
}

/**
 * Split files (already in download order) into consecutive parts of at most maxBytes each.
 * A single file larger than maxBytes gets a part of its own. Deterministic: same listing, same parts.
 */
export function planParts(files, maxBytes) {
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
