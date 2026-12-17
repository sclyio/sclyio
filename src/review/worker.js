// Background AI review. Once a test is over (submitted, or past its deadline) and its
// webcam clips have stopped growing, each clip is scanned once and its flags are stored.
// A clip that grows later (after "Give more time") is scanned again.
import fs from 'node:fs';
import path from 'node:path';
import { RECORDINGS_DIR } from '../db.js';
import { ffmpegAvailable, remuxSeekable } from './ffmpeg.js';
import { loadFaceDetector } from './face.js';
import { analyzeRecording } from './analyze.js';

export function createReviewWorker(db, {
  intervalMs = 10_000,
  settleMs = 60_000, // wait this long after the last upload before scanning
  graceMs = 30_000, // same slack the API gives after a deadline
  fps = Number(process.env.REVIEW_FPS) || 1,
  log = console,
} = {}) {
  const status = { available: false, reason: 'Starting up.', scanning: null };
  let detector = null;
  let timer = null;
  let busy = false;

  db.prepare("UPDATE recordings SET analysis_status = NULL WHERE analysis_status = 'running'").run(); // after a crash

  async function init() {
    if (!ffmpegAvailable()) {
      status.reason = 'ffmpeg is not installed on the server.';
      return false;
    }
    try {
      detector = await loadFaceDetector();
    } catch (err) {
      status.reason = `Face model could not load: ${err.message}`;
      return false;
    }
    status.available = true;
    status.reason = '';
    return true;
  }
  const ready = init().then((ok) => {
    if (!ok) log.warn(`AI review disabled: ${status.reason}`);
    return ok;
  });

  function nextRecording(now) {
    return db.prepare(`SELECT r.* FROM recordings r
        JOIN proctor_sessions ps ON ps.id = r.proctor_session_id
        JOIN attempts a ON a.id = ps.attempt_id
      WHERE r.bytes > 0
        AND (r.analyzed_bytes IS NULL OR r.analyzed_bytes != r.bytes)
        AND r.updated_at < ?
        AND (a.submitted_at IS NOT NULL OR a.deadline < ?)
      ORDER BY r.updated_at LIMIT 1`).get(now - settleMs, now - graceMs);
  }

  /** Scan every recording that is due. Returns how many were scanned. */
  async function runOnce({ now = Date.now } = {}) {
    if (!(await ready) || busy) return 0;
    busy = true;
    let count = 0;
    try {
      for (let rec = nextRecording(now()); rec; rec = nextRecording(now())) {
        await scan(rec);
        count++;
      }
    } finally {
      busy = false;
    }
    return count;
  }

  async function scan(rec) {
    const dir = path.join(RECORDINGS_DIR, String(rec.proctor_session_id));
    const file = path.join(dir, `${rec.segment}.webm`);
    const bytes = rec.bytes;
    status.scanning = rec.id;
    db.prepare("UPDATE recordings SET analysis_status = 'running' WHERE id = ?").run(rec.id);
    const started = Date.now();
    try {
      if (!fs.existsSync(file)) throw new Error('Recording file is missing.');
      const result = await analyzeRecording(file, detector, { fps });
      if (rec.mime.startsWith('video/webm')) {
        await remuxSeekable(file, path.join(dir, `${rec.segment}.seek.webm`)).catch((err) => log.warn(`remux ${rec.id}: ${err.message}`));
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('DELETE FROM ai_flags WHERE recording_id = ?').run(rec.id);
        const insert = db.prepare('INSERT INTO ai_flags (recording_id, type, start_s, end_s, detail) VALUES (?,?,?,?,?)');
        for (const f of result.flags) insert.run(rec.id, f.type, f.start_s, f.end_s, f.detail);
        db.prepare(`UPDATE recordings SET analysis_status = 'done', analysis_error = NULL, analyzed_bytes = ?,
          analyzed_at = ?, duration_s = ? WHERE id = ?`).run(bytes, Date.now(), result.duration_s, rec.id);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      log.info?.(`AI review: recording ${rec.id} (${result.duration_s}s) -> ${result.flags.length} flags in ${Date.now() - started}ms`);
    } catch (err) {
      log.warn(`AI review failed for recording ${rec.id}: ${err.message}`);
      db.prepare(`UPDATE recordings SET analysis_status = 'failed', analysis_error = ?, analyzed_bytes = ?, analyzed_at = ?
        WHERE id = ?`).run(String(err.message).slice(0, 500), bytes, Date.now(), rec.id);
    } finally {
      status.scanning = null;
    }
  }

  return {
    status: () => ({ available: status.available, reason: status.reason }),
    ready,
    runOnce,
    start() {
      if (!timer) timer = setInterval(() => runOnce().catch((e) => log.error(e)), intervalMs);
      timer.unref?.();
      return this;
    },
    stop() {
      clearInterval(timer);
      timer = null;
    },
  };
}
