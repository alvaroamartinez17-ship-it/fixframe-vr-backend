// FixFrame VR API: Studio API, public viewer API, media files. Zero npm dependencies.
// The Studio and the customer viewer live in the separate frontend repository and call this API.
// Run: node --disable-warning=ExperimentalWarning index.js
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, tx } from './db.js';
import { sendJson, readJson, streamToFile, serveFile, safeJoin, randomId, nowIso, HttpError, clampStr, num } from './util.js';
import {
  currentUser, createSession, destroySession, verifyPassword, createUser, hashPassword,
  checkLoginRate, noteLoginFailure, clearLoginFailures,
} from './auth.js';
import { JobQueue } from './jobs.js';
import { checkFfmpeg, removeFiles } from './media.js';
import { sanitize as sanitizeAnnotations } from './annotations.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
const DIRS = {
  data: DATA,
  uploads: path.join(DATA, 'uploads'),
  media: path.join(DATA, 'media'),
  tmp: path.join(DATA, 'tmp'),
  fonts: ROOT,
};
for (const d of [DIRS.data, DIRS.uploads, DIRS.media, DIRS.tmp]) fs.mkdirSync(d, { recursive: true });

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
// This API's public address (used for media URLs). Derived from the request if not set.
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
// Where customers open a guide (the frontend's viewer). {slug} is replaced. Used for QR codes and links.
const VIEWER_URL = process.env.VIEWER_URL || 'http://localhost:5173/viewer.html?g={slug}';
// Where the Studio lives (the frontend). The API's root address redirects there.
const STUDIO_URL = process.env.STUDIO_URL || new URL('studio.html', VIEWER_URL.replace('{slug}', 'x')).href;
// Which frontend origins may call the API. '*' is fine because sign-in uses tokens, not cookies.
const CORS_ORIGINS = (process.env.CORS_ORIGINS || '*').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean);
const BRAND = process.env.BRAND_NAME || 'FixFrame VR';
const SUPPORT_CONTACT = process.env.SUPPORT_CONTACT || '';
const MAX_UPLOAD = Number(process.env.MAX_UPLOAD_MB || 2048) * 1048576;

const db = openDb(path.join(DATA, 'fixframe.db'));
const queue = new JobQueue({ db, dirs: DIRS, concurrency: Number(process.env.JOB_CONCURRENCY || 1), brand: BRAND });

