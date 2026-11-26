# FixFrame VR – backend (API)

The server behind FixFrame VR. It stores the step videos filmed with a phone, turns them into web-ready video with ffmpeg, recognises 360° clips, builds a single MP4 of a whole guide with the markers burned in, and records visits, drop-off and "did this fix it?" answers.

The **Studio** (where your team creates guides) and the **customer viewer** (what customers open from the QR code) are in the separate frontend repository, **fixframe-vr-frontend**. They call this API.

```
fixframe-vr-frontend  ──HTTPS (JSON, token)──►  fixframe-vr-backend  ──►  data/ (SQLite + videos)
  studio.html  viewer.html                            index.js  ffmpeg
```

## Run it

Needs **Node.js 22.13+** (it uses the built-in `node:sqlite`) and **ffmpeg 5.1+** with libass. There are **no npm packages** to install.

```bash
npm start            # API on http://localhost:8080
npm run seed         # optional: demo guide with generated clips; creates admin@example.com / demo-pass-123
npm run check        # smoke test on a temporary data folder
```

Then start the frontend (`node dev-server.js` in the frontend repo, port 5173) and open `http://localhost:5173/studio.html`. The first account you create becomes the admin.

## Settings (environment variables)

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `8080` | HTTP port |
| `PUBLIC_URL` | from request | This API's public address, e.g. `https://api.fixframe.example.com`. Used in media URLs. |
| `VIEWER_URL` | `http://localhost:5173/viewer.html?g={slug}` | Where customers open a guide (the frontend's viewer). `{slug}` is replaced. This is what the QR codes contain. |
| `STUDIO_URL` | derived from `VIEWER_URL` | The API's root address redirects here |
| `CORS_ORIGINS` | `*` | Comma-separated frontend origins allowed to call the API, e.g. `https://fixframe.example.com` |
| `DATA_DIR` | `./data` | Database (`fixframe.db`), original uploads, processed media |
| `BRAND_NAME` | `FixFrame VR` | Shown in the viewer, labels and video export |
| `SUPPORT_CONTACT` | – | Phone or email shown to customers when a guide did not help |
| `MAX_UPLOAD_MB` | `2048` | Largest upload |
| `MAX_FLAT_SIZE` / `MAX_360_WIDTH` | `1920` / `3840` | Output size of normal / 360° videos |
| `VIDEO_CRF` / `VIDEO_PRESET` | `23` / `veryfast` | x264 quality / speed |
| `JOB_CONCURRENCY` | `1` | Parallel ffmpeg jobs |
| `FFMPEG_PATH` / `FFPROBE_PATH` | `ffmpeg` / `ffprobe` | Custom ffmpeg location |

Examples with GitHub Pages for the frontend:

```bash
VIEWER_URL='https://<your-user>.github.io/fixframe-vr-frontend/viewer.html?g={slug}'
CORS_ORIGINS='https://<your-user>.github.io'
```

## Deploy

**Docker + Caddy (automatic HTTPS):** set your domains in `docker-compose.yml` and `Caddyfile`, point DNS at the server, then:

```bash
docker compose up -d
docker compose exec api node --disable-warning=ExperimentalWarning create-user.js you@company.com 'a-long-password' "Your Name" --admin
```

All data is in the `data` volume. Back it up.

**Without Docker:** any Linux server with Node 22.13+ and ffmpeg, `npm start` behind nginx/Caddy doing HTTPS. Raise the proxy's upload limit, e.g. `client_max_body_size 2g;` in nginx. HTTPS is required in production: phones only allow the camera, motion sensors and VR on secure pages, and an `https://` frontend cannot call an `http://` API.

**GitHub Actions (optional):** `github-ci.yml` runs a syntax check and `npm run check` on every push. GitHub only runs workflow files from the `.github/workflows/` folder, so to use it, create that folder in the repo and move the file there.

## How sign-in works

`POST /api/auth/login` returns a token. The Studio sends it as `Authorization: Bearer <token>`. Tokens are used instead of cookies because the frontend and the API are on different domains, where browsers increasingly block cookies. Sessions last 30 days and are stored hashed in SQLite. Sign-in attempts are rate-limited per IP address.

## API

Studio endpoints need `Authorization: Bearer <token>`.

- `GET /api/auth/state`, `POST /api/auth/setup|login|logout|password`
- `GET|POST /api/guides`, `GET|PATCH|DELETE /api/guides/:id`, `POST /api/guides/:id/publish|unpublish|steps|reorder|export`, `GET /api/guides/:id/stats`
- `PATCH|DELETE /api/steps/:id`, `PUT /api/steps/:id/media?name=clip.mp4` (raw file body), `DELETE /api/steps/:id/media`
- `GET|PATCH /api/media/:id` (processing status / switch 360°)
- `GET /api/feedback`, `PATCH /api/feedback/:id`, `GET|POST|DELETE /api/users`
- Public, no sign-in: `GET /api/public/guides/:slug` (published guides; drafts with `?preview=1` + token), `POST /api/public/guides/:slug/events|feedback`
- `GET /media/<file>`: processed videos and posters, with byte ranges, cached forever (names change on every re-process)
- `GET /g/<slug>`: short link that redirects to the viewer (`VIEWER_URL`)

## Files

All files sit in one folder, with no subfolders. The app creates `data/` (database and videos) when it first runs.

```
index.js          start here: routes, CORS, media files
db.js             SQLite schema (users, sessions, guides, steps, media, jobs, events, feedback)
auth.js           scrypt passwords, bearer-token sessions, sign-in rate limit
util.js           HTTP helpers
media.js          ffprobe / ffmpeg: probe, web MP4, posters, photos, 360° detection
jobs.js           persistent job queue (survives restarts)
exporter.js       whole-guide MP4: title and step cards, lower thirds, markers as libass vector drawings
annotations.js    marker model (same file as in the frontend; keep them identical)
seed-demo.js      demo guide          create-user.js   add an account          check.js   smoke test
*.ttf, OFL-*.txt  Anton + Fira Sans fonts for the video export (SIL Open Font License)
github-ci.yml     optional GitHub Actions workflow (see above)
```
