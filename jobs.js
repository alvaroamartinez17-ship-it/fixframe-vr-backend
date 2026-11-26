// Persistent background job queue (survives restarts) for transcoding and exports.
import fs from 'node:fs';
import path from 'node:path';
import { randomId, nowIso } from './util.js';
import { probe, transcodeVideo, makePoster, processImage, removeFiles } from './media.js';
import { exportGuide } from './exporter.js';

export class JobQueue {
  constructor({ db, dirs, concurrency = 1, brand = '' }) {
    this.db = db;
    this.dirs = dirs;
    this.concurrency = concurrency;
    this.brand = brand;
    this.running = 0;
    this.lastSave = new Map();
    db.prepare("UPDATE jobs SET status = 'queued' WHERE status = 'running'").run();
    db.prepare("UPDATE media SET status = 'uploaded' WHERE status = 'processing'").run();
  }

  enqueue(type, refId) {
    // one pending job per target is enough
    const existing = this.db.prepare("SELECT id FROM jobs WHERE type = ? AND ref_id = ? AND status = 'queued'").get(type, refId);
    if (!existing) {
      this.db.prepare('INSERT INTO jobs (id, type, ref_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(randomId(12), type, refId, 'queued', nowIso(), nowIso());
    }
    setImmediate(() => this.tick());
  }

  tick() {
    while (this.running < this.concurrency) {
      const job = this.db.prepare("SELECT * FROM jobs WHERE status = 'queued' ORDER BY created_at LIMIT 1").get();
      if (!job) return;
      this.db.prepare("UPDATE jobs SET status = 'running', updated_at = ? WHERE id = ?").run(nowIso(), job.id);
      this.running++;
      this.execute(job)
        .then(() => this.db.prepare("UPDATE jobs SET status = 'done', updated_at = ? WHERE id = ?").run(nowIso(), job.id))
        .catch((err) => {
          console.error(`[job ${job.type} ${job.ref_id}]`, err.message);
          this.db.prepare("UPDATE jobs SET status = 'failed', error = ?, updated_at = ? WHERE id = ?").run(String(err.message).slice(0, 1000), nowIso(), job.id);
          const mediaId = job.type === 'export' ? this.db.prepare('SELECT export_media_id AS id FROM guides WHERE id = ?').get(job.ref_id)?.id : job.ref_id;
          if (mediaId) this.db.prepare("UPDATE media SET status = 'failed', error = ?, updated_at = ? WHERE id = ?").run(friendlyError(err), nowIso(), mediaId);
        })
        .finally(() => {
          this.running--;
          // prune old finished jobs
          this.db.prepare("DELETE FROM jobs WHERE status IN ('done','failed') AND updated_at < ?").run(new Date(Date.now() - 7 * 864e5).toISOString());
          setImmediate(() => this.tick());
        });
    }
  }

  setProgress(mediaId, p) {
    const now = Date.now();
    if (now - (this.lastSave.get(mediaId) || 0) < 700 && p < 1) return;
    this.lastSave.set(mediaId, now);
    this.db.prepare('UPDATE media SET progress = ?, updated_at = ? WHERE id = ?').run(Math.round(p * 1000) / 1000, nowIso(), mediaId);
  }

  async execute(job) {
    if (job.type === 'transcode') return this.transcode(job.ref_id);
    if (job.type === 'export') return this.export(job.ref_id);
    throw new Error(`Unknown job type ${job.type}`);
  }

  async transcode(mediaId) {
    const m = this.db.prepare('SELECT * FROM media WHERE id = ?').get(mediaId);
    if (!m) return;
    const { uploads, media: mediaDir } = this.dirs;
    const input = path.join(uploads, m.original_file);
    this.db.prepare("UPDATE media SET status = 'processing', progress = 0, error = NULL, updated_at = ? WHERE id = ?").run(nowIso(), mediaId);
    const info = await probe(input);
    const isImage = m.kind === 'image' || info.isImage;
    // An explicit choice in the Studio ('flat' / 'equirect') wins over detection ('auto').
    const projection = m.projection === 'auto' ? info.projection : m.projection;
    const base = `${mediaId}-${Date.now().toString(36)}`;
    const file = isImage ? `${base}.jpg` : `${base}.mp4`;
    const poster = `${base}.poster.jpg`;
    if (isImage) {
      await processImage(input, path.join(mediaDir, file), { projection });
    } else {
      await transcodeVideo(input, path.join(mediaDir, file), { projection, duration: info.duration, hasAudio: info.hasAudio }, (p) => this.setProgress(mediaId, p));
    }
    const out = await probe(path.join(mediaDir, file));
    await makePoster(path.join(mediaDir, file), path.join(mediaDir, poster), { projection, duration: out.duration, isImage });
    const size = fs.statSync(path.join(mediaDir, file)).size;
    const old = this.db.prepare('SELECT file, poster FROM media WHERE id = ?').get(mediaId);
    this.db
      .prepare(
        `UPDATE media SET status = 'ready', progress = 1, kind = ?, file = ?, poster = ?, projection = ?, projection_auto = ?,
         width = ?, height = ?, duration = ?, has_audio = ?, size = ?, updated_at = ? WHERE id = ?`,
      )
      .run(isImage ? 'image' : 'video', file, poster, projection, info.projection, out.width, out.height, isImage ? null : out.duration, out.hasAudio ? 1 : 0, size, nowIso(), mediaId);
    if (old && old.file !== file) removeFiles(mediaDir, old.file, old.poster);
  }

  async export(guideId) {
    const guide = this.db.prepare('SELECT * FROM guides WHERE id = ?').get(guideId);
    if (!guide) return;
    let exp = guide.export_media_id && this.db.prepare('SELECT * FROM media WHERE id = ?').get(guide.export_media_id);
    if (!exp) {
      const id = randomId(14);
      this.db
        .prepare("INSERT INTO media (id, guide_id, kind, status, original_name, created_at, updated_at) VALUES (?, ?, 'export', 'processing', 'guide.mp4', ?, ?)")
        .run(id, guideId, nowIso(), nowIso());
      this.db.prepare('UPDATE guides SET export_media_id = ? WHERE id = ?').run(id, guideId);
      exp = { id };
    }
    this.db.prepare("UPDATE media SET status = 'processing', progress = 0, error = NULL, updated_at = ? WHERE id = ?").run(nowIso(), exp.id);
    const steps = this.db.prepare('SELECT * FROM steps WHERE guide_id = ? ORDER BY position').all(guideId);
    for (const s of steps) s.media = s.media_id ? this.db.prepare('SELECT * FROM media WHERE id = ?').get(s.media_id) : null;
    const file = `${exp.id}-${Date.now().toString(36)}.mp4`;
    const output = path.join(this.dirs.media, file);
    await exportGuide({
      guide: { title: guide.title, machine: guide.machine, safety: guide.safety, brand: this.brand },
      steps,
      mediaDir: this.dirs.media,
      workDir: path.join(this.dirs.tmp, `export-${guideId}`),
      fontsDir: this.dirs.fonts,
      output,
      onProgress: (p) => this.setProgress(exp.id, p),
    });
    const info = await probe(output);
    const poster = file.replace('.mp4', '.poster.jpg');
    await makePoster(output, path.join(this.dirs.media, poster), { projection: 'flat', duration: info.duration });
    const old = this.db.prepare('SELECT file, poster FROM media WHERE id = ?').get(exp.id);
    this.db
      .prepare("UPDATE media SET status = 'ready', progress = 1, file = ?, poster = ?, width = ?, height = ?, duration = ?, has_audio = 1, size = ?, updated_at = ? WHERE id = ?")
      .run(file, poster, info.width, info.height, info.duration, fs.statSync(output).size, nowIso(), exp.id);
    if (old?.file && old.file !== file) removeFiles(this.dirs.media, old.file, old.poster);
  }
}

function friendlyError(err) {
  const msg = String(err.message || err);
  if (/No video or picture/.test(msg)) return 'This file has no video or picture in it. Try exporting it again from your phone.';
  if (/Invalid data|could not find codec|moov atom not found/i.test(msg)) return 'This file could not be read. It may be damaged or still uploading. Record or upload it again.';
  if (/Could not start ffmpeg|Could not start ffprobe/.test(msg)) return 'ffmpeg is not installed on the server. Install it and restart the server.';
  if (/at least one step/.test(msg)) return msg;
  if (/No such filter: '(subtitles|v360)'/.test(msg)) return 'The ffmpeg on the server is missing a needed part (libass or v360). Install a full ffmpeg build (version 5.1 or newer).';
  return 'Processing failed. Upload the file again; if it keeps failing, check the server log.';
}