// ---------- serialisation ----------
function baseUrl(req) {
  if (PUBLIC_URL) return PUBLIC_URL;
  const proto = (req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http')).split(',')[0].trim();
  const host = (req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`).split(',')[0].trim();
  return `${proto}://${host}`;
}
const viewerUrl = (slug) => VIEWER_URL.replace('{slug}', encodeURIComponent(slug));

function mediaJson(m, req) {
  if (!m) return null;
  const base = baseUrl(req);
  return {
    id: m.id,
    kind: m.kind,
    status: m.status,
    progress: m.progress,
    error: m.error,
    projection: m.projection === 'auto' ? m.projection_auto : m.projection,
    width: m.width,
    height: m.height,
    duration: m.duration,
    hasAudio: !!m.has_audio,
    size: m.size,
    name: m.original_name,
    url: m.status === 'ready' && m.file ? `${base}/media/${m.file}` : null,
    poster: m.status === 'ready' && m.poster ? `${base}/media/${m.poster}` : null,
    updatedAt: m.updated_at,
  };
}
const getMedia = (id) => (id ? db.prepare('SELECT * FROM media WHERE id = ?').get(id) : null);

function stepJson(s, req) {
  return {
    id: s.id,
    position: s.position,
    title: s.title,
    body: s.body,
    warning: s.warning,
    trimStart: s.trim_start,
    trimEnd: s.trim_end,
    imageSeconds: s.image_seconds,
    viewYaw: s.view_yaw,
    viewPitch: s.view_pitch,
    annotations: safeParse(s.annotations, []),
    media: mediaJson(getMedia(s.media_id), req),
  };
}
const safeParse = (s, d) => {
  try {
    return JSON.parse(s);
  } catch {
    return d;
  }
};

function guideJson(g, req, { withSteps = true } = {}) {
  const steps = withSteps ? db.prepare('SELECT * FROM steps WHERE guide_id = ? ORDER BY position').all(g.id).map((s) => stepJson(s, req)) : undefined;
  return {
    id: g.id,
    slug: g.slug,
    title: g.title,
    machine: g.machine,
    description: g.description,
    safety: g.safety,
    tools: safeParse(g.tools, []),
    estMinutes: g.est_minutes,
    language: g.language,
    status: g.status,
    createdAt: g.created_at,
    updatedAt: g.updated_at,
    publishedAt: g.published_at,
    publicUrl: viewerUrl(g.slug),
    export: mediaJson(getMedia(g.export_media_id), req),
    steps,
  };
}

function getGuide(id) {
  const g = db.prepare('SELECT * FROM guides WHERE id = ?').get(id);
  if (!g) throw new HttpError(404, 'Guide not found');
  return g;
}
function getStep(id) {
  const s = db.prepare('SELECT * FROM steps WHERE id = ?').get(id);
  if (!s) throw new HttpError(404, 'Step not found');
  return s;
}
const touchGuide = (id) => db.prepare('UPDATE guides SET updated_at = ? WHERE id = ?').run(nowIso(), id);

/** Delete a media row and its files unless another step still uses it. */
function dropMedia(mediaId) {
  if (!mediaId) return;
  const inUse = db.prepare('SELECT COUNT(*) AS c FROM steps WHERE media_id = ?').get(mediaId).c;
  if (inUse > 0) return;
  const m = getMedia(mediaId);
  if (!m) return;
  removeFiles(DIRS.media, m.file, m.poster);
  removeFiles(DIRS.uploads, m.original_file);
  db.prepare('DELETE FROM media WHERE id = ?').run(mediaId);
}

function insertStep(guideId, position, fields = {}) {
  const id = randomId(12);
  db.prepare('UPDATE steps SET position = position + 1 WHERE guide_id = ? AND position >= ?').run(guideId, position);
  db.prepare('INSERT INTO steps (id, guide_id, position, title, body, warning, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    id, guideId, position, fields.title || '', fields.body || '', fields.warning || '', nowIso(), nowIso(),
  );
  return id;
}

function renumber(guideId) {
  const ids = db.prepare('SELECT id FROM steps WHERE guide_id = ? ORDER BY position, created_at').all(guideId);
  ids.forEach((r, i) => db.prepare('UPDATE steps SET position = ? WHERE id = ?').run(i, r.id));
}

// ---------- routing ----------
const routes = [];
const route = (method, pattern, handler) => routes.push({ method, pattern, handler });

function requireUser(req) {
  const user = currentUser(db, req);
  if (!user) throw new HttpError(401, 'Sign in to continue');
  return user;
}
function requireAdmin(req) {
  const user = requireUser(req);
  if (user.role !== 'admin') throw new HttpError(403, 'Only admins can do this');
  return user;
}

// --- auth
route('GET', /^\/api\/auth\/state$/, async (req, res) => {
  const needsSetup = db.prepare('SELECT COUNT(*) AS c FROM users').get().c === 0;
  sendJson(res, 200, { needsSetup, user: currentUser(db, req), brand: BRAND, ffmpeg: !!ffmpegVersion });
});

route('POST', /^\/api\/auth\/setup$/, async (req, res) => {
  const body = await readJson(req);
  if (db.prepare('SELECT COUNT(*) AS c FROM users').get().c > 0) throw new HttpError(409, 'Setup is already done. Sign in instead.');
  const user = createUser(db, { ...body, role: 'admin' });
  const s = createSession(db, user.id);
  sendJson(res, 200, { user, token: s.token, expires: s.expires });
});

route('POST', /^\/api\/auth\/login$/, async (req, res) => {
  const ip = req.socket.remoteAddress || '';
  checkLoginRate(ip);
  const { email, password } = await readJson(req);
  const row = db.prepare('SELECT * FROM users WHERE email = ?').get(String(email || '').trim().toLowerCase());
  if (!row || !verifyPassword(String(password || ''), row.password_hash)) {
    noteLoginFailure(ip);
    throw new HttpError(401, 'Email or password is wrong');
  }
  clearLoginFailures(ip);
  const s = createSession(db, row.id);
  sendJson(res, 200, { user: { id: row.id, email: row.email, name: row.name, role: row.role }, token: s.token, expires: s.expires });
});

route('POST', /^\/api\/auth\/logout$/, async (req, res) => {
  destroySession(db, req);
  sendJson(res, 200, { ok: true });
});

route('POST', /^\/api\/auth\/password$/, async (req, res) => {
  const me = requireUser(req);
  const { current, next } = await readJson(req);
  const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(me.id);
  if (!verifyPassword(String(current || ''), row.password_hash)) throw new HttpError(400, 'Your current password is wrong');
  if (String(next || '').length < 8) throw new HttpError(400, 'Use a new password with at least 8 characters');
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(String(next)), me.id);
  sendJson(res, 200, { ok: true });
});

// --- users (team)
route('GET', /^\/api\/users$/, async (req, res) => {
  requireUser(req);
  sendJson(res, 200, { users: db.prepare('SELECT id, email, name, role, created_at AS createdAt FROM users ORDER BY created_at').all() });
});
route('POST', /^\/api\/users$/, async (req, res) => {
  requireAdmin(req);
  const body = await readJson(req);
  const user = createUser(db, { ...body, role: body.role === 'admin' ? 'admin' : 'editor' });
  sendJson(res, 201, { user });
});
route('DELETE', /^\/api\/users\/([\w-]+)$/, async (req, res, [id]) => {
  const me = requireAdmin(req);
  if (id === me.id) throw new HttpError(400, 'You cannot remove your own account');
  db.prepare('DELETE FROM users WHERE id = ?').run(id);
  sendJson(res, 200, { ok: true });
});

// --- guides
route('GET', /^\/api\/guides$/, async (req, res) => {
  requireUser(req);
  const rows = db.prepare('SELECT * FROM guides ORDER BY updated_at DESC').all();
  const guides = rows.map((g) => {
    const steps = db.prepare('SELECT media_id FROM steps WHERE guide_id = ? ORDER BY position').all(g.id);
    let cover = null;
    for (const s of steps) {
      const m = getMedia(s.media_id);
      if (m?.status === 'ready' && m.poster) {
        cover = `${baseUrl(req)}/media/${m.poster}`;
        break;
      }
    }
    const opens = db.prepare("SELECT COUNT(DISTINCT session_id) AS c FROM events WHERE guide_id = ? AND type = 'open'").get(g.id).c;
    const openRequests = db.prepare("SELECT COUNT(*) AS c FROM feedback WHERE guide_id = ? AND solved = 0 AND status = 'open'").get(g.id).c;
    return { ...guideJson(g, req, { withSteps: false }), stepCount: steps.length, cover, opens, openRequests };
  });
  sendJson(res, 200, { guides });
});

route('POST', /^\/api\/guides$/, async (req, res) => {
  const user = requireUser(req);
  const body = await readJson(req);
  const id = randomId(12);
  let slug = randomId(10);
  while (db.prepare('SELECT 1 FROM guides WHERE slug = ?').get(slug)) slug = randomId(10);
  tx(db, () => {
    db.prepare('INSERT INTO guides (id, slug, title, machine, language, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      id, slug, clampStr(body.title, 160) || 'Untitled guide', clampStr(body.machine, 160), body.language === 'de' ? 'de' : 'en', user.id, nowIso(), nowIso(),
    );
    insertStep(id, 0);
  });
  sendJson(res, 201, { guide: guideJson(getGuide(id), req) });
});

route('GET', /^\/api\/guides\/([\w-]+)$/, async (req, res, [id]) => {
  requireUser(req);
  sendJson(res, 200, { guide: guideJson(getGuide(id), req) });
});

route('PATCH', /^\/api\/guides\/([\w-]+)$/, async (req, res, [id]) => {
  requireUser(req);
  getGuide(id);
  const b = await readJson(req);
  const map = {
    title: (v) => clampStr(v, 160),
    machine: (v) => clampStr(v, 160),
    description: (v) => clampStr(v, 2000),
    safety: (v) => clampStr(v, 600),
    tools: (v) => JSON.stringify((Array.isArray(v) ? v : []).map((t) => clampStr(t, 80)).filter(Boolean).slice(0, 30)),
    estMinutes: (v) => (v === null || v === '' ? null : num(v, null, 1, 600)),
    language: (v) => (v === 'de' ? 'de' : 'en'),
  };
  const cols = { estMinutes: 'est_minutes' };
  for (const [k, fn] of Object.entries(map)) {
    if (k in b) db.prepare(`UPDATE guides SET ${cols[k] || k} = ? WHERE id = ?`).run(fn(b[k]), id);
  }
  touchGuide(id);
  sendJson(res, 200, { guide: guideJson(getGuide(id), req) });
});

route('DELETE', /^\/api\/guides\/([\w-]+)$/, async (req, res, [id]) => {
  requireUser(req);
  const g = getGuide(id);
  const mediaIds = db.prepare('SELECT media_id FROM steps WHERE guide_id = ? AND media_id IS NOT NULL').all(id).map((r) => r.media_id);
  db.prepare('UPDATE steps SET media_id = NULL WHERE guide_id = ?').run(id);
  for (const m of mediaIds) dropMedia(m);
  if (g.export_media_id) dropMedia(g.export_media_id);
  db.prepare('DELETE FROM guides WHERE id = ?').run(id);
  sendJson(res, 200, { ok: true });
});

route('POST', /^\/api\/guides\/([\w-]+)\/(publish|unpublish)$/, async (req, res, [id, action]) => {
  requireUser(req);
  getGuide(id);
  if (action === 'publish') {
    const count = db.prepare('SELECT COUNT(*) AS c FROM steps WHERE guide_id = ?').get(id).c;
    if (!count) throw new HttpError(400, 'Add at least one step before publishing');
    db.prepare("UPDATE guides SET status = 'published', published_at = ?, updated_at = ? WHERE id = ?").run(nowIso(), nowIso(), id);
  } else {
    db.prepare("UPDATE guides SET status = 'draft', updated_at = ? WHERE id = ?").run(nowIso(), id);
  }
  sendJson(res, 200, { guide: guideJson(getGuide(id), req) });
});

route('POST', /^\/api\/guides\/([\w-]+)\/steps$/, async (req, res, [id]) => {
  requireUser(req);
  getGuide(id);
  const b = await readJson(req);
  let position = db.prepare('SELECT COUNT(*) AS c FROM steps WHERE guide_id = ?').get(id).c;
  if (b.after) {
    const after = db.prepare('SELECT position FROM steps WHERE id = ? AND guide_id = ?').get(b.after, id);
    if (after) position = after.position + 1;
  }
  const stepId = tx(db, () => insertStep(id, position, { title: clampStr(b.title, 160) }));
  touchGuide(id);
  sendJson(res, 201, { step: stepJson(getStep(stepId), req), guide: guideJson(getGuide(id), req) });
});

route('POST', /^\/api\/guides\/([\w-]+)\/reorder$/, async (req, res, [id]) => {
  requireUser(req);
  getGuide(id);
  const { order } = await readJson(req);
  if (!Array.isArray(order)) throw new HttpError(400, 'order must be a list of step ids');
  tx(db, () => {
    order.forEach((sid, i) => db.prepare('UPDATE steps SET position = ? WHERE id = ? AND guide_id = ?').run(i, String(sid), id));
    renumber(id);
  });
  touchGuide(id);
  sendJson(res, 200, { guide: guideJson(getGuide(id), req) });
});

route('POST', /^\/api\/guides\/([\w-]+)\/export$/, async (req, res, [id]) => {
  requireUser(req);
  getGuide(id);
  if (!ffmpegVersion) throw new HttpError(503, 'ffmpeg is not installed on the server');
  const ready = db.prepare("SELECT COUNT(*) AS c FROM steps s JOIN media m ON m.id = s.media_id WHERE s.guide_id = ? AND m.status = 'ready'").get(id).c;
  if (!ready) throw new HttpError(400, 'Add at least one step with a processed video or picture first');
  const g = getGuide(id);
  if (g.export_media_id) db.prepare("UPDATE media SET status = 'processing', progress = 0, error = NULL WHERE id = ?").run(g.export_media_id);
  queue.enqueue('export', id);
  sendJson(res, 202, { guide: guideJson(getGuide(id), req) });
});

route('GET', /^\/api\/guides\/([\w-]+)\/stats$/, async (req, res, [id]) => {
  requireUser(req);
  const g = getGuide(id);
  const distinct = (type) => db.prepare('SELECT COUNT(DISTINCT session_id) AS c FROM events WHERE guide_id = ? AND type = ?').get(id, type).c;
  const stepCount = db.prepare('SELECT COUNT(*) AS c FROM steps WHERE guide_id = ?').get(id).c;
  const reach = new Array(stepCount).fill(0);
  for (const r of db.prepare("SELECT step_index AS i, COUNT(DISTINCT session_id) AS c FROM events WHERE guide_id = ? AND type = 'step' GROUP BY step_index").all(id)) {
    if (r.i >= 0 && r.i < stepCount) reach[r.i] = r.c;
  }
  const fb = { solved: 0, unsolved: 0 };
  for (const r of db.prepare('SELECT solved, COUNT(*) AS c FROM feedback WHERE guide_id = ? GROUP BY solved').all(id)) fb[r.solved ? 'solved' : 'unsolved'] = r.c;
  const since = new Date(Date.now() - 29 * 864e5).toISOString().slice(0, 10);
  const daily = db
    .prepare("SELECT substr(created_at, 1, 10) AS day, COUNT(DISTINCT session_id) AS c FROM events WHERE guide_id = ? AND type = 'open' AND created_at >= ? GROUP BY day ORDER BY day")
    .all(id, since);
  const recent = db
    .prepare('SELECT id, solved, comment, contact, last_step AS lastStep, steps_seen AS stepsSeen, status, created_at AS createdAt FROM feedback WHERE guide_id = ? ORDER BY created_at DESC LIMIT 50')
    .all(id);
  sendJson(res, 200, {
    title: g.title,
    opens: distinct('open'),
    starts: distinct('start'),
    finishes: distinct('finish'),
    vr: distinct('vr'),
    offline: distinct('offline'),
    reach,
    feedback: fb,
    daily,
    recent,
  });
});

// --- steps
route('PATCH', /^\/api\/steps\/([\w-]+)$/, async (req, res, [id]) => {
  requireUser(req);
  const s = getStep(id);
  const b = await readJson(req, 256 * 1024);
  const set = (col, val) => db.prepare(`UPDATE steps SET ${col} = ? WHERE id = ?`).run(val, id);
  if ('title' in b) set('title', clampStr(b.title, 160));
  if ('body' in b) set('body', clampStr(b.body, 4000));
  if ('warning' in b) set('warning', clampStr(b.warning, 400));
  if ('trimStart' in b) set('trim_start', b.trimStart === null ? null : num(b.trimStart, null, 0));
  if ('trimEnd' in b) set('trim_end', b.trimEnd === null ? null : num(b.trimEnd, null, 0));
  if ('imageSeconds' in b) set('image_seconds', num(b.imageSeconds, 6, 1, 120));
  if ('viewYaw' in b) set('view_yaw', num(b.viewYaw, 0, -180, 180));
  if ('viewPitch' in b) set('view_pitch', num(b.viewPitch, 0, -90, 90));
  if ('annotations' in b) set('annotations', JSON.stringify(sanitizeAnnotations(b.annotations)));
  db.prepare('UPDATE steps SET updated_at = ? WHERE id = ?').run(nowIso(), id);
  touchGuide(s.guide_id);
  sendJson(res, 200, { step: stepJson(getStep(id), req) });
});

route('DELETE', /^\/api\/steps\/([\w-]+)$/, async (req, res, [id]) => {
  requireUser(req);
  const s = getStep(id);
  tx(db, () => {
    db.prepare('DELETE FROM steps WHERE id = ?').run(id);
    renumber(s.guide_id);
  });
  dropMedia(s.media_id);
  touchGuide(s.guide_id);
  sendJson(res, 200, { guide: guideJson(getGuide(s.guide_id), req) });
});

route('PUT', /^\/api\/steps\/([\w-]+)\/media$/, async (req, res, [id], url) => {
  requireUser(req);
  const s = getStep(id);
  const name = clampStr(url.searchParams.get('name') || 'upload', 200);
  const type = String(req.headers['content-type'] || '').toLowerCase();
  const isImage = type.startsWith('image/') || /\.(jpe?g|png|webp|heic|heif|avif)$/i.test(name);
  const ext = path.extname(name).toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 8) || (isImage ? '.jpg' : type.includes('webm') ? '.webm' : '.mp4');
  const proj = url.searchParams.get('projection');
  const mediaId = randomId(14);
  const original = `${mediaId}${ext}`;
  const size = await streamToFile(req, path.join(DIRS.uploads, original), MAX_UPLOAD);
  if (!size) {
    removeFiles(DIRS.uploads, original);
    throw new HttpError(400, 'The file is empty');
  }
  db.prepare(
    `INSERT INTO media (id, guide_id, kind, status, original_name, original_file, projection, size, created_at, updated_at)
     VALUES (?, ?, ?, 'uploaded', ?, ?, ?, ?, ?, ?)`,
  ).run(mediaId, s.guide_id, isImage ? 'image' : 'video', name, original, proj === 'flat' || proj === 'equirect' ? proj : 'auto', size, nowIso(), nowIso());
  db.prepare('UPDATE steps SET media_id = ?, trim_start = NULL, trim_end = NULL, updated_at = ? WHERE id = ?').run(mediaId, nowIso(), id);
  dropMedia(s.media_id);
  touchGuide(s.guide_id);
  queue.enqueue('transcode', mediaId);
  sendJson(res, 201, { step: stepJson(getStep(id), req) });
});

