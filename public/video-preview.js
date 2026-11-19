// Builds a lightweight web copy (H.264/AAC MP4) and a JPEG poster of a video in the browser using
// Mediabunny (WebCodecs). The library is only imported when a video is actually processed.
import { planWebCopy, planPoster, posterTime } from './upload-core.js';

const MEDIABUNNY_URL = '/public/vendor/mediabunny.mjs';

function fail(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function abortError() {
  const e = new Error('Cancelled');
  e.name = 'AbortError';
  e.code = 'aborted';
  return e;
}

function canvasToJpeg(canvas) {
  if (typeof canvas.convertToBlob === 'function') return canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(fail('unsupported', 'Could not encode poster'))), 'image/jpeg', 0.8);
  });
}

const DOWNLOAD_SHARE = 0.7; // share of the progress bar spent downloading the original
const CHUNK = 8 * 1024 * 1024;
const PARALLEL = 4;
const MAX_PREFETCH = 4 * 1024 * 1024 * 1024; // above this, stream instead of downloading first

async function fetchRange(url, start, end, signal) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, signal });
      if (res.status !== 206 && !(res.status === 200 && start === 0)) {
        const e = new Error(`HTTP ${res.status}`);
        e.status = res.status;
        throw e;
      }
      return res;
    } catch (e) {
      if (signal && signal.aborted) throw abortError();
      if (e && e.status === 403) throw fail('unreadable', 'Storage refused to send the video (link expired? retry)');
      if (e && e.status && e.status < 500) throw fail('unreadable', `Storage refused to send the video (${e.message})`);
      if (attempt === 0 && !e.status) {
        // first request failing outright is almost always a missing bucket CORS rule
        if (start === 0) throw fail('unreadable', 'The browser was not allowed to read this video from storage (bucket CORS rule missing? run npm run setup-bucket)');
      }
      if (attempt >= 4) throw fail('unreadable', 'Could not download the video from storage (network error)');
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
  }
}

/** Download url into a Blob with parallel range requests. Returns null if the file is too large to prefetch. */
async function downloadToBlob(url, { signal, onProgress }) {
  const first = await fetchRange(url, 0, CHUNK - 1, signal);
  const range = first.headers.get('Content-Range');
  const total = range ? Number(range.split('/')[1]) : Number(first.headers.get('Content-Length'));
  const type = first.headers.get('Content-Type') || '';
  if (!(total > 0) || total > MAX_PREFETCH || first.status === 200) {
    try { await first.body.cancel(); } catch (_) { /* ignore */ }
    return null; // unknown size, huge, or no range support: let Mediabunny stream it
  }
  const count = Math.ceil(total / CHUNK);
  const parts = new Array(count);
  let done = 0;
  const finish = async (i, res) => {
    parts[i] = await res.blob();
    done += parts[i].size;
    if (onProgress) onProgress(done / total);
  };
  await finish(0, first);
  let next = 1;
  let failed = false;
  const worker = async () => {
    while (!failed && next < count) {
      const i = next++;
      const start = i * CHUNK;
      const end = Math.min(total, start + CHUNK) - 1;
      for (let attempt = 0; ; attempt++) {
        try {
          await finish(i, await fetchRange(url, start, end, signal));
          break;
        } catch (e) {
          // a body cut mid-transfer surfaces here (fetchRange already retried request errors)
          if (signal && signal.aborted) throw abortError();
          if ((e && typeof e.code === 'string') || attempt >= 3) {
            failed = true; // stop the other workers from fetching more
            throw typeof e.code === 'string' ? e : fail('unreadable', 'Could not download the video from storage (network error)');
          }
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, count - 1) }, worker));
  if (parts.some((p, i) => p.size !== Math.min(total, (i + 1) * CHUNK) - i * CHUNK)) {
    throw fail('unreadable', 'Downloaded video was incomplete, please retry');
  }
  return new Blob(parts, { type });
}

/**
 * @param {File|Blob|string} source File/Blob, or a (CORS-readable) URL string
 * @param {{ onProgress?: (fraction: number) => void, signal?: AbortSignal }} [opts]
 * @returns {Promise<{ web: Blob, poster: Blob, durationMs: number }>}
 */
