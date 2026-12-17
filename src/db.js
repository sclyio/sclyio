import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export const DATA_DIR = path.resolve(process.env.DATA_DIR || 'data');
export const RECORDINGS_DIR = path.join(DATA_DIR, 'recordings');
export const IMAGES_DIR = path.join(DATA_DIR, 'images');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('director','coach','supervisor')),
  pass_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS competitions (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('invitational','tryout','mock')),
  name TEXT NOT NULL,
  date_label TEXT NOT NULL DEFAULT '',
  owner_id INTEGER NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  competition_id INTEGER NOT NULL REFERENCES competitions(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  instructions TEXT NOT NULL DEFAULT '',
  duration_min INTEGER NOT NULL DEFAULT 50,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','open','closed')),
  created_at INTEGER NOT NULL
);
-- Supervisors are assigned by email, so they can be invited before they sign up.
CREATE TABLE IF NOT EXISTS event_supervisors (
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  PRIMARY KEY (event_id, email)
);
CREATE TABLE IF NOT EXISTS questions (
  id INTEGER PRIMARY KEY,
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('mc','short','long')),
  prompt TEXT NOT NULL DEFAULT '',
  choices TEXT NOT NULL DEFAULT '[]',
  answer TEXT NOT NULL DEFAULT '',
  points REAL NOT NULL DEFAULT 1,
  image_type TEXT
);
-- An entry is a team (invitational / mock) or an individual candidate (tryout).
CREATE TABLE IF NOT EXISTS entries (
  id INTEGER PRIMARY KEY,
  competition_id INTEGER NOT NULL REFERENCES competitions(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  code TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS student_sessions (
  token_hash TEXT PRIMARY KEY,
  entry_id INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  student_name TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS attempts (
  id INTEGER PRIMARY KEY,
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  entry_id INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  started_at INTEGER NOT NULL,
  deadline INTEGER NOT NULL,
  submitted_at INTEGER,
  UNIQUE (event_id, entry_id)
);
CREATE TABLE IF NOT EXISTS answers (
  attempt_id INTEGER NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
  question_id INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  response TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL DEFAULT '',
  override_points REAL,
  PRIMARY KEY (attempt_id, question_id)
);
-- One proctor session per student per attempt: their webcam and integrity log.
CREATE TABLE IF NOT EXISTS proctor_sessions (
  id INTEGER PRIMARY KEY,
  attempt_id INTEGER NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
  student_name TEXT NOT NULL,
  user_agent TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT '',
  started_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  UNIQUE (attempt_id, student_name)
);
CREATE TABLE IF NOT EXISTS proctor_events (
  id INTEGER PRIMARY KEY,
  proctor_session_id INTEGER NOT NULL REFERENCES proctor_sessions(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS recordings (
  id INTEGER PRIMARY KEY,
  proctor_session_id INTEGER NOT NULL REFERENCES proctor_sessions(id) ON DELETE CASCADE,
  segment TEXT NOT NULL,
  mime TEXT NOT NULL,
  bytes INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  -- AI review (src/review): scanned once the test is over
  analysis_status TEXT, -- NULL (waiting) | running | done | failed
  analysis_error TEXT,
  analyzed_bytes INTEGER, -- size of the clip when it was scanned; rescanned if it grows
  analyzed_at INTEGER,
  duration_s REAL,
  UNIQUE (proctor_session_id, segment)
);
CREATE TABLE IF NOT EXISTS ai_flags (
  id INTEGER PRIMARY KEY,
  recording_id INTEGER NOT NULL REFERENCES recordings(id) ON DELETE CASCADE,
  type TEXT NOT NULL, -- no_face | multiple_faces | turned_away | voice
  start_s REAL NOT NULL, -- seconds from the start of the clip
  end_s REAL NOT NULL,
  detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_events_comp ON events(competition_id);
CREATE INDEX IF NOT EXISTS idx_questions_event ON questions(event_id, position);
CREATE INDEX IF NOT EXISTS idx_entries_comp ON entries(competition_id);
CREATE INDEX IF NOT EXISTS idx_sup_email ON event_supervisors(email);
CREATE INDEX IF NOT EXISTS idx_pevents_session ON proctor_events(proctor_session_id);
CREATE INDEX IF NOT EXISTS idx_ai_flags_rec ON ai_flags(recording_id);
`;

// Columns added after the first release. CREATE TABLE IF NOT EXISTS does not add
// columns to an existing table, so add any that are missing.
const ADDED_COLUMNS = {
  recordings: {
    analysis_status: 'TEXT',
    analysis_error: 'TEXT',
    analyzed_bytes: 'INTEGER',
    analyzed_at: 'INTEGER',
    duration_s: 'REAL',
  },
};

function migrate(db) {
  for (const [table, cols] of Object.entries(ADDED_COLUMNS)) {
    const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    for (const [col, type] of Object.entries(cols)) {
      if (!have.has(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
    }
  }
}

export function openDb(file = path.join(DATA_DIR, 'app.db')) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(RECORDINGS_DIR, { recursive: true });
  fs.mkdirSync(IMAGES_DIR, { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

/** Run fn inside a transaction. */
export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
