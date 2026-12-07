// "Download all" / "Download selected" on a share page: progress panel and the choice of download method.
import { formatBytes, formatSpeed, formatDuration } from './upload-core.js';
import { fetchManifest, urlRefresher, rateMeter, etaSeconds, pickMethod, planZipParts } from './download-core.js';
import { planPhotoBatches, canSaveToPhotos, createBatchPrefetcher, shareBatch } from './save-to-photos.js';

const MiB = 1024 * 1024;
const PHOTOS_MAX_FILE = 400 * MiB; // bigger files can't be held in an iPhone browser's memory for the share sheet

function el(tag, attrs, text) {
  const n = document.createElement(tag);
  if (attrs) for (const k of Object.keys(attrs)) n.setAttribute(k, attrs[k]);
  if (text != null) n.textContent = text;
  return n;
}

function plural(n, one, many) {
  return n + ' ' + (n === 1 ? one : many);
}

function isAbort(e) {
  return e && e.name === 'AbortError';
}

export function initFolderDownload({ shareId, folderName, panel, getSelectedKeys }) {
  const titleEl = panel.querySelector('.dl-title');
  const bar = panel.querySelector('.dl-bar');
  const detail = panel.querySelector('.dl-detail');
  const actions = panel.querySelector('.dl-actions');
  const note = panel.querySelector('.dl-note');
  let running = null; // { controller }
  let wakeLock = null;

  function show() {
    panel.hidden = false;
  }
  function setTitle(t) {
    titleEl.textContent = t;
  }
  function setDetail(t) {
    detail.textContent = t;
  }
  function setBar(fraction) {
    bar.style.width = Math.max(0, Math.min(100, fraction * 100)).toFixed(1) + '%';
  }
  function setNote(nodeOrText) {
    note.textContent = '';
    if (nodeOrText == null) return;
    if (typeof nodeOrText === 'string') note.textContent = nodeOrText;
    else note.appendChild(nodeOrText);
  }
  function setActions(buttons) {
    actions.textContent = '';
    for (const b of buttons) {
      const btn = el('button', { type: 'button', class: b.primary ? '' : 'secondary' }, b.label);
      btn.addEventListener('click', b.onClick);
      actions.appendChild(btn);
    }
  }

  async function keepAwake(on) {
    try {
      if (on && !wakeLock && navigator.wakeLock) wakeLock = await navigator.wakeLock.request('screen');
      if (!on && wakeLock) {
        await wakeLock.release();
        wakeLock = null;
      }
    } catch {
      /* not allowed here: fine */
    }
  }
  document.addEventListener('visibilitychange', () => {
    if (running && document.visibilityState === 'visible') {
      wakeLock = null;
      keepAwake(true);
    }
  });
  window.addEventListener('beforeunload', (e) => {
    if (!running) return;
    e.preventDefault();
    e.returnValue = '';
  });

  function begin() {
    const controller = new AbortController();
    running = { controller };
    keepAwake(true);
    return controller;
  }
  function end() {
    running = null;
    keepAwake(false);
  }

  /** Progress tracker: bytes downloaded (network) and files finished, rendered at most 4×/s. */
  function tracker(files, verb) {
    const totalBytes = files.reduce((n, f) => n + f.size, 0);
    const meter = rateMeter();
    let filesDone = 0;
    let last = 0;
    function render(force) {
      const now = Date.now();
      if (!force && now - last < 250) return;
      last = now;
      const done = Math.min(meter.total, totalBytes);
      setBar(totalBytes ? done / totalBytes : filesDone / Math.max(1, files.length));
      const rate = meter.rate();
      const eta = etaSeconds(done, totalBytes, rate);
      const bits = [
        formatBytes(done) + ' of ' + formatBytes(totalBytes),
        filesDone + ' of ' + plural(files.length, 'file', 'files') + ' ' + verb,
      ];
      if (rate > 0) bits.push(formatSpeed(rate));
      if (eta != null && done < totalBytes) bits.push('about ' + formatDuration(eta * 1000) + ' left');
      setDetail(bits.join(' · '));
    }
    return {
      totalBytes,
      onBytes(n) {
        meter.add(n);
        render(false);
      },
      onFileDone() {
        filesDone++;
        render(false);
      },
      // a skipped (already saved) file still counts as downloaded
      onSkip(f) {
        meter.add(f.size);
      },
      render,
    };
  }

  function partsNote(files, manifest, selected) {
    const parts = planZipParts(files, manifest.serverZip.maxBytes);
    const wrap = el('div');
    wrap.appendChild(
      el(
        'p',
        null,
        parts.length > 1
          ? 'Download it in ' + parts.length + ' ZIP files instead (each up to ' + formatBytes(manifest.serverZip.maxBytes) + '):'
          : 'Download it as a ZIP prepared by the server instead:'
      )
    );
    const list = el('ul', { class: 'dl-parts' });
    parts.forEach((p, i) => {
      const q = new URLSearchParams();
      if (selected) for (const f of files) q.append('keys[]', f.key);
      q.set('part', String(i + 1));
      const size = p.reduce((n, f) => n + f.size, 0);
      const a = el(
        'a',
        { href: '/s/' + encodeURIComponent(shareId) + '/download.zip?' + q.toString() },
        (parts.length > 1 ? 'Part ' + (i + 1) : 'ZIP') + ' · ' + plural(p.length, 'file', 'files') + ' · ' + formatBytes(size)
      );
      const li = el('li');
      li.appendChild(a);
      list.appendChild(li);
    });
    wrap.appendChild(list);
    return wrap;
  }

  function failed(message, files, manifest, selected, retry) {
    end();
    setTitle('The download stopped');
    setDetail(message);
    setActions([
      { label: 'Try again', primary: true, onClick: retry },
      { label: 'Close', onClick: () => (panel.hidden = true) },
    ]);
    if (manifest) setNote(partsNote(files, manifest, selected));
  }

  async function runZip(files, manifest, selected, writer) {
    const controller = begin();
    const t = tracker(files, 'downloaded');
    setTitle('Downloading ' + plural(files.length, 'file', 'files') + ' · ' + formatBytes(t.totalBytes));
    setNote('Keep this page open until the download finishes.');
    setActions([{ label: 'Cancel', onClick: () => controller.abort() }]);
    t.render(true);
    try {
      await writer({
        signal: controller.signal,
        onBytes: t.onBytes,
        onFileDone: t.onFileDone,
        onSkip: t.onSkip,
        refreshUrl: urlRefresher(shareId),
      });
      t.render(true);
      return true;
    } catch (e) {
      if (isAbort(e)) {
        end();
        setTitle('Download cancelled');
        setDetail('');
        setNote(null);
        setActions([{ label: 'Close', onClick: () => (panel.hidden = true) }]);
        return false;
      }
      throw e;
    } finally {
      if (running && running.controller === controller) end();
    }
  }

  async function zipWithPicker(files, manifest, selected, zipName) {
    let handle;
    try {
      handle = await window.showSaveFilePicker({
        suggestedName: zipName,
        types: [{ description: 'ZIP archive', accept: { 'application/zip': ['.zip'] } }],
      });
    } catch (e) {
      if (isAbort(e)) return;
      return zipViaWorker(files, manifest, selected, zipName);
    }
    const { saveZipToHandle } = await import('./folder-download.js');
    try {
      if (await runZip(files, manifest, selected, (o) => saveZipToHandle(handle, files, o))) {
        setTitle('Download complete');
        setNote('Saved ' + zipName + ' (' + plural(files.length, 'file', 'files') + ').');
        setActions([{ label: 'Close', onClick: () => (panel.hidden = true) }]);
      }
    } catch (e) {
      failed(e.message, files, manifest, selected, () => zipWithPicker(files, manifest, selected, zipName));
    }
  }

  async function intoFolder(files, manifest, selected) {
    let root;
    try {
      root = await window.showDirectoryPicker({ mode: 'readwrite', id: 'share-download' });
    } catch (e) {
      if (isAbort(e)) return;
      setDetail('Could not open that folder: ' + e.message);
      return;
    }
    const { saveToFolder } = await import('./folder-download.js');
    let result;
    try {
      const ok = await runZip(files, manifest, selected, async (o) => {
        result = await saveToFolder(root, files, o);
      });
      if (!ok) return;
    } catch (e) {
      failed(e.message + ' Files already saved will be skipped when you try again.', files, manifest, selected, () =>
        intoFolder(files, manifest, selected)
      );
      return;
    }
    if (result.failures.length) {
      const list = el('ul');
      for (const f of result.failures.slice(0, 10)) list.appendChild(el('li', null, f.item.path + ': ' + f.error.message));
      setTitle(plural(result.failures.length, 'file was', 'files were') + ' not saved');
      setNote(list);
      setActions([
        { label: 'Try again (skips saved files)', primary: true, onClick: () => intoFolder(files, manifest, selected) },
        { label: 'Close', onClick: () => (panel.hidden = true) },
      ]);
      return;
    }
    setTitle('Download complete');
    setNote(
      'Saved ' +
        plural(result.saved, 'file', 'files') +
        (result.skipped ? ', ' + result.skipped + ' were already there' : '') +
        ' into “' +
        root.name +
        '”.'
    );
    setActions([{ label: 'Close', onClick: () => (panel.hidden = true) }]);
  }

  async function zipViaWorker(files, manifest, selected, zipName) {
    const { saveZipViaServiceWorker } = await import('./folder-download.js');
    try {
      if (await runZip(files, manifest, selected, (o) => saveZipViaServiceWorker(zipName, files, o))) {
        setTitle('Download complete');
        setNote(zipName + ' is in your downloads.');
        setActions([{ label: 'Close', onClick: () => (panel.hidden = true) }]);
      }
    } catch (e) {
      failed(e.message, files, manifest, selected, () => zipViaWorker(files, manifest, selected, zipName));
    }
  }

  function toPhotos(files) {
    const small = files.filter((f) => f.size <= PHOTOS_MAX_FILE);
    const large = files.filter((f) => f.size > PHOTOS_MAX_FILE);
    const batches = planPhotoBatches(small, { maxBytes: 100 * MiB });
    const controller = begin();
    const t = tracker(small, 'saved');
    const refreshUrl = urlRefresher(shareId);
    const prefetcher = createBatchPrefetcher(batches, { signal: controller.signal, onBytes: t.onBytes, refreshUrl });
    let saved = 0;

    function largeNote() {
      if (!large.length) return null;
      const wrap = el('div');
      wrap.appendChild(el('p', null, 'Too large to save from the browser in one go; open each and save it from there:'));
      const list = el('ul');
      for (const f of large) {
        const li = el('li');
        li.appendChild(el('a', { href: f.url, target: '_blank', rel: 'noopener' }, f.path + ' · ' + formatBytes(f.size)));
        list.appendChild(li);
      }
      wrap.appendChild(list);
      return wrap;
    }

    async function step(i) {
      if (i >= batches.length) {
        end();
        setBar(1);
        setTitle('All done');
        setDetail('Saved ' + plural(saved, 'file', 'files') + ' to Photos.');
        setNote(largeNote());
        setActions([{ label: 'Close', onClick: () => (panel.hidden = true) }]);
        return;
      }
      const n = batches[i].length;
      setTitle('Saving to Photos · batch ' + (i + 1) + ' of ' + batches.length);
      setNote('Preparing ' + plural(n, 'file', 'files') + '… Keep this page open.');
      setActions([{ label: 'Stop', onClick: () => controller.abort() }]);
      let fileObjs;
      try {
        fileObjs = await prefetcher.get(i);
      } catch (e) {
        if (isAbort(e)) return stopped();
        setNote(
          'Some files in this batch could not be downloaded' +
            (e.failures ? ': ' + e.failures.map((f) => f.path).join(', ') : '.')
        );
        setActions([
          { label: 'Retry batch', primary: true, onClick: () => step(i) },
          {
            label: 'Skip batch',
            onClick: () => {
              prefetcher.release(i);
              step(i + 1);
            },
          },
          { label: 'Stop', onClick: () => controller.abort() },
        ]);
        return;
      }
      setNote('In the share sheet, tap “Save ' + n + (n === 1 ? ' Image' : ' Images') + '”.');
      setActions([
        {
          label: 'Save ' + plural(n, 'file', 'files') + ' to Photos',
          primary: true,
          // shareBatch must run directly in this tap handler (iOS requires a fresh user gesture).
          onClick: () => {
            shareBatch(fileObjs).then(
              (outcome) => {
                if (outcome === 'saved') {
                  saved += n;
                  batches[i].forEach(() => t.onFileDone());
                  prefetcher.release(i);
                  step(i + 1);
                } else {
                  setNote('Not saved. Tap the button again when ready.');
                }
              },
              (err) => setNote('The share sheet failed: ' + err.message + '. Tap to try again.')
            );
          },
        },
        { label: 'Stop', onClick: () => controller.abort() },
      ]);
    }
    function stopped() {
      end();
      setTitle('Stopped');
      setNote('Saved ' + plural(saved, 'file', 'files') + ' so far.');
      setActions([{ label: 'Close', onClick: () => (panel.hidden = true) }]);
    }
    controller.signal.addEventListener('abort', stopped, { once: true });
    t.render(true);
    step(0);
  }

  async function start(selectedKeys) {
    if (running) {
      show();
      return;
    }
    show();
    setBar(0);
    setTitle('Getting the file list…');
    setDetail('');
    setNote(null);
    setActions([]);
    let manifest;
    try {
      manifest = await fetchManifest(shareId);
    } catch (e) {
      setTitle('Could not start the download');
      setDetail(e.message);
      setActions([{ label: 'Try again', primary: true, onClick: () => start(selectedKeys) }]);
      return;
    }
    const selected = Boolean(selectedKeys && selectedKeys.length);
    let files = manifest.files;
    if (selected) {
      const want = new Set(selectedKeys);
      files = files.filter((f) => want.has(f.key));
    }
    if (!files.length) {
      setTitle('Nothing to download');
      setActions([{ label: 'Close', onClick: () => (panel.hidden = true) }]);
      return;
    }
    const total = files.reduce((n, f) => n + f.size, 0);
    const zipName = (folderName || manifest.name || 'photos') + (selected ? ' (selection)' : '') + '.zip';
    const summary = plural(files.length, 'file', 'files') + ' · ' + formatBytes(total);
    const method = pickMethod(window);

    if (method === 'photos') {
      if (canSaveToPhotos()) return toPhotos(files);
      setTitle(summary);
      setDetail('This browser cannot save to Photos directly.');
      setNote(partsNote(files, manifest, selected));
      setActions([{ label: 'Close', onClick: () => (panel.hidden = true) }]);
      return;
    }
    if (method === 'save-picker') {
      setTitle('Download ' + summary);
      setDetail('Choose how to save it. Files come straight from storage, several at a time.');
      const choices = [{ label: 'Save as one ZIP', primary: true, onClick: () => zipWithPicker(files, manifest, selected, zipName) }];
      if (typeof window.showDirectoryPicker === 'function') {
        choices.push({ label: 'Save into a folder (can resume)', onClick: () => intoFolder(files, manifest, selected) });
      }
      choices.push({ label: 'Cancel', onClick: () => (panel.hidden = true) });
      setActions(choices);
      return;
    }
    if (method === 'service-worker') return zipViaWorker(files, manifest, selected, zipName);
    setTitle(summary);
    setDetail('This browser cannot build the ZIP itself.');
    setNote(partsNote(files, manifest, selected));
    setActions([{ label: 'Close', onClick: () => (panel.hidden = true) }]);
  }

  return {
    downloadAll: () => start(null),
    downloadSelected: () => start(getSelectedKeys()),
  };
}