export async function makeVideoPreview(source, opts) {
  const { onProgress, signal } = opts || {};
  const progress = (f) => { if (onProgress) onProgress(Math.max(0, Math.min(1, f))); };
  if (signal && signal.aborted) throw abortError();
  if (typeof VideoEncoder === 'undefined' || typeof VideoDecoder === 'undefined') {
    throw fail('unsupported', 'This browser cannot process video (WebCodecs missing)');
  }

  let mb;
  try {
    mb = await import(MEDIABUNNY_URL);
  } catch (_) {
    throw fail('unsupported', 'Video library could not be loaded');
  }

  // Reading from storage (admin "Make preview"): download the whole original first with a few parallel
  // range requests. Mediabunny's streaming reader issues small sequential requests and is several times
  // slower over a home connection; the conversion itself takes seconds once the bytes are local.
  // (Chrome keeps large Blobs on disk, so this does not hold the whole file in RAM.)
  let fromUrl = typeof source === 'string';
  let progressBase = 0;
  if (fromUrl) {
    const blob = await downloadToBlob(source, { signal, onProgress: (f) => progress(DOWNLOAD_SHARE * f) });
    if (blob) {
      source = blob;
      fromUrl = false;
      progressBase = DOWNLOAD_SHARE;
    }
  }
  const scale = (f) => progressBase + (1 - progressBase) * f;

  const input = new mb.Input({
    source: fromUrl ? new mb.UrlSource(source, { parallelism: 4 }) : new mb.BlobSource(source),
    formats: mb.ALL_FORMATS,
  });
  let conversion = null;
  const onAbort = () => { if (conversion) conversion.cancel().catch(() => {}); input.dispose(); };
  if (signal) signal.addEventListener('abort', onAbort);

  try {
    let track;
    let durationSec;
    try {
      track = await input.getPrimaryVideoTrack();
      durationSec = await input.computeDuration();
    } catch (e) {
      if (signal && signal.aborted) throw abortError();
      throw fail('unsupported', 'This video format cannot be read here');
    }
    if (!track) throw fail('unsupported', 'No video track found');
    if (!(durationSec > 0)) throw fail('unsupported', 'Could not determine video length');
    if (!(await track.canDecode())) throw fail('unsupported', 'This device cannot decode this video');

    const dw = track.displayWidth;
    const dh = track.displayHeight;

    // 1. Poster (fast, so the failure surface for bad files shows up early).
    const pp = planPoster({ width: dw, height: dh }, 1280);
    const sink = new mb.CanvasSink(track, { width: pp.width, height: pp.height, fit: 'fill' });
    const wrapped = await sink.getCanvas(Math.min(posterTime(durationSec), Math.max(0, durationSec - 0.05)));
    if (!wrapped) throw fail('unsupported', 'Could not read a frame from this video');
    const poster = await canvasToJpeg(wrapped.canvas);
    if (signal && signal.aborted) throw abortError();
    progress(scale(0.02));

    // 2. Web copy.
    const plan = planWebCopy({ width: dw, height: dh, durationSec });
    if (!(await mb.canEncodeVideo('avc', { width: plan.width, height: plan.height, bitrate: plan.videoBps }))) {
      throw fail('unsupported', 'This device cannot encode H.264 video');
    }

    let frameRate;
    try {
      const stats = await track.computePacketStats(100);
      if (stats && stats.averagePacketRate > 30.5) frameRate = 30;
    } catch (_) { /* keep source frame rate */ }

    let audioOpts = { discard: true };
    try {
      const at = await input.getPrimaryAudioTrack();
      if (at) {
        const channels = Math.min(2, at.numberOfChannels || 2);
        const ok = (await at.canDecode()) && (await mb.canEncodeAudio('aac', { numberOfChannels: channels, sampleRate: at.sampleRate, bitrate: 128000 }));
        if (ok) audioOpts = { codec: 'aac', bitrate: 128000, numberOfChannels: channels, forceTranscode: true };
      }
    } catch (_) { /* no audio rather than failing */ }

    const target = new mb.BufferTarget();
    const output = new mb.Output({ format: new mb.Mp4OutputFormat({ fastStart: 'in-memory' }), target });
    const videoOpts = {
      codec: 'avc',
      width: plan.width,
      height: plan.height,
      fit: 'fill',
      bitrate: plan.videoBps,
      forceTranscode: true,
    };
    if (frameRate) videoOpts.frameRate = frameRate;

    conversion = await mb.Conversion.init({ input, output, video: videoOpts, audio: audioOpts, showWarnings: false });
    if (signal && signal.aborted) throw abortError();
    if (!conversion.isValid) throw fail('unsupported', 'This video cannot be converted on this device');
    const videoDiscarded = conversion.discardedTracks.some((d) => d.track.type === 'video');
    const videoUsed = conversion.utilizedTracks.some((t) => t.type === 'video');
    if (videoDiscarded || !videoUsed) throw fail('unsupported', 'This video cannot be converted on this device');

    conversion.onProgress = (p) => progress(scale(0.02 + 0.98 * p));
    try {
      await conversion.execute();
    } catch (e) {
      if (signal && signal.aborted) throw abortError();
      throw fail(e && e.code ? e.code : 'unsupported', (e && e.message) || 'Conversion failed');
    }
    if (!target.buffer || !target.buffer.byteLength) throw fail('unsupported', 'Conversion produced no output');
    progress(1);
    return {
      web: new Blob([target.buffer], { type: 'video/mp4' }),
      poster,
      durationMs: Math.max(1, Math.round(durationSec * 1000)),
    };
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    try { input.dispose(); } catch (_) { /* already disposed */ }
  }
}
