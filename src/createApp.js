import path from 'path';
import { createRequire } from 'module';
import express from 'express';
import session from 'express-session';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import multer from 'multer';
import expressLayouts from 'express-ejs-layouts';
import { corsOriginList } from './lib/corsOrigins.js';
import { sessionSecret, requireAdmin } from './middleware/auth.js';
import { authRoutes } from './routes/auth.js';
import { createAdminRouter } from './routes/admin.js';
import { apiRoutes } from './routes/api.js';
import { createUploadRouter, normalizeFolder } from './routes/uploads.js';
import { createPublicShareRouter, renderShareGallery } from './routes/publicShares.js';
import { getShareByIdAsync } from './shareStore.js';

const require = createRequire(import.meta.url);

function mediabunnyBundlePath() {
  // The package's exports map hides package.json, so locate its folder from the resolved entry point.
  let dir = path.join(process.cwd(), 'node_modules', 'mediabunny');
  try {
    const entry = require.resolve('mediabunny');
    const marker = `${path.sep}mediabunny${path.sep}`;
    const i = entry.lastIndexOf(marker);
    if (i !== -1) dir = entry.slice(0, i + marker.length - 1);
  } catch {
    /* fall back to ./node_modules */
  }
  return path.join(dir, 'dist', 'bundles', 'mediabunny.min.mjs');
}

function resolveAdminUploadFolder(req, res) {
  const folder = normalizeFolder(req.body && req.body.prefix);
  if (folder === null) {
    res.status(400).json({ error: 'invalid_prefix' });
    return null;
  }
  return { folder, allowOverwrite: true };
}

async function resolveGuestUploadFolder(req, res) {
  const share = await getShareByIdAsync(req.params.id);
  if (!share) {
    res.status(404).json({ error: 'not_found' });
    return null;
  }
  if (share.passwordHash && !req.session[`share:${share.id}:ok`]) {
    res.status(403).json({ error: 'password_required' });
    return null;
  }
  if (!share.editable) {
    res.status(403).json({ error: 'uploads_disabled' });
    return null;
  }
  const folder = normalizeFolder(share.folderKey);
  if (folder === null) {
    res.status(403).json({ error: 'uploads_disabled' });
    return null;
  }
  return { folder, allowOverwrite: false };
}
import { encodeShareId, decodeShareId } from './lib/shortId.js';

export function createApp() {
  const app = express();

  app.set('view engine', 'ejs');
  app.set('views', path.join(process.cwd(), 'src', 'views'));
  app.use(expressLayouts);
  app.set('layout', 'layout');
  app.locals.shortPath = (id) => {
    const code = encodeShareId(id);
    return code ? `/${code}` : `/s/${id}`;
  };
  app.get('/public/vendor/mediabunny.mjs', (req, res) => {
    res.set({ 'Content-Type': 'text/javascript', 'Cache-Control': 'public, max-age=604800' });
    res.sendFile(mediabunnyBundlePath(), (err) => {
      if (err && !res.headersSent) res.status(404).end();
    });
  });
  app.get('/public/vendor/client-zip.js', (req, res) => {
    res.set({ 'Content-Type': 'text/javascript', 'Cache-Control': 'public, max-age=604800' });
    res.sendFile(path.join(process.cwd(), 'node_modules', 'client-zip', 'index.js'), (err) => {
      if (err && !res.headersSent) res.status(404).end();
    });
  });
  app.use('/public', express.static(path.join(process.cwd(), 'public')));
  const viewerDir = path.join(process.cwd(), 'public', 'viewer');
  // Avoid 301 /viewer ↔ /viewer/ loops behind some proxies; serve index without redirects.
  app.get(['/viewer', '/viewer/'], (req, res) => {
    res.type('html');
    res.sendFile('index.html', { root: viewerDir, maxAge: 0 });
  });
  app.get('/viewer/share.html', (req, res) => {
    const id = (req.query.id || '').toString().trim();
    if (!id) {
      res.redirect(302, '/viewer/');
      return;
    }
    res.redirect(302, `/s/${encodeURIComponent(id)}`);
  });
  app.use(
    '/viewer',
    express.static(viewerDir, {
      index: false,
      extensions: ['html'],
    })
  );
  app.use(express.urlencoded({ extended: true }));
  // The upload API parses its own JSON (a 1 MB limit for large multipart part lists).
  const jsonParser = express.json();
  app.use((req, res, next) => (/^\/(admin|s\/[^/]+)\/uploads\//.test(req.path) ? next() : jsonParser(req, res, next)));
  app.use(cookieParser());

  app.use(
    cors({
      origin: corsOriginList(),
      credentials: false,
    })
  );

  app.use(
    session({
      secret: sessionSecret(),
      resave: false,
      saveUninitialized: false,
    })
  );

  const upload = multer({ storage: multer.memoryStorage() });

  app.get('/healthz', (req, res) => {
    res.json({ ok: true });
  });

  app.use(authRoutes);
  app.use('/admin/uploads', requireAdmin, createUploadRouter({ resolveFolder: resolveAdminUploadFolder }));
  app.use('/s/:id/uploads', createUploadRouter({ resolveFolder: resolveGuestUploadFolder }));
  app.use('/admin', createAdminRouter(upload));
  app.use('/api', apiRoutes);
  app.use('/s', createPublicShareRouter(upload));

  // Short alias for /s/:id (22-char base64url of the same UUID). Existing /s/<uuid> links are untouched.
  app.get('/:code([A-Za-z0-9_-]{22})', async (req, res, next) => {
    try {
      const id = decodeShareId(req.params.code);
      if (!id) return next();
      const share = await getShareByIdAsync(id);
      if (!share) return res.status(404).send('Share not found');
      return renderShareGallery(req, res, share);
    } catch (e) {
      return next(e);
    }
  });

  return app;
}
