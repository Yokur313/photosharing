// Streams a ZIP that the page builds in memory-sized chunks to the browser's own download manager.
// Used where the File System Access API is missing (Android Chrome, Firefox, Safari on macOS).
//
// Protocol (page ⇄ worker over a MessagePort, pull-based so nothing piles up in memory):
//   page → sw  (postMessage)   { type: 'register', id, filename, size } + port
//   sw   → page (port)         { type: 'ready' }
//   page navigates a hidden iframe to  <scope>/<id>/<filename>
//   sw   → page (port)         { type: 'pull' }              whenever the download wants more bytes
//   page → sw  (port)         { type: 'chunk', value } | { type: 'done' } | { type: 'error', message }
//   sw   → page (port)         { type: 'cancel' }            if the user cancels the download
const pending = new Map();

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'ping') return;
  if (data.type !== 'register' || !event.ports[0]) return;
  const port = event.ports[0];
  pending.set(String(data.id), { port, filename: String(data.filename || 'download.zip'), size: data.size });
  // Forget registrations nobody downloads (e.g. the iframe never loaded).
  setTimeout(() => {
    const p = pending.get(String(data.id));
    if (p && p.port === port && !p.started) pending.delete(String(data.id));
  }, 60000);
  port.postMessage({ type: 'ready' });
});

function contentDisposition(filename) {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return 'attachment; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(filename);
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  const scope = new URL(self.registration.scope);
  if (!url.pathname.startsWith(scope.pathname)) return;
  const id = url.pathname.slice(scope.pathname.length).split('/')[0];
  const entry = pending.get(id);
  if (!entry) {
    event.respondWith(new Response('This download link has expired. Start the download again from the share page.', { status: 404 }));
    return;
  }
  entry.started = true;
  pending.delete(id);
  const { port, filename, size } = entry;
  let waiting = null;
  port.onmessage = (e) => {
    const w = waiting;
    waiting = null;
    if (w) w(e.data || {});
  };
  const stream = new ReadableStream(
    {
      pull(controller) {
        return new Promise((resolve) => {
          waiting = (msg) => {
            if (msg.type === 'chunk') controller.enqueue(new Uint8Array(msg.value));
            else if (msg.type === 'done') controller.close();
            else controller.error(new Error(msg.message || 'Download failed'));
            resolve();
          };
          port.postMessage({ type: 'pull' });
        });
      },
      cancel() {
        port.postMessage({ type: 'cancel' });
      },
    },
    { highWaterMark: 4 }
  );
  const headers = {
    'Content-Type': 'application/zip',
    'Content-Disposition': contentDisposition(filename),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (typeof size === 'number' && size > 0) headers['Content-Length'] = String(size);
  event.respondWith(new Response(stream, { headers }));
});