route('DELETE', /^\/api\/steps\/([\w-]+)\/media$/, async (req, res, [id]) => {
  requireUser(req);
  const s = getStep(id);
  db.prepare("UPDATE steps SET media_id = NULL, trim_start = NULL, trim_end = NULL, annotations = '[]', updated_at = ? WHERE id = ?").run(nowIso(), id);
  dropMedia(s.media_id);
  sendJson(res, 200, { step: stepJson(getStep(id), req) });
});

route('GET', /^\/api\/media\/([\w-]+)$/, async (req, res, [id]) => {
  requireUser(req);
  const m = getMedia(id);
  if (!m) throw new HttpError(404, 'Media not found');
  sendJson(res, 200, { media: mediaJson(m, req) });
});

route('PATCH', /^\/api\/media\/([\w-]+)$/, async (req, res, [id]) => {
  requireUser(req);
  const m = getMedia(id);
  if (!m || m.kind === 'export') throw new HttpError(404, 'Media not found');
  const b = await readJson(req);
  if (b.projection === 'flat' || b.projection === 'equirect') {
    db.prepare("UPDATE media SET projection = ?, status = 'uploaded', progress = 0, updated_at = ? WHERE id = ?").run(b.projection, nowIso(), id);
    queue.enqueue('transcode', id);
  }
  sendJson(res, 200, { media: mediaJson(getMedia(id), req) });
});

