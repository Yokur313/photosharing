// Upload flow shared by the guest gallery and the admin page: originals go straight to object storage,
// videos then get a browser-made poster + web copy uploaded next to them (web copy last = "ready" marker).
import { uploadBlob } from './direct-upload.js';
import { isVideoFile, formatSpeed } from './upload-core.js';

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
 * Runs jobs one at a time with a single progress bar. A job may hand follow-up work to ctx.background(fn):
 * background tasks run one at a time, alongside the next jobs (e.g. a video's preview is made while the next
 * file uploads). With `queueable`, files added while a batch runs join it instead of being refused.
 * job = { name, weight, backgroundWeight?, showSpeed?, run(ctx) }
 * ctx = { update({ fraction, text }), note(msg), prefix, speed(), background(fn) }; fn receives the same ctx
 * shape (its update() fraction is the background progress).
 * Returns { failed: job[], notes: [{ name, text }], errors: Map }.
 */
let active = null;
let reloadTimer = null; // pending reload after a batch; a new batch cancels it

function runJobs({ jobs: initial, ui, retry, reloadOnSuccess, queueable }) {
  if (active) {
    if (queueable && active.queueable && active.closed) {
      // the running batch is wrapping up: start a fresh one right after it
      return active.done.then(() => runJobs({ jobs: initial, ui, retry, reloadOnSuccess, queueable }));
    }
    if (queueable && active.queueable) {
      active.add(initial);
      return active.done;
    }
    if (ui.detailEl) ui.detailEl.textContent = 'Another upload is still running…';
    return Promise.resolve(null);
  }
  if (reloadTimer) { clearTimeout(reloadTimer); reloadTimer = null; }
  const batch = { queueable: !!queueable };
  active = batch;
  batch.done = runBatch(batch, { initial, ui, retry, reloadOnSuccess, queueable }).finally(() => { active = null; });
  return batch.done;
}

async function runBatch(batch, { initial, ui, retry, reloadOnSuccess, queueable }) {
  const release = keepAwake();
  // Queueable batches keep the pickers usable so more files can be added while this one runs.
  const locked = queueable ? [] : (ui.lockEls || []).filter(Boolean);
  locked.forEach((e) => { e.disabled = true; });
  const box = ui.progressEl;
  const bar = ui.barEl;
  const detail = ui.detailEl;
  if (box) box.hidden = false;
  const oldSummary = box && box.querySelector('.upload-summary');
  if (oldSummary) oldSummary.remove();
  if (bar) bar.style.width = '0%';

  const jobs = [];
  const progress = new Map(); // job -> { fg, bg } fractions
  const fgWeight = (j) => Math.max(1, j.weight || 1);
  const bgWeight = (j) => Math.max(0, j.backgroundWeight || 0);
  const feed = speedMeter();
  let lastSpeed = 0;
  const failed = [];
  const notes = [];
  const errors = new Map();
  let fgText = '';
  let bgText = '';
  let fgRunning = false;
  let bgPending = 0;

  const render = () => {
    let total = 0;
    let done = 0;
    let sent = 0;
    for (const j of jobs) {
      const p = progress.get(j);
      total += fgWeight(j) + bgWeight(j);
      done += fgWeight(j) * p.fg + bgWeight(j) * p.bg;
      if (j.showSpeed) sent += fgWeight(j) * p.fg;
    }
    lastSpeed = feed(sent);
    if (bar) bar.style.width = (total ? (done / total) * 100 : 0).toFixed(1) + '%';
    if (detail) detail.textContent = fgRunning || !bgText ? fgText : bgText;
  };

  const seen = new Set();
  batch.add = (more) => {
    for (const j of more) {
      // the same file picked twice (double event, re-submitted picker) is only uploaded once
      if (j.dedupeKey) {
        if (seen.has(j.dedupeKey)) continue;
        seen.add(j.dedupeKey);
      }
      jobs.push(j);
      progress.set(j, { fg: 0, bg: bgWeight(j) ? 0 : 1 });
    }
    render();
  };
  batch.add(initial);

  let bgChain = Promise.resolve();
  const runBackground = (job, fn) => {
    bgPending++;
    bgChain = bgChain.then(async () => {
      const bctx = {
        prefix: '',
        speed: () => '',
        note: (text) => notes.push({ name: job.name, text }),
        update: ({ fraction, text }) => {
          progress.get(job).bg = Math.max(0, Math.min(1, fraction || 0));
          if (text != null) bgText = text + (bgPending > 1 ? ' (' + (bgPending - 1) + ' more waiting)' : '');
          render();
        },
      };
      try {
        await fn(bctx);
      } catch (e) {
        notes.push({ name: job.name, text: (e && e.message) || 'follow-up step failed' });
      }
      progress.get(job).bg = 1;
      bgPending--;
      bgText = '';
      render();
    });
  };

  let i = 0;
  for (;;) {
    while (i < jobs.length) {
      const job = jobs[i];
      const prefix = (i + 1) + ' of ' + jobs.length;
      const ctx = {
        prefix,
        speed: () => formatSpeed(lastSpeed),
        note: (text) => notes.push({ name: job.name, text }),
        update: ({ fraction, text }) => {
          progress.get(job).fg = Math.max(0, Math.min(1, fraction || 0));
          if (text != null) fgText = text;
          render();
        },
        background: (fn) => runBackground(job, fn),
      };
      fgRunning = true;
      ctx.update({ fraction: 0, text: prefix + ' · ' + job.name + ' · starting…' });
      try {
        await job.run(ctx);
      } catch (e) {
        failed.push(job);
        errors.set(job, (e && e.message) || 'Failed');
        progress.get(job).bg = 1; // nothing will follow a failed job
      }
      progress.get(job).fg = 1;
      fgRunning = false;
      render();
      i++;
    }
    await bgChain;
    if (i >= jobs.length) break; // nothing was added while the last previews finished
  }
  batch.closed = true; // set synchronously after the last check, so later additions start a new batch

  release();
  locked.forEach((e) => { e.disabled = false; });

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
  if (bar) bar.style.width = '100%';
  if (box) box.appendChild(summary);
  if (detail) detail.textContent = failed.length ? 'Finished with errors.' : 'Finished.';
  if (!failed.length && reloadOnSuccess !== false) {
    reloadTimer = setTimeout(() => { if (!active) window.location.reload(); }, notes.length ? 3000 : 700);
  }
  return { failed, notes, errors };
}

