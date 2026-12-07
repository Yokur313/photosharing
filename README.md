# Photo Storage App

A simple admin-only photo manager on Scaleway Object Storage with public share links (optionally password-protected).

## Requirements

- Node.js 20+ (matches Docker image)
- A Scaleway Object Storage bucket

## Configure

Create a `.env` file in the project root with your bucket and credentials (see `deploy.md` for production naming). Example:

```
PORT=3000
SESSION_SECRET=your-random-secret

S3_ENDPOINT=https://YOUR_BUCKET.s3.fr-par.scw.cloud
S3_REGION=fr-par
S3_BUCKET=YOUR_BUCKET
S3_ACCESS_KEY_ID=YOUR_ACCESS_KEY_ID
S3_SECRET_ACCESS_KEY=YOUR_SECRET

ADMIN_PASSWORD=choose-strong-password
```

Optional: `SHARES_S3_BUCKET` to store share metadata in Object Storage (one JSON object per share). Optional: `SHARES_S3_PREFIX` to override the default `__app_metadata__/shares/` prefix.

## Install and run

```bash
npm install
npm run dev
```

Visit `http://localhost:3000` and sign in with the admin password.

## Scripts

- `npm run dev` — development server with reload
- `npm run lint` — ESLint on `src/`, `test/` and `scripts/`
- `npm run setup-bucket -- https://your-app-origin` — one-time bucket CORS + lifecycle setup (see Video support)
- `npm test` — smoke tests (`node --test`)

## Features

- Upload, delete, move files; create/delete folders
- Share links for a folder (optional password; optional guest uploads)
- Public gallery (EJS) and a static viewer at **`/viewer/`** on the same host
- Presigned object URLs (default expiry one hour)
- Video upload and playback (see below)
- Whole-folder downloads straight from the bucket (see below)

## Video support

Videos (mov, mp4, m4v, webm, 3gp, mkv, avi, mts, m2ts) upload **directly from the browser to the bucket** with presigned URLs (single PUT up to 32 MiB, multipart above), so the container never buffers them. The original is stored untouched; the browser also creates a small H.264/AAC web copy and a poster image (with mediabunny, served from `/public/vendor/mediabunny.mjs`) and uploads them to a hidden `<folder>/.derived/` folder. Galleries play the web copy when present and offer the original as a download. There is no server-side transcoding and no extra cloud service.

- `.derived/` and `.thumbnails/` are hidden from listings and zips; deleting or moving a video in the admin also deletes or moves its derived files.
- Upload API: `POST /admin/uploads/{init,parts,complete,abort}` (admin) and `POST /s/:id/uploads/...` (guests on editable shares). The classic multipart-form `/admin/upload` and `/s/:id/upload` remain as no-JavaScript fallbacks.
- **One-time setup:** direct uploads need bucket CORS. Run `npm run setup-bucket -- https://your-app-origin` (`--dry-run` to preview). It merges a CORS rule and an "abort incomplete multipart uploads after 1 day" lifecycle rule into the existing bucket configuration without removing other rules. With no arguments it uses `CORS_ORIGINS` or `PUBLIC_BASE_URL`.
- `MAX_UPLOAD_BYTES` caps one original upload (default 50 GiB = 53687091200).

## Folder downloads

"Download all" and "Download selected" on a share page fetch the files **directly from the bucket** in the browser (six at a time, retrying and resuming each file with HTTP Range), so the container never streams the bytes and the platform's request timeout doesn't apply. The page gets the file list, sizes and presigned URLs from `GET /s/:id/manifest` and shows total size, speed and time left.

- **Desktop Chrome/Edge:** save as one ZIP (built in the browser with [client-zip](https://github.com/Touffy/client-zip), stored, not compressed) or into a folder; the folder option skips files already saved, so it can carry on after an interruption.
- **Android Chrome, Firefox, Safari on macOS:** the ZIP streams into the browser's download manager through a service worker (`public/download-sw.js`), with its exact size announced.
- **iPhone/iPad:** files are saved to Photos in batches of up to 20 through the share sheet; files over 400 MB are listed to open individually.
- **Fallback:** `GET /s/:id/download.zip` still builds a ZIP on the server, one file at a time. Anything over `SERVER_ZIP_MAX_BYTES` (default 1 GiB) is only served in parts (`?part=1…N`), and the page lists those links when a browser can't build the ZIP itself.
- Needs the same bucket CORS rule as video uploads (`npm run setup-bucket`).

## Share storage

- **Local (default):** `data/shares/<id>.json` (a legacy `data/shares.json` is migrated once to this layout).
- **S3:** set `SHARES_S3_BUCKET`; shares live as separate objects under `SHARES_S3_PREFIX` (default `__app_metadata__/shares/`). A legacy single `shares.json` in that bucket is migrated automatically.

Application metadata keys are hidden from the admin object browser where possible.
