(function(){
  const dropzone = document.getElementById('od-dropzone');
  const uploadForm = document.getElementById('od-upload-form');
  const fileInput = document.getElementById('od-file-input');
  const shareBtn = document.getElementById('od-share-btn');
  function getPreviewEls(){
    return {
      modal: document.getElementById('preview-modal'),
      image: document.getElementById('preview-image'),
      video: document.getElementById('preview-video')
    };
  }

  function currentPrefix(){
    const el = document.querySelector('input[name="prefix"]');
    return el ? el.value : '';
  }

  function uploadUi(){
    const z = document.getElementById('od-upload-progress');
    return {
      progressEl: z,
      barEl: z && z.querySelector('.bar'),
      detailEl: z && z.querySelector('.detail'),
      lockEls: [fileInput, uploadForm && uploadForm.querySelector('button[type="submit"]'), document.getElementById('od-make-previews')]
    };
  }

  // Direct-to-storage upload (large files, videos + previews). Falls back to the plain multer form if the
  // module cannot be loaded.
  function uploadFiles(files){
    if (!files || !files.length) return;
    const list = Array.from(files);
    import('/public/upload-flow.js').then(flow => {
      const run = flow.runUploads({ base: '/admin/uploads', prefix: currentPrefix(), files: list, ui: uploadUi() });
      if (fileInput) fileInput.value = ''; // queued: picking more files adds them to the running upload
      return run;
    }).catch(() => {
      if (uploadForm && fileInput && fileInput.files && fileInput.files.length) uploadForm.submit();
      else alert('Could not start the upload — please refresh and try again.');
    });
  }

  async function signedUrl(key){
    const r = await fetch(`/admin/sign?key=${encodeURIComponent(key)}`, { credentials: 'same-origin' });
    if (!r.ok) throw new Error('Could not sign link');
    const j = await r.json();
    return j.url;
  }

  function makePreviews(videos){
    if (!videos || !videos.length) return;
    import('/public/upload-flow.js').then(flow => {
      return flow.runPreviewJobs({ base: '/admin/uploads', prefix: currentPrefix(), videos, getUrl: signedUrl, ui: uploadUi() });
    }).catch(() => alert('Could not start preview creation — please refresh and try again.'));
  }

  document.querySelectorAll('.od-make-preview').forEach(btn => {
    btn.addEventListener('click', () => {
      makePreviews([{ key: btn.getAttribute('data-key'), size: Number(btn.getAttribute('data-size')) || 0, name: btn.getAttribute('data-name') }]);
    });
  });
  const makeAllBtn = document.getElementById('od-make-previews');
  if (makeAllBtn) {
    makeAllBtn.addEventListener('click', () => {
      let videos = [];
      try { videos = JSON.parse(makeAllBtn.getAttribute('data-videos') || '[]'); } catch(_) {}
      makePreviews(videos);
    });
  }

  if (dropzone) {
    ['dragenter','dragover'].forEach(evt => dropzone.addEventListener(evt, e => {
      e.preventDefault(); e.stopPropagation();
      dropzone.classList.add('dragover');
    }));
    ['dragleave','drop'].forEach(evt => dropzone.addEventListener(evt, e => {
      e.preventDefault(); e.stopPropagation();
      dropzone.classList.remove('dragover');
    }));
    dropzone.addEventListener('drop', e => {
      const dt = e.dataTransfer;
      const files = dt && dt.files ? dt.files : [];
      uploadFiles(files);
    });
  }

  if (fileInput && uploadForm) {
    uploadForm.addEventListener('submit', (e) => {
      e.preventDefault();
      if (!fileInput.files || !fileInput.files.length) return;
      uploadFiles(fileInput.files);
    });
    fileInput.addEventListener('change', () => {
      if (!fileInput.files || !fileInput.files.length) return;
      uploadFiles(fileInput.files);
    });
  }

  function createShare(folderKey){
    const password = prompt('Optional password for this share (leave blank for none):');
    const editable = confirm('Allow people with the link to upload photos to this folder?');
    fetch('/admin/share/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderKey, password, editable })
    }).then(r => r.json()).then(data => {
      if (data && data.url) {
        const full = `${window.location.origin}${data.url}`;
        // robust clipboard fallback
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(full).then(()=>{
            alert(`Share created and copied to clipboard:\n${full}`);
          }).catch(() => {
            const ta = document.createElement('textarea');
            ta.value = full; document.body.appendChild(ta); ta.select();
            try { document.execCommand('copy'); alert(`Share created and copied to clipboard:\n${full}`); }
            catch(_) { alert(`Share created:\n${full}`); }
            finally { document.body.removeChild(ta); }
          });
        } else {
          const ta = document.createElement('textarea');
          ta.value = full; document.body.appendChild(ta); ta.select();
          try { document.execCommand('copy'); alert(`Share created and copied to clipboard:\n${full}`); }
          catch(_) { alert(`Share created:\n${full}`); }
          finally { document.body.removeChild(ta); }
        }
      } else {
        alert('Failed to create share');
      }
    }).catch(() => alert('Failed to create share'));
  }

  if (shareBtn) {
    shareBtn.addEventListener('click', () => {
      const folder = shareBtn.getAttribute('data-folder') || '';
      createShare(folder);
    });
  }

  document.querySelectorAll('.od-share').forEach(btn => {
    btn.addEventListener('click', () => {
      const folder = btn.getAttribute('data-folder');
      createShare(folder);
    });
  });

  // Folder modules (e.g. collage): POST to the generic endpoint, show the result.
  document.querySelectorAll('.od-folder-module').forEach(btn => {
    btn.addEventListener('click', () => {
      const moduleId = btn.getAttribute('data-module');
      const folder = btn.getAttribute('data-folder') || currentPrefix();
      const label = (btn.textContent || 'this action').trim();
      if (!confirm(`Run "${label}" on this folder?`)) return;
      const original = btn.textContent;
      btn.disabled = true;
      btn.textContent = 'Working…';
      fetch('/admin/folder/module', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prefix: folder, moduleId })
      }).then(async r => {
        let data = {};
        try { data = await r.json(); } catch(_) {}
        if (r.ok && data && data.ok) {
          alert(data.message || 'Done.');
          window.location.reload();
        } else {
          alert((data && data.error) ? data.error : ('Failed (' + r.status + ')'));
          btn.disabled = false;
          btn.textContent = original;
        }
      }).catch(() => {
        alert('Network error — the operation may not have completed.');
        btn.disabled = false;
        btn.textContent = original;
      });
    });
  });

  // Preview modal
  function resetZoom(modal){
    if (!modal) return;
    modal.classList.remove('zoomed');
    const zim = document.getElementById('preview-image');
    if (zim) zim.style.width = '';
    modal.scrollTop = 0;
    modal.scrollLeft = 0;
  }
  function unloadVideo(v){
    if (!v) return;
    try { v.pause(); } catch(_) {}
    v.removeAttribute('src');
    v.load(); // drops the connection so it stops using bandwidth
  }
  function openPreview(url, isVideo){
    if (!url) return;
    const els = getPreviewEls();
    if (!els.modal || !els.image) return;
    resetZoom(els.modal); // always open fitted-to-screen, not left in a prior zoom state
    if (isVideo && els.video) {
      els.image.hidden = true;
      els.image.removeAttribute('src');
      els.video.hidden = false;
      els.video.src = url;
      const p = els.video.play();
      if (p && p.catch) p.catch(() => {});
    } else {
      unloadVideo(els.video);
      if (els.video) els.video.hidden = true;
      els.image.hidden = false;
      els.image.src = url;
    }
    els.modal.hidden = false;
    document.body.style.overflow = 'hidden';
  }
  function closePreview(){
    const els = getPreviewEls();
    if (!els.modal || !els.image) return;
    els.modal.hidden = true;
    resetZoom(els.modal);
    els.image.src = '';
    unloadVideo(els.video);
    if (els.video) els.video.hidden = true;
    document.body.style.overflow = '';
  }
  // Toggle between fit-to-screen and full resolution, centering on the clicked point.
  function toggleZoom(e){
    const els = getPreviewEls();
    if (!els.modal || !els.image) return;
    if (els.modal.classList.contains('zoomed')) { resetZoom(els.modal); return; }
    const rect = els.image.getBoundingClientRect(); // fitted size/position at click time
    const fx = rect.width ? (e.clientX - rect.left) / rect.width : 0.5;
    const fy = rect.height ? (e.clientY - rect.top) / rect.height : 0.5;
    els.modal.classList.add('zoomed');
    // A low-resolution photo is already at (or above) natural size when fitted: zoom to twice that instead.
    const im = els.image;
    if (im.naturalWidth && im.naturalWidth < rect.width * 1.5) im.style.width = Math.round(rect.width * 2) + 'px';
    requestAnimationFrame(() => {
      const full = els.image.getBoundingClientRect(); // natural size now
      els.modal.scrollLeft = Math.max(0, fx * full.width - els.modal.clientWidth / 2);
      els.modal.scrollTop = Math.max(0, fy * full.height - els.modal.clientHeight / 2);
    });
  }
  document.querySelectorAll('.od-preview').forEach(btn => {
    btn.addEventListener('click', async () => {
      let url = btn.getAttribute('data-url');
      if (!url) {
        const key = btn.closest('.od-row').getAttribute('data-key');
        try {
          const r = await fetch(`/admin/sign?key=${encodeURIComponent(key)}`);
          const j = await r.json();
          url = j.url;
          btn.setAttribute('data-url', url);
        } catch(_) {}
      }
      openPreview(url, btn.getAttribute('data-video') === '1');
    });
  });
  (function(){
    const els = getPreviewEls();
    if (!els.modal) return;
    els.modal.querySelector('.modal-close').addEventListener('click', closePreview);
    els.modal.querySelector('.modal-backdrop').addEventListener('click', closePreview);
    els.modal.querySelector('img')?.addEventListener('click', (e) => { e.stopPropagation(); toggleZoom(e); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !els.modal.hidden) closePreview(); });
  })();

  // Confirm before delete
  document.querySelectorAll('form[action="/admin/delete"], form[action="/admin/folder/delete"]').forEach(form => {
    form.addEventListener('submit', (e) => {
      const isFolder = form.action.endsWith('/admin/folder/delete');
      const ok = confirm(isFolder ? 'Delete this folder and all contents?' : 'Delete this file?');
      if (!ok) e.preventDefault();
    });
  });
})();