// --- support inbox
route('GET', /^\/api\/feedback$/, async (req, res, _m, url) => {
  requireUser(req);
  const status = url.searchParams.get('status') === 'done' ? 'done' : 'open';
  const rows = db
    .prepare(
      `SELECT f.id, f.guide_id AS guideId, g.title AS guideTitle, g.machine, f.solved, f.comment, f.contact, f.last_step AS lastStep,
              f.steps_seen AS stepsSeen, f.status, f.created_at AS createdAt,
              (SELECT COUNT(*) FROM steps s WHERE s.guide_id = f.guide_id) AS stepCount
       FROM feedback f JOIN guides g ON g.id = f.guide_id
       WHERE f.solved = 0 AND f.status = ? ORDER BY f.created_at DESC LIMIT 200`,
    )
    .all(status);
  sendJson(res, 200, { requests: rows });
});
route('PATCH', /^\/api\/feedback\/([\w-]+)$/, async (req, res, [id]) => {
  requireUser(req);
  const b = await readJson(req);
  db.prepare('UPDATE feedback SET status = ? WHERE id = ?').run(b.status === 'done' ? 'done' : 'open', id);
  sendJson(res, 200, { ok: true });
});

// --- public viewer API
function publicGuide(slug, req, url) {
  const g = db.prepare('SELECT * FROM guides WHERE slug = ?').get(slug);
  if (!g) throw new HttpError(404, 'This guide does not exist');
  const preview = url?.searchParams.get('preview') === '1' && currentUser(db, req);
  if (g.status !== 'published' && !preview) throw new HttpError(404, 'This guide is not published');
  return { g, preview: !!preview };
}