/**
 * Upload files. A video's poster + web copy are made in the background while the next file uploads.
 * Calling this again while a batch runs adds the files to that batch.
 * ui = { progressEl, barEl, detailEl, lockEls?: HTMLElement[] }
 */
export function runUploads({ base, prefix, files, ui }) {
  const list = Array.from(files || []);
  if (!list.length) return Promise.resolve(null);
  const withPrefix = (b) => (prefix ? Object.assign(b, { prefix }) : b);

  const jobs = list.map((file) => {
    const isVideo = isVideoFile(file.name, file.type);
    return {
      name: file.name,
      weight: Math.max(1, file.size),
      // making the preview costs roughly as much as uploading a fifth of the original
      backgroundWeight: isVideo ? Math.max(1, Math.round(file.size * 0.2)) : 0,
      showSpeed: true,
      dedupeKey: [file.name, file.size, file.lastModified].join('|'),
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
        if (!isVideo) return;
        ctx.background((b) => makeAndUploadPreview({ base, withPrefix, file, sourceKey: original.key, b }));
      },
    };
  });

  return runJobs({
    jobs,
    ui,
    queueable: true,
    retry: (failedJobs) => runUploads({ base, prefix, files: failedJobs.map((j) => j.file), ui }),
  });
}

async function makeAndUploadPreview({ base, withPrefix, file, sourceKey, b }) {
  let preview;
  try {
    const { makeVideoPreview } = await import('./video-preview.js');
    b.update({ fraction: 0, text: 'Preparing preview for ' + file.name + ' · 0%' });
    preview = await makeVideoPreview(file, {
      onProgress: (f) => b.update({ fraction: f * 0.9, text: 'Preparing preview for ' + file.name + ' · ' + Math.round(f * 100) + '%' }),
    });
  } catch (e) {
    b.note(previewMessage(e));
    return;
  }
  try {
    const common = { sourceKey, sourceSize: file.size };
    b.update({ fraction: 0.9, text: file.name + ' · uploading preview…' });
    await uploadBlob({
      base,
      body: withPrefix(Object.assign({ kind: 'poster', durationMs: preview.durationMs }, common)),
      blob: preview.poster,
    });
    await uploadBlob({
      base,
      body: withPrefix(Object.assign({ kind: 'web' }, common)),
      blob: preview.web,
      onProgress: ({ loaded, total }) => b.update({
        fraction: 0.9 + 0.1 * (loaded / Math.max(1, total)),
        text: file.name + ' · uploading preview · ' + Math.floor((loaded / Math.max(1, total)) * 100) + '%',
      }),
    });
  } catch (e) {
    b.note('uploaded — preview upload failed');
  }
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
