// Upload flow shared by the guest gallery and the admin page: originals go straight to object storage,
// videos then get a browser-made poster + web copy uploaded next to them (web copy last = "ready" marker).
import { uploadBlob } from './direct-upload.js';
import { isVideoFile, formatSpeed } from './upload-core.js';

let busy = false;

function previewMessage(err) {
  if (err && err.code === 'too_long') return 'uploaded — video too long for a preview on this device';
  if (err && err.code === 'unsupported') return 'uploaded — no preview on this device';
  if (err && err.code === 'unreadable') return 'uploaded — ' + err.message;
  return 'uploaded — preview could not be made' + (err && err.message ? ' (' + err.message + ')' : '');
}

function el(tag, text, cls) {
  const e = document.createElement(tag);
  if (text != null) e.textContent = text;
  if (cls) e.className = cls;
  return e;
}

// beforeunload warning + screen wake lock while work is running.
function keepAwake() {
  const warn = (e) => { e.preventDefault(); e.returnValue = ''; return ''; };
  window.addEventListener('beforeunload', warn);
  let lock = null;
  let released = false;
  async function acquire() {
    try {
      if (!released && navigator.wakeLock && document.visibilityState === 'visible') {
        lock = await navigator.wakeLock.request('screen');
      }
    } catch (_) { /* denied or unsupported: carry on */ }
  }
  const onVisible = () => { if (document.visibilityState === 'visible') acquire(); };
  document.addEventListener('visibilitychange', onVisible);
  acquire();
  return function release() {
    released = true;
    window.removeEventListener('beforeunload', warn);
    document.removeEventListener('visibilitychange', onVisible);
    try { if (lock) lock.release().catch(() => {}); } catch (_) { /* ignore */ }
  };
}

function speedMeter() {
  let samples = [];
  return function (bytes) {
    const now = Date.now();
    samples.push({ t: now, b: bytes });
    samples = samples.filter((s) => now - s.t <= 5000);
    const first = samples[0];
    const dt = (now - first.t) / 1000;
    return dt >= 1 && bytes >= first.b ? (bytes - first.b) / dt : 0;
  };
}

/**
 * Runs jobs one at a time with a single progress bar.
 * job = { name, weight, showSpeed?, run(ctx) }; ctx.update({ fraction, text }), ctx.note(msg), ctx.prefix, ctx.speed().
 * Returns { failed: job[], notes: [{ name, text }], errors: Map }.
 */
async function runJobs({ jobs, ui, retry, reloadOnSuccess }) {
  if (busy) {
    if (ui.detailEl) ui.detailEl.textContent = 'Another upload is still running…';
    return null;
  }
  busy = true;
  const release = keepAwake();
  const locked = (ui.lockEls || []).filter(Boolean);
  locked.forEach((e) => { e.disabled = true; });
  const box = ui.progressEl;
  const bar = ui.barEl;
  const detail = ui.detailEl;
  if (box) box.hidden = false;
  const oldSummary = box && box.querySelector('.upload-summary');
  if (oldSummary) oldSummary.remove();
  if (bar) bar.style.width = '0%';

  const totalWeight = jobs.reduce((s, j) => s + Math.max(1, j.weight || 1), 0);
  let doneWeight = 0;
  const feed = speedMeter();
  let lastSpeed = 0;
  const failed = [];
  const notes = [];
  const errors = new Map();

  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i];
    const weight = Math.max(1, job.weight || 1);
    const prefix = (i + 1) + ' of ' + jobs.length;
    const ctx = {
      prefix,
      speed: () => formatSpeed(lastSpeed),
      note: (text) => notes.push({ name: job.name, text }),
      update: ({ fraction, text }) => {
        const f = Math.max(0, Math.min(1, fraction || 0));
        const overall = doneWeight + weight * f;
        if (job.showSpeed) lastSpeed = feed(overall);
        if (bar) bar.style.width = (overall / totalWeight * 100).toFixed(1) + '%';
        if (detail && text != null) detail.textContent = text;
      },
    };
    ctx.update({ fraction: 0, text: prefix + ' · ' + job.name + ' · starting…' });
    try {
      await job.run(ctx);
    } catch (e) {
      failed.push(job);
      errors.set(job, (e && e.message) || 'Failed');
    }
    doneWeight += weight;
    if (bar) bar.style.width = (doneWeight / totalWeight * 100).toFixed(1) + '%';
  }

  release();
  locked.forEach((e) => { e.disabled = false; });
  busy = false;

  const okCount = jobs.length - failed.length;
  const summary = el('div', null, 'upload-summary');
  summary.appendChild(el('p', failed.length
    ? okCount + ' of ' + jobs.length + ' finished, ' + failed.length + ' failed.'
    : (jobs.length === 1 ? 'Done.' : 'All ' + jobs.length + ' done.'), 'upload-summary-title'));
  if (failed.length || notes.length) {
    const ul = el('ul', null, 'upload-summary-list');
    failed.forEach((j) => ul.appendChild(el('li', j.name + ': ' + errors.get(j), 'upload-summary-fail')));
    notes.forEach((n) => ul.appendChild(el('li', n.name + ': ' + n.text, 'upload-summary-note')));
    summary.appendChild(ul);
  }
  if (failed.length) {
    const btn = el('button', 'Retry failed');
    btn.type = 'button';
    btn.addEventListener('click', () => { retry(failed); });
    summary.appendChild(btn);
  }
  if (box) box.appendChild(summary);
  if (detail) detail.textContent = failed.length ? 'Finished with errors.' : 'Finished.';
  if (!failed.length && reloadOnSuccess !== false) {
    setTimeout(() => { window.location.reload(); }, notes.length ? 3000 : 700);
  }
  return { failed, notes, errors };
}