route('GET', /^\/api\/public\/guides\/([\w-]+)$/, async (req, res, [slug], url) => {
  const { g, preview } = publicGuide(slug, req, url);
  const full = guideJson(g, req);
  const publicMedia = (m) =>
    m && m.url ? { kind: m.kind, projection: m.projection, url: m.url, poster: m.poster, width: m.width, height: m.height, duration: m.duration, hasAudio: m.hasAudio, size: m.size } : null;
  sendJson(res, 200, {
    guide: {
      slug: full.slug,
      title: full.title,
      machine: full.machine,
      description: full.description,
      safety: full.safety,
      tools: full.tools,
      estMinutes: full.estMinutes,
      language: full.language,
      publicUrl: full.publicUrl,
      preview,
      brand: BRAND,
      supportContact: SUPPORT_CONTACT,
      updatedAt: full.updatedAt,
      exportUrl: full.export?.url || null,
      steps: full.steps.map((s) => ({
        id: s.id,
        title: s.title,
        body: s.body,
        warning: s.warning,
        trimStart: s.trimStart,
        trimEnd: s.trimEnd,
        imageSeconds: s.imageSeconds,
        viewYaw: s.viewYaw,
        viewPitch: s.viewPitch,
        annotations: s.annotations,
        media: publicMedia(s.media),
      })),
    },
  });
});

