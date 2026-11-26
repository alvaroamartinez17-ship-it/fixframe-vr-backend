// SQLite storage using Node's built-in node:sqlite (Node 22.13+), so no native add-ons.
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'editor',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS guides (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL DEFAULT '',
  machine TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  safety TEXT NOT NULL DEFAULT '',
  tools TEXT NOT NULL DEFAULT '[]',
  est_minutes INTEGER,
  language TEXT NOT NULL DEFAULT 'en',
  status TEXT NOT NULL DEFAULT 'draft',
  export_media_id TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  published_at TEXT
);

CREATE TABLE IF NOT EXISTS steps (
  id TEXT PRIMARY KEY,
  guide_id TEXT NOT NULL REFERENCES guides(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  warning TEXT NOT NULL DEFAULT '',
  media_id TEXT,
  trim_start REAL,
  trim_end REAL,
  image_seconds REAL NOT NULL DEFAULT 6,
  view_yaw REAL NOT NULL DEFAULT 0,
  view_pitch REAL NOT NULL DEFAULT 0,
  annotations TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS steps_guide ON steps(guide_id, position);

CREATE TABLE IF NOT EXISTS media (
  id TEXT PRIMARY KEY,
  guide_id TEXT REFERENCES guides(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,              -- video | image | export
  status TEXT NOT NULL,            -- uploaded | processing | ready | failed
  progress REAL NOT NULL DEFAULT 0,
  error TEXT,
  original_name TEXT NOT NULL DEFAULT '',
  original_file TEXT,
  file TEXT,                       -- processed file name inside data/media
  poster TEXT,                     -- poster image inside data/media
  projection TEXT NOT NULL DEFAULT 'flat',  -- flat | equirect
  projection_auto TEXT NOT NULL DEFAULT 'flat',
  width INTEGER,
  height INTEGER,
  duration REAL,
  has_audio INTEGER NOT NULL DEFAULT 0,
  size INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,              -- transcode | export
  ref_id TEXT NOT NULL,
  status TEXT NOT NULL,            -- queued | running | done | failed
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status, created_at);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guide_id TEXT NOT NULL REFERENCES guides(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  type TEXT NOT NULL,              -- open | start | step | finish | vr | offline
  step_index INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_guide ON events(guide_id, type);

CREATE TABLE IF NOT EXISTS feedback (
  id TEXT PRIMARY KEY,
  guide_id TEXT NOT NULL REFERENCES guides(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  solved INTEGER NOT NULL,
  comment TEXT NOT NULL DEFAULT '',
  contact TEXT NOT NULL DEFAULT '',
  last_step INTEGER,
  steps_seen INTEGER,
  status TEXT NOT NULL DEFAULT 'open',  -- open | done
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS feedback_guide ON feedback(guide_id, created_at);
`;

export function openDb(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  return db;
}

/** Run fn inside a transaction. */
export function tx(db, fn) {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