/**
 * Upload files (and, for videos, poster + web copy).
 * ui = { progressEl, barEl, detailEl, lockEls?: HTMLElement[] }
 */
export function runUploads({ base, prefix, files, ui }) {
  const list = Array.from(files || []);
  if (!list.length) return Promise.resolve(null);
  const withPrefix = (b) => (prefix ? Object.assign(b, { prefix }) : b);

  const jobs = list.map((file) => ({
    name: file.name,
    weight: Math.max(1, file.size),
    showSpeed: true,
    file,
    async run(ctx) {
      const pctText = (loaded) => {
        const pct = file.size ? Math.min(100, Math.floor((loaded / file.size) * 100)) : 100;
        const sp = ctx.speed();
        return ctx.prefix + ' · ' + file.name + ' · ' + pct + '%' + (sp ? ' · ' + sp : '');
      };
      const original = await uploadBlob({
        base,
        body: withPrefix({ kind: 'original', name: file.name }),
        blob: file,
        onProgress: ({ loaded }) => ctx.update({ fraction: file.size ? loaded / file.size : 1, text: pctText(loaded) }),
      });
      if (!isVideoFile(file.name, file.type)) return;

      let preview;
      try {
        const { makeVideoPreview } = await import('./video-preview.js');
        ctx.update({ fraction: 1, text: 'Preparing preview for ' + file.name + ' · 0%' });
        preview = await makeVideoPreview(file, {
          onProgress: (f) => ctx.update({ fraction: 1, text: 'Preparing preview for ' + file.name + ' · ' + Math.round(f * 100) + '%' }),
        });
      } catch (e) {
        ctx.note(previewMessage(e));
        return;
      }
      try {
        const common = { sourceKey: original.key, sourceSize: file.size };
        ctx.update({ fraction: 1, text: ctx.prefix + ' · ' + file.name + ' · uploading preview…' });
        await uploadBlob({
          base,
          body: withPrefix(Object.assign({ kind: 'poster', durationMs: preview.durationMs }, common)),
          blob: preview.poster,
        });
        await uploadBlob({
          base,
          body: withPrefix(Object.assign({ kind: 'web' }, common)),
          blob: preview.web,
          onProgress: ({ loaded, total }) => ctx.update({
            fraction: 1,
            text: ctx.prefix + ' · ' + file.name + ' · uploading preview · ' + Math.floor((loaded / Math.max(1, total)) * 100) + '%',
          }),
        });
      } catch (e) {
        ctx.note('uploaded — preview upload failed');
      }
      preview = null;
    },
  }));

  return runJobs({
    jobs,
    ui,
    retry: (failedJobs) => runUploads({ base, prefix, files: failedJobs.map((j) => j.file), ui }),
  });
}

/**
 * Admin: make previews for videos that are already uploaded.
 * videos = [{ key, size, name }]; getUrl(key) -> Promise<signed GET url>.
 */
export function runPreviewJobs({ base, prefix, videos, getUrl, ui }) {
  if (!videos || !videos.length) return Promise.resolve(null);
  const withPrefix = (b) => (prefix ? Object.assign(b, { prefix }) : b);
  const jobs = videos.map((v) => ({
    name: v.name || v.key,
    weight: 1,
    video: v,
    async run(ctx) {
      const label = 'Preparing preview for ' + (v.name || v.key);
      ctx.update({ fraction: 0, text: ctx.prefix + ' · ' + label });
      const url = await getUrl(v.key);
      if (!url) throw new Error('Could not get a link to the video');
      const { makeVideoPreview } = await import('./video-preview.js');
      let preview;
      try {
        preview = await makeVideoPreview(url, {
          onProgress: (f) => ctx.update({ fraction: f * 0.9, text: label + ' · ' + Math.round(f * 100) + '%' }),
        });
      } catch (e) {
        throw new Error(previewMessage(e).replace('uploaded — ', ''));
      }
      const common = { sourceKey: v.key, sourceSize: v.size };
      ctx.update({ fraction: 0.9, text: ctx.prefix + ' · ' + (v.name || v.key) + ' · uploading preview…' });
      await uploadBlob({
        base,
        body: withPrefix(Object.assign({ kind: 'poster', durationMs: preview.durationMs }, common)),
        blob: preview.poster,
      });
      await uploadBlob({
        base,
        body: withPrefix(Object.assign({ kind: 'web' }, common)),
        blob: preview.web,
        onProgress: ({ loaded, total }) => ctx.update({
          fraction: 0.9 + 0.1 * (loaded / Math.max(1, total)),
          text: ctx.prefix + ' · ' + (v.name || v.key) + ' · uploading preview',
        }),
      });
    },
  }));
  return runJobs({
    jobs,
    ui,
    retry: (failedJobs) => runPreviewJobs({ base, prefix, videos: failedJobs.map((j) => j.video), getUrl, ui }),
  });
}