const eventBudget = new Map();
function spendBudget(ip, cost = 1, limit = 400) {
  const now = Date.now();
  const e = eventBudget.get(ip);
  if (!e || now - e.start > 10 * 60e3) {
    eventBudget.set(ip, { start: now, used: cost });
    return true;
  }
  e.used += cost;
  return e.used <= limit;
}

route('POST', /^\/api\/public\/guides\/([\w-]+)\/events$/, async (req, res, [slug], url) => {
  const { g, preview } = publicGuide(slug, req, url);
  const b = await readJson(req, 8 * 1024); // sent as text/plain by sendBeacon; parsed as JSON
  const sid = clampStr(b.sid, 40).replace(/[^\w-]/g, '');
  const type = ['open', 'start', 'step', 'finish', 'vr', 'offline'].includes(b.type) ? b.type : null;
  if (!sid || !type || preview) return sendJson(res, 202, { ok: true });
  if (!spendBudget(req.socket.remoteAddress || '')) return sendJson(res, 429, { error: 'Slow down' });
  const step = type === 'step' ? num(b.step, null, 0, 500) : null;
  const exists = db
    .prepare('SELECT 1 FROM events WHERE guide_id = ? AND session_id = ? AND type = ? AND (step_index IS ? OR step_index = ?)')
    .get(g.id, sid, type, step, step);
  if (!exists) db.prepare('INSERT INTO events (guide_id, session_id, type, step_index, created_at) VALUES (?, ?, ?, ?, ?)').run(g.id, sid, type, step, nowIso());
  sendJson(res, 202, { ok: true });
});

route('POST', /^\/api\/public\/guides\/([\w-]+)\/feedback$/, async (req, res, [slug], url) => {
  const { g, preview } = publicGuide(slug, req, url);
  const b = await readJson(req, 16 * 1024);
  const sid = clampStr(b.sid, 40).replace(/[^\w-]/g, '');
  if (!sid) throw new HttpError(400, 'Missing session');
  if (preview) return sendJson(res, 201, { ok: true, preview: true });
  if (!spendBudget(req.socket.remoteAddress || '', 20)) throw new HttpError(429, 'Too many requests. Try again in a few minutes.');
  const count = db.prepare('SELECT COUNT(*) AS c FROM feedback WHERE guide_id = ? AND session_id = ?').get(g.id, sid).c;
  if (count >= 3) throw new HttpError(429, 'Your message was already sent');
  db.prepare('INSERT INTO feedback (id, guide_id, session_id, solved, comment, contact, last_step, steps_seen, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    randomId(12), g.id, sid, b.solved ? 1 : 0, clampStr(b.comment, 2000), clampStr(b.contact, 200), num(b.lastStep, null, 0, 500), num(b.stepsSeen, null, 0, 500), nowIso(),
  );
  sendJson(res, 201, { ok: true });
});

route('GET', /^\/healthz$/, async (req, res) => sendJson(res, 200, { ok: true, ffmpeg: ffmpegVersion }));

// ---------- CORS ----------
function cors(req, res) {
  const origin = req.headers.origin;
  if (CORS_ORIGINS.includes('*')) res.setHeader('Access-Control-Allow-Origin', '*');
  else if (origin && CORS_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Range');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
  res.setHeader('Access-Control-Max-Age', '86400');
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local');
  const pathname = url.pathname;
  res.setHeader('X-Content-Type-Options', 'nosniff');
  cors(req, res);
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }
    if (pathname.startsWith('/api/') || pathname === '/healthz') {
      const r = routes.find((x) => x.method === req.method && x.pattern.test(pathname));
      if (!r) {
        const any = routes.some((x) => x.pattern.test(pathname));
        throw new HttpError(any ? 405 : 404, any ? 'Method not allowed' : 'Not found');
      }
      await r.handler(req, res, pathname.match(r.pattern).slice(1), url);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    if (pathname.startsWith('/media/')) {
      const file = safeJoin(DIRS.media, pathname.slice('/media/'.length));
      if (!file) throw new HttpError(404, 'Not found');
      // File names are random and change on every re-process, so they can be cached forever.
      return serveFile(req, res, file, { cache: 'public, max-age=31536000, immutable', extraHeaders: { 'Cross-Origin-Resource-Policy': 'cross-origin' } });
    }
    // Short link for old QR codes / printed material: /g/<slug> -> the frontend viewer.
    const g = /^\/g\/([\w-]+)\/?$/.exec(pathname);
    if (g) {
      res.writeHead(302, { Location: viewerUrl(g[1]), 'Cache-Control': 'no-cache' });
      return res.end();
    }
    if (pathname === '/') {
      res.writeHead(302, { Location: STUDIO_URL });
      return res.end();
    }
    throw new HttpError(404, 'Not found');
  } catch (err) {
    if (!(err instanceof HttpError)) console.error(err);
    if (res.headersSent) return res.destroy();
    req.resume(); // drain an unread upload so the client gets the error instead of a reset
    sendJson(res, err.status || 500, { error: err instanceof HttpError ? err.message : 'Something went wrong on the server. Check the server log.' });
  }
});
server.requestTimeout = 0; // long uploads over slow mobile connections
server.headersTimeout = 60_000;

let ffmpegVersion = null;
checkFfmpeg().then((v) => {
  ffmpegVersion = v;
  if (!v) console.warn('WARNING: ffmpeg/ffprobe not found. Uploads will fail until ffmpeg is installed (or set FFMPEG_PATH / FFPROBE_PATH).');
  else queue.tick();
});

server.listen(PORT, HOST, () => {
  console.log(`${BRAND} API on http://localhost:${PORT}`);
  console.log(`  viewer links: ${VIEWER_URL}`);
  console.log(`  Studio:       ${STUDIO_URL}`);
  console.log(`  data:         ${DATA}`);
});

const shutdown = () => {
  server.close();
  setTimeout(() => process.exit(0), 300);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
