import fs from 'node:fs';
import path from 'node:path';
import { tx, RECORDINGS_DIR, IMAGES_DIR } from './db.js';
import {
  HttpError, fail, sendJson, parseCookies, cookie, readBody, readJson, str, int, num, oneOf,
} from './http.js';
import {
  hashPassword, verifyPassword, newToken, hashToken, newEntryCode, normalizeEmail, isEmail,
} from './auth.js';
import { scoreAttempt, rankByScore } from './scoring.js';

const DAY = 24 * 60 * 60 * 1000;
const STAFF_SESSION_MS = 7 * DAY;
const STUDENT_SESSION_MS = DAY / 2;
const GRACE_MS = 30 * 1000; // network slack after the deadline
const HEARTBEAT_GAP_MS = 30 * 1000; // silence longer than this is logged as "offline"

// Which competitions each account type may create.
const CREATABLE_KINDS = { director: ['invitational'], coach: ['tryout', 'mock'], supervisor: [] };

// Integrity events the exam page may report. Everything but the INFO set is a flag.
const INFO_EVENTS = new Set(['start', 'resume', 'submit', 'fullscreen_enter', 'camera_started', 'returned']);
const FLAG_EVENTS = new Set([
  'fullscreen_exit', 'away', 'offline', 'copy_attempt', 'cut_attempt', 'paste_attempt',
  'context_menu', 'blocked_shortcut', 'screenshot_key', 'print_attempt', 'camera_lost',
  'extended_display', 'window_resized', 'drop_attempt', 'recording_error',
]);
const PROCTOR_EVENTS = new Set([...INFO_EVENTS, ...FLAG_EVENTS]);

const IMAGE_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

const NO_REVIEW = { status: () => ({ available: false, reason: 'AI review is turned off on this server.' }) };

export function createApi(db, { secureCookies = false, review = NO_REVIEW } = {}) {
  const routes = [];
  const add = (method, pattern, handler, opts = {}) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
    routes.push({ method, re, keys, handler, ...opts });
  };
  const q = (sql) => db.prepare(sql);
  const now = () => Date.now();

  // ---------- rate limiting (per IP, in memory) ----------
  const buckets = new Map();
  function rateLimit(key, limit, windowMs) {
    const t = now();
    const b = buckets.get(key);
    if (!b || b.reset < t) {
      buckets.set(key, { count: 1, reset: t + windowMs });
      return;
    }
    if (++b.count > limit) fail(429, 'Too many attempts. Wait a few minutes and try again.');
  }
  setInterval(() => {
    const t = now();
    for (const [k, b] of buckets) if (b.reset < t) buckets.delete(k);
    q('DELETE FROM sessions WHERE expires_at < ?').run(t);
    q('DELETE FROM student_sessions WHERE expires_at < ?').run(t);
  }, 10 * 60 * 1000).unref();

  // ---------- identity ----------
  function staffUser(ctx) {
    const token = ctx.cookies.sid;
    if (!token) return null;
    return q(`SELECT u.id, u.email, u.name, u.role FROM sessions s JOIN users u ON u.id = s.user_id
              WHERE s.token_hash = ? AND s.expires_at > ?`).get(hashToken(token), now()) ?? null;
  }
  function requireStaff(ctx) {
    const user = staffUser(ctx);
    if (!user) fail(401, 'Please sign in.');
    return user;
  }
  function student(ctx) {
    const token = ctx.cookies.st;
    if (!token) return null;
    return q(`SELECT s.entry_id, s.student_name, n.name AS entry_name, n.competition_id,
                     c.name AS competition_name, c.kind
              FROM student_sessions s JOIN entries n ON n.id = s.entry_id
              JOIN competitions c ON c.id = n.competition_id
              WHERE s.token_hash = ? AND s.expires_at > ?`).get(hashToken(token), now()) ?? null;
  }
  function requireStudent(ctx) {
    const s = student(ctx);
    if (!s) fail(401, 'Your session has ended. Enter your team code again.');
    return s;
  }

  // ---------- access checks ----------
  function competitionFor(user, id) {
    const comp = q('SELECT * FROM competitions WHERE id = ?').get(id);
    if (!comp || comp.owner_id !== user.id) fail(404, 'Competition not found.');
    return comp;
  }
  function eventFor(user, id) {
    const event = q('SELECT * FROM events WHERE id = ?').get(id);
    if (!event) fail(404, 'Event not found.');
    const comp = q('SELECT * FROM competitions WHERE id = ?').get(event.competition_id);
    if (comp.owner_id === user.id) return { event, comp, role: 'admin' };
    const sup = q('SELECT 1 FROM event_supervisors WHERE event_id = ? AND email = ?').get(id, user.email);
    if (sup) return { event, comp, role: 'supervisor' };
    fail(404, 'Event not found.');
  }
  function attemptFor(user, id) {
    const attempt = q('SELECT * FROM attempts WHERE id = ?').get(id);
    if (!attempt) fail(404, 'Submission not found.');
    return { attempt: finalizeIfExpired(attempt), ...eventFor(user, attempt.event_id) };
  }
  function questionFor(user, id) {
    const question = q('SELECT * FROM questions WHERE id = ?').get(id);
    if (!question) fail(404, 'Question not found.');
    return { question, ...eventFor(user, question.event_id) };
  }

  /** An attempt whose time ran out counts as submitted at its deadline. */
  function finalizeIfExpired(attempt) {
    if (attempt.submitted_at === null && now() > attempt.deadline + GRACE_MS) {
      q('UPDATE attempts SET submitted_at = ? WHERE id = ? AND submitted_at IS NULL').run(attempt.deadline, attempt.id);
      return { ...attempt, submitted_at: attempt.deadline };
    }
    return attempt;
  }

  // ---------- shared queries ----------
  const questionsOf = (eventId) =>
    q('SELECT * FROM questions WHERE event_id = ? ORDER BY position').all(eventId).map(parseQuestion);
  function parseQuestion(row) {
    return { ...row, choices: JSON.parse(row.choices || '[]'), has_image: !!row.image_type };
  }
  function answersOf(attemptId) {
    const map = new Map();
    for (const a of q('SELECT * FROM answers WHERE attempt_id = ?').all(attemptId)) map.set(a.question_id, a);
    return map;
  }
  function integritySummary(attemptIds) {
    const out = new Map();
    if (!attemptIds.length) return out;
    const flags = [...FLAG_EVENTS].map((t) => `'${t}'`).join(',');
    const rows = q(`SELECT ps.attempt_id,
        COUNT(DISTINCT ps.id) AS students,
        COALESCE(SUM(CASE WHEN pe.type IN ('away','offline') THEN pe.duration_ms END), 0) AS away_ms,
        COALESCE(SUM(CASE WHEN pe.type IN (${flags}) THEN 1 END), 0) AS flags,
        COALESCE(SUM(CASE WHEN pe.type = 'fullscreen_exit' THEN 1 END), 0) AS fullscreen_exits
      FROM proctor_sessions ps LEFT JOIN proctor_events pe ON pe.proctor_session_id = ps.id
      WHERE ps.attempt_id IN (${attemptIds.map(() => '?').join(',')})
      GROUP BY ps.attempt_id`).all(...attemptIds);
    for (const r of rows) out.set(r.attempt_id, r);
    const ai = q(`SELECT ps.attempt_id,
        COUNT(DISTINCT r.id) AS clips,
        COUNT(DISTINCT CASE WHEN r.analyzed_bytes IS NULL OR r.analyzed_bytes != r.bytes THEN r.id END) AS pending,
        COUNT(f.id) AS ai_flags
      FROM proctor_sessions ps JOIN recordings r ON r.proctor_session_id = ps.id
      LEFT JOIN ai_flags f ON f.recording_id = r.id AND r.analyzed_bytes = r.bytes
      WHERE ps.attempt_id IN (${attemptIds.map(() => '?').join(',')})
      GROUP BY ps.attempt_id`).all(...attemptIds);
    for (const r of ai) Object.assign(out.get(r.attempt_id) ?? {}, { ai_flags: r.ai_flags, ai_pending: r.pending, clips: r.clips });
    return out;
  }

  function eventResults(event) {
    const entries = q('SELECT id, name FROM entries WHERE competition_id = ? ORDER BY name').all(event.competition_id);
    const questions = questionsOf(event.id);
    const attempts = new Map(
      q('SELECT * FROM attempts WHERE event_id = ?').all(event.id).map((a) => [a.entry_id, finalizeIfExpired(a)]),
    );
    const integrity = integritySummary([...attempts.values()].map((a) => a.id));
    const rows = entries.map((entry) => {
      const attempt = attempts.get(entry.id);
      if (!attempt) return { entry_id: entry.id, entry_name: entry.name, status: 'not_started', score: null, rank: null };
      const s = scoreAttempt(questions, answersOf(attempt.id));
      const i = integrity.get(attempt.id);
      return {
        entry_id: entry.id,
        entry_name: entry.name,
        attempt_id: attempt.id,
        status: attempt.submitted_at === null ? 'in_progress' : 'submitted',
        started_at: attempt.started_at,
        deadline: attempt.deadline,
        submitted_at: attempt.submitted_at,
        score: s.score,
        max: s.max,
        ungraded: s.ungraded,
        students: i?.students ?? 0,
        away_ms: i?.away_ms ?? 0,
        flags: i?.flags ?? 0,
        fullscreen_exits: i?.fullscreen_exits ?? 0,
        clips: i?.clips ?? 0,
        ai_flags: i?.ai_flags ?? 0,
        ai_pending: i?.ai_pending ?? 0,
      };
    });
    const ranked = rankByScore(rows.filter((r) => r.score !== null));
    const unranked = rows.filter((r) => r.score === null);
    return { rows: [...ranked, ...unranked], max: questions.reduce((t, x) => t + x.points, 0) };
  }

  function uniqueEntryCode() {
    for (let i = 0; i < 20; i++) {
      const code = newEntryCode();
      if (!q('SELECT 1 FROM entries WHERE code = ?').get(code)) return code;
    }
    throw new Error('Could not generate a unique code');
  }

  const sessionCookie = (name, token, ms) => cookie(name, token, { maxAge: Math.floor(ms / 1000), secure: secureCookies });
  const clearCookie = (name) => cookie(name, '', { maxAge: 0, secure: secureCookies });

  // =====================================================================
  // Staff accounts
  // =====================================================================
  add('POST', '/api/auth/signup', async (ctx) => {
    rateLimit(`signup:${ctx.ip}`, 10, 15 * 60 * 1000);
    const body = await ctx.json();
    const email = normalizeEmail(str(body.email, 'Email', { min: 3, max: 200 }));
    if (!isEmail(email)) fail(400, 'Enter a valid email address.');
    const name = str(body.name, 'Name', { min: 1, max: 100 });
    const password = typeof body.password === 'string' ? body.password : '';
    if (password.length < 8) fail(400, 'Password must be at least 8 characters.');
    if (password.length > 200) fail(400, 'Password is too long.');
    const role = oneOf(body.role, 'Account type', ['director', 'coach', 'supervisor']);
    if (q('SELECT 1 FROM users WHERE email = ?').get(email)) fail(409, 'An account with that email already exists.');
    const { lastInsertRowid } = q('INSERT INTO users (email, name, role, pass_hash, created_at) VALUES (?,?,?,?,?)')
      .run(email, name, role, hashPassword(password), now());
    startStaffSession(ctx, Number(lastInsertRowid));
    return { ok: true };
  });

  add('POST', '/api/auth/login', async (ctx) => {
    rateLimit(`login:${ctx.ip}`, 20, 15 * 60 * 1000);
    const body = await ctx.json();
    const email = normalizeEmail(str(body.email, 'Email', { min: 1, max: 200 }));
    const password = typeof body.password === 'string' ? body.password : '';
    const user = q('SELECT * FROM users WHERE email = ?').get(email);
    if (!user || !verifyPassword(password, user.pass_hash)) fail(401, 'Wrong email or password.');
    startStaffSession(ctx, user.id);
    return { ok: true };
  });

  function startStaffSession(ctx, userId) {
    const token = newToken();
    q('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?,?,?)').run(hashToken(token), userId, now() + STAFF_SESSION_MS);
    ctx.setCookie(sessionCookie('sid', token, STAFF_SESSION_MS));
  }

  add('POST', '/api/auth/logout', (ctx) => {
    if (ctx.cookies.sid) q('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(ctx.cookies.sid));
    ctx.setCookie(clearCookie('sid'));
    return { ok: true };
  });

  add('GET', '/api/me', (ctx) => {
    const user = staffUser(ctx);
    return { user, can_create: user ? CREATABLE_KINDS[user.role] : [] };
  });

  // =====================================================================
  // Dashboard and competitions
  // =====================================================================
  add('GET', '/api/dashboard', (ctx) => {
    const user = requireStaff(ctx);
    const competitions = q(`SELECT c.*,
        (SELECT COUNT(*) FROM events e WHERE e.competition_id = c.id) AS event_count,
        (SELECT COUNT(*) FROM entries n WHERE n.competition_id = c.id) AS entry_count
      FROM competitions c WHERE c.owner_id = ? ORDER BY c.created_at DESC`).all(user.id);
    const supervised = q(`SELECT e.id, e.name, e.status, c.name AS competition_name, c.kind, c.date_label
      FROM event_supervisors s JOIN events e ON e.id = s.event_id
      JOIN competitions c ON c.id = e.competition_id
      WHERE s.email = ? ORDER BY c.created_at DESC, e.name`).all(user.email);
    return { user, can_create: CREATABLE_KINDS[user.role], competitions, supervised };
  });

  add('POST', '/api/competitions', async (ctx) => {
    const user = requireStaff(ctx);
    const body = await ctx.json();
    const kind = oneOf(body.kind, 'Type', ['invitational', 'tryout', 'mock']);
    if (!CREATABLE_KINDS[user.role].includes(kind)) {
      fail(403, user.role === 'supervisor'
        ? 'Event supervisor accounts cannot create competitions. Ask your tournament director or coach to add you to an event.'
        : `Your account type cannot create a ${kind}.`);
    }
    const name = str(body.name, 'Name', { min: 1, max: 150 });
    const dateLabel = str(body.date_label ?? '', 'Date', { max: 100 });
    const { lastInsertRowid } = q('INSERT INTO competitions (kind, name, date_label, owner_id, created_at) VALUES (?,?,?,?,?)')
      .run(kind, name, dateLabel, user.id, now());
    return { id: Number(lastInsertRowid) };
  });

  add('GET', '/api/competitions/:id', (ctx) => {
    const user = requireStaff(ctx);
    const comp = competitionFor(user, ctx.params.id);
    const events = q(`SELECT e.*,
        (SELECT COUNT(*) FROM questions x WHERE x.event_id = e.id) AS question_count,
        (SELECT COUNT(*) FROM attempts a WHERE a.event_id = e.id) AS attempt_count
      FROM events e WHERE e.competition_id = ? ORDER BY e.name`).all(comp.id);
    const sups = q(`SELECT s.event_id, s.email, u.name FROM event_supervisors s
      JOIN events e ON e.id = s.event_id LEFT JOIN users u ON u.email = s.email
      WHERE e.competition_id = ? ORDER BY s.email`).all(comp.id);
    for (const e of events) e.supervisors = sups.filter((s) => s.event_id === e.id);
    const entries = q('SELECT id, name, code FROM entries WHERE competition_id = ? ORDER BY name').all(comp.id);
    return { competition: comp, events, entries };
  });

  add('PATCH', '/api/competitions/:id', async (ctx) => {
    const user = requireStaff(ctx);
    const comp = competitionFor(user, ctx.params.id);
    const body = await ctx.json();
    const name = str(body.name ?? comp.name, 'Name', { min: 1, max: 150 });
    const dateLabel = str(body.date_label ?? comp.date_label, 'Date', { max: 100 });
    q('UPDATE competitions SET name = ?, date_label = ? WHERE id = ?').run(name, dateLabel, comp.id);
    return { ok: true };
  });

  add('DELETE', '/api/competitions/:id', (ctx) => {
    const user = requireStaff(ctx);
    const comp = competitionFor(user, ctx.params.id);
    const eventIds = q('SELECT id FROM events WHERE competition_id = ?').all(comp.id).map((e) => e.id);
    const sessionIds = eventIds.length
      ? q(`SELECT ps.id FROM proctor_sessions ps JOIN attempts a ON a.id = ps.attempt_id
           WHERE a.event_id IN (${eventIds.map(() => '?').join(',')})`).all(...eventIds).map((r) => r.id)
      : [];
    const questionIds = eventIds.length
      ? q(`SELECT id FROM questions WHERE event_id IN (${eventIds.map(() => '?').join(',')})`).all(...eventIds).map((r) => r.id)
      : [];
    q('DELETE FROM competitions WHERE id = ?').run(comp.id);
    for (const id of sessionIds) fs.rmSync(path.join(RECORDINGS_DIR, String(id)), { recursive: true, force: true });
    for (const id of questionIds) fs.rmSync(path.join(IMAGES_DIR, `q${id}`), { force: true });
    return { ok: true };
  });

  add('POST', '/api/competitions/:id/events', async (ctx) => {
    const user = requireStaff(ctx);
    const comp = competitionFor(user, ctx.params.id);
    const body = await ctx.json();
    const name = str(body.name, 'Event name', { min: 1, max: 100 });
    const duration = int(body.duration_min ?? 50, 'Duration', { min: 1, max: 600 });
    const { lastInsertRowid } = q('INSERT INTO events (competition_id, name, duration_min, created_at) VALUES (?,?,?,?)')
      .run(comp.id, name, duration, now());
    return { id: Number(lastInsertRowid) };
  });

  add('POST', '/api/competitions/:id/entries', async (ctx) => {
    const user = requireStaff(ctx);
    const comp = competitionFor(user, ctx.params.id);
    const body = await ctx.json();
    if (!Array.isArray(body.names)) fail(400, 'names must be a list');
    const names = body.names.map((n) => (typeof n === 'string' ? n.trim() : '')).filter(Boolean);
    if (!names.length) fail(400, 'Enter at least one name.');
    if (names.length > 500) fail(400, 'Add at most 500 at a time.');
    for (const n of names) if (n.length > 100) fail(400, `"${n.slice(0, 30)}…" is longer than 100 characters.`);
    tx(db, () => {
      for (const n of names) q('INSERT INTO entries (competition_id, name, code) VALUES (?,?,?)').run(comp.id, n, uniqueEntryCode());
    });
    return { ok: true, added: names.length };
  });

  function entryFor(user, id) {
    const entry = q('SELECT * FROM entries WHERE id = ?').get(id);
    if (!entry) fail(404, 'Not found.');
    competitionFor(user, entry.competition_id);
    return entry;
  }
  add('DELETE', '/api/entries/:id', (ctx) => {
    const entry = entryFor(requireStaff(ctx), ctx.params.id);
    if (q('SELECT 1 FROM attempts WHERE entry_id = ?').get(entry.id)) {
      fail(409, 'This entry has already started a test and cannot be removed.');
    }
    q('DELETE FROM entries WHERE id = ?').run(entry.id);
    return { ok: true };
  });
  add('POST', '/api/entries/:id/new-code', (ctx) => {
    const entry = entryFor(requireStaff(ctx), ctx.params.id);
    tx(db, () => {
      q('UPDATE entries SET code = ? WHERE id = ?').run(uniqueEntryCode(), entry.id);
      q('DELETE FROM student_sessions WHERE entry_id = ?').run(entry.id); // signs out anyone using the old code
    });
    return { ok: true };
  });

  add('GET', '/api/competitions/:id/standings', (ctx) => {
    const user = requireStaff(ctx);
    const comp = competitionFor(user, ctx.params.id);
    const events = q(`SELECT * FROM events WHERE competition_id = ? AND status != 'draft'
      AND EXISTS (SELECT 1 FROM questions x WHERE x.event_id = events.id) ORDER BY name`).all(comp.id);
    const entries = q('SELECT id, name FROM entries WHERE competition_id = ? ORDER BY name').all(comp.id);
    const noShow = entries.length + 1;
    const table = new Map(entries.map((e) => [e.id, { entry_id: e.id, entry_name: e.name, ranks: {}, total: 0, ungraded: 0 }]));
    for (const event of events) {
      for (const row of eventResults(event).rows) {
        const t = table.get(row.entry_id);
        const rank = row.rank ?? noShow;
        t.ranks[event.id] = row.rank;
        t.total += rank;
        t.ungraded += row.ungraded ?? 0;
      }
    }
    const rows = [...table.values()].sort((a, b) => a.total - b.total || a.entry_name.localeCompare(b.entry_name));
    let rank = 0;
    rows.forEach((r, i) => {
      if (i === 0 || r.total !== rows[i - 1].total) rank = i + 1;
      r.rank = rank;
    });
    return { competition: comp, events: events.map((e) => ({ id: e.id, name: e.name })), rows, no_show_rank: noShow };
  });

  // =====================================================================
  // Events and tests
  // =====================================================================
  add('GET', '/api/events/:id', (ctx) => {
    const user = requireStaff(ctx);
    const { event, comp, role } = eventFor(user, ctx.params.id);
    const supervisors = q(`SELECT s.email, u.name FROM event_supervisors s LEFT JOIN users u ON u.email = s.email
      WHERE s.event_id = ? ORDER BY s.email`).all(event.id);
    const attemptCount = q('SELECT COUNT(*) AS n FROM attempts WHERE event_id = ?').get(event.id).n;
    return { event, competition: { id: comp.id, name: comp.name, kind: comp.kind }, role, supervisors,
      questions: questionsOf(event.id), attempt_count: attemptCount };
  });

  add('PATCH', '/api/events/:id', async (ctx) => {
    const user = requireStaff(ctx);
    const { event } = eventFor(user, ctx.params.id);
    const body = await ctx.json();
    const name = str(body.name ?? event.name, 'Event name', { min: 1, max: 100 });
    const instructions = str(body.instructions ?? event.instructions, 'Instructions', { max: 20000 });
    const duration = int(body.duration_min ?? event.duration_min, 'Duration', { min: 1, max: 600 });
    const status = oneOf(body.status ?? event.status, 'Status', ['draft', 'open', 'closed']);
    if (status === 'open' && !q('SELECT 1 FROM questions WHERE event_id = ?').get(event.id)) {
      fail(400, 'Add at least one question before opening the test.');
    }
    q('UPDATE events SET name = ?, instructions = ?, duration_min = ?, status = ? WHERE id = ?')
      .run(name, instructions, duration, status, event.id);
    return { ok: true };
  });

  add('DELETE', '/api/events/:id', (ctx) => {
    const user = requireStaff(ctx);
    const { event, role } = eventFor(user, ctx.params.id);
    if (role !== 'admin') fail(403, 'Only the competition admin can delete events.');
    const sessionIds = q('SELECT ps.id FROM proctor_sessions ps JOIN attempts a ON a.id = ps.attempt_id WHERE a.event_id = ?')
      .all(event.id).map((r) => r.id);
    const questionIds = q('SELECT id FROM questions WHERE event_id = ?').all(event.id).map((r) => r.id);
    q('DELETE FROM events WHERE id = ?').run(event.id);
    for (const id of sessionIds) fs.rmSync(path.join(RECORDINGS_DIR, String(id)), { recursive: true, force: true });
    for (const id of questionIds) fs.rmSync(path.join(IMAGES_DIR, `q${id}`), { force: true });
    return { ok: true };
  });

  add('POST', '/api/events/:id/supervisors', async (ctx) => {
    const user = requireStaff(ctx);
    const { event, role } = eventFor(user, ctx.params.id);
    if (role !== 'admin') fail(403, 'Only the competition admin can assign supervisors.');
    const body = await ctx.json();
    const email = normalizeEmail(str(body.email, 'Email', { min: 3, max: 200 }));
    if (!isEmail(email)) fail(400, 'Enter a valid email address.');
    if (body.remove) q('DELETE FROM event_supervisors WHERE event_id = ? AND email = ?').run(event.id, email);
    else q('INSERT OR IGNORE INTO event_supervisors (event_id, email) VALUES (?,?)').run(event.id, email);
    return { ok: true };
  });

  add('POST', '/api/events/:id/questions', async (ctx) => {
    const user = requireStaff(ctx);
    const { event } = eventFor(user, ctx.params.id);
    const body = await ctx.json();
    const type = oneOf(body.type ?? 'mc', 'Question type', ['mc', 'short', 'long']);
    const pos = q('SELECT COALESCE(MAX(position), 0) + 1 AS p FROM questions WHERE event_id = ?').get(event.id).p;
    const choices = type === 'mc' ? JSON.stringify(['', '', '', '']) : '[]';
    const { lastInsertRowid } = q('INSERT INTO questions (event_id, position, type, choices, points) VALUES (?,?,?,?,?)')
      .run(event.id, pos, type, choices, type === 'long' ? 5 : 1);
    return { question: parseQuestion(q('SELECT * FROM questions WHERE id = ?').get(Number(lastInsertRowid))) };
  });

  add('PATCH', '/api/questions/:id', async (ctx) => {
    const user = requireStaff(ctx);
    const { question } = questionFor(user, ctx.params.id);
    const body = await ctx.json();
    const type = oneOf(body.type ?? question.type, 'Question type', ['mc', 'short', 'long']);
    const prompt = str(body.prompt ?? question.prompt, 'Question', { max: 20000 });
    const points = num(body.points ?? question.points, 'Points', { min: 0, max: 1000 });
    let choices = body.choices ?? JSON.parse(question.choices);
    if (!Array.isArray(choices) || choices.length > 12) fail(400, 'A question can have at most 12 choices.');
    choices = choices.map((c, i) => str(c ?? '', `Choice ${i + 1}`, { max: 2000 }));
    if (type !== 'mc') choices = [];
    let answer = str(body.answer ?? question.answer, 'Answer key', { max: 20000 });
    if (type === 'mc' && answer !== '') {
      const idx = Number(answer);
      if (!Number.isInteger(idx) || idx < 0 || idx >= choices.length) answer = '';
    }
    q('UPDATE questions SET type = ?, prompt = ?, points = ?, choices = ?, answer = ? WHERE id = ?')
      .run(type, prompt, points, JSON.stringify(choices), answer, question.id);
    return { question: parseQuestion(q('SELECT * FROM questions WHERE id = ?').get(question.id)) };
  });

  add('DELETE', '/api/questions/:id', (ctx) => {
    const user = requireStaff(ctx);
    const { question } = questionFor(user, ctx.params.id);
    tx(db, () => {
      q('DELETE FROM questions WHERE id = ?').run(question.id);
      q('UPDATE questions SET position = position - 1 WHERE event_id = ? AND position > ?').run(question.event_id, question.position);
    });
    fs.rmSync(path.join(IMAGES_DIR, `q${question.id}`), { force: true });
    return { ok: true };
  });

  add('POST', '/api/questions/:id/move', async (ctx) => {
    const user = requireStaff(ctx);
    const { question } = questionFor(user, ctx.params.id);
    const body = await ctx.json();
    const target = question.position + (body.direction === 'up' ? -1 : 1);
    const other = q('SELECT id FROM questions WHERE event_id = ? AND position = ?').get(question.event_id, target);
    if (other) {
      tx(db, () => {
        q('UPDATE questions SET position = ? WHERE id = ?').run(question.position, other.id);
        q('UPDATE questions SET position = ? WHERE id = ?').run(target, question.id);
      });
    }
    return { ok: true };
  });

  add('PUT', '/api/questions/:id/image', async (ctx) => {
    const user = requireStaff(ctx);
    const { question } = questionFor(user, ctx.params.id);
    const type = (ctx.req.headers['content-type'] || '').split(';')[0].trim();
    if (!IMAGE_TYPES[type]) fail(415, 'Upload a PNG, JPEG, GIF or WebP image.');
    const buf = await readBody(ctx.req, 8 * 1024 * 1024);
    if (!buf.length) fail(400, 'Empty file.');
    fs.writeFileSync(path.join(IMAGES_DIR, `q${question.id}`), buf);
    q('UPDATE questions SET image_type = ? WHERE id = ?').run(type, question.id);
    return { ok: true };
  });

  add('DELETE', '/api/questions/:id/image', (ctx) => {
    const user = requireStaff(ctx);
    const { question } = questionFor(user, ctx.params.id);
    fs.rmSync(path.join(IMAGES_DIR, `q${question.id}`), { force: true });
    q('UPDATE questions SET image_type = NULL WHERE id = ?').run(question.id);
    return { ok: true };
  });

  // Staff, or a student whose team has an attempt on this event, may view a question image.
  add('GET', '/api/questions/:id/image', (ctx) => {
    const question = q('SELECT * FROM questions WHERE id = ?').get(ctx.params.id);
    if (!question || !question.image_type) fail(404, 'No image.');
    const user = staffUser(ctx);
    let allowed = false;
    if (user) {
      try { eventFor(user, question.event_id); allowed = true; } catch { /* fall through */ }
    }
    if (!allowed) {
      const s = student(ctx);
      allowed = !!(s && q(`SELECT 1 FROM attempts WHERE event_id = ? AND entry_id = ? AND submitted_at IS NULL`)
        .get(question.event_id, s.entry_id));
    }
    if (!allowed) fail(404, 'No image.');
    const file = path.join(IMAGES_DIR, `q${question.id}`);
    if (!fs.existsSync(file)) fail(404, 'No image.');
    ctx.res.writeHead(200, { 'Content-Type': question.image_type, 'Cache-Control': 'private, no-store' });
    fs.createReadStream(file).pipe(ctx.res);
    ctx.sent = true;
  });

  // =====================================================================
  // Grading and review
  // =====================================================================
  add('GET', '/api/events/:id/results', (ctx) => {
    const user = requireStaff(ctx);
    const { event, comp, role } = eventFor(user, ctx.params.id);
    return { event, competition: { id: comp.id, name: comp.name, kind: comp.kind }, role, review: review.status(), ...eventResults(event) };
  });

  add('GET', '/api/attempts/:id', (ctx) => {
    const user = requireStaff(ctx);
    const { attempt, event, comp, role } = attemptFor(user, ctx.params.id);
    const entry = q('SELECT id, name FROM entries WHERE id = ?').get(attempt.entry_id);
    const questions = questionsOf(event.id);
    const answers = answersOf(attempt.id);
    const scored = scoreAttempt(questions, answers);
    const sessions = q('SELECT * FROM proctor_sessions WHERE attempt_id = ? ORDER BY started_at').all(attempt.id);
    for (const s of sessions) {
      s.events = q('SELECT type, detail, duration_ms, at FROM proctor_events WHERE proctor_session_id = ? ORDER BY at, id').all(s.id);
      s.recordings = q(`SELECT id, mime, bytes, started_at, updated_at, analysis_status, analysis_error, analyzed_bytes, duration_s
        FROM recordings WHERE proctor_session_id = ? ORDER BY started_at`).all(s.id);
      s.ai_flags = [];
      for (const r of s.recordings) {
        const current = r.analyzed_bytes === r.bytes;
        r.review = current ? (r.analysis_status === 'failed' ? 'failed' : 'done') : r.analysis_status === 'running' ? 'running' : 'waiting';
        if (!current) continue;
        for (const f of q('SELECT type, start_s, end_s, detail FROM ai_flags WHERE recording_id = ? ORDER BY start_s').all(r.id)) {
          s.ai_flags.push({ ...f, recording_id: r.id, at: r.started_at + Math.round(f.start_s * 1000) });
        }
      }
      s.ai_flags.sort((x, y) => x.at - y.at);
      s.away_ms = s.events.filter((e) => e.type === 'away' || e.type === 'offline').reduce((t, e) => t + e.duration_ms, 0);
      s.flags = s.events.filter((e) => FLAG_EVENTS.has(e.type)).length;
    }
    return {
      attempt, entry, role,
      event: { id: event.id, name: event.name, duration_min: event.duration_min },
      competition: { id: comp.id, name: comp.name, kind: comp.kind },
      questions: questions.map((qq, i) => ({ ...qq, ...scored.perQuestion[i], updated_by: answers.get(qq.id)?.updated_by ?? '' })),
      score: scored.score, max: scored.max, ungraded: scored.ungraded,
      sessions, review: review.status(),
    };
  });

  add('POST', '/api/attempts/:id/grade', async (ctx) => {
    const user = requireStaff(ctx);
    const { attempt, event } = attemptFor(user, ctx.params.id);
    const body = await ctx.json();
    const qid = int(body.question_id, 'question_id', { min: 1 });
    const question = q('SELECT * FROM questions WHERE id = ? AND event_id = ?').get(qid, event.id);
    if (!question) fail(404, 'Question not found.');
    const points = body.points === null || body.points === '' ? null
      : num(body.points, 'Points', { min: 0, max: question.points });
    q(`INSERT INTO answers (attempt_id, question_id, response, updated_at, override_points) VALUES (?,?,'',?,?)
       ON CONFLICT (attempt_id, question_id) DO UPDATE SET override_points = excluded.override_points`)
      .run(attempt.id, qid, now(), points);
    return { ok: true };
  });

  // Give more time (e.g. after a technical problem). Re-opens a submitted attempt.
  add('POST', '/api/attempts/:id/extend', async (ctx) => {
    const user = requireStaff(ctx);
    const { attempt } = attemptFor(user, ctx.params.id);
    const body = await ctx.json();
    const minutes = int(body.minutes, 'Minutes', { min: 1, max: 600 });
    const base = attempt.submitted_at !== null || attempt.deadline < now() ? now() : attempt.deadline;
    q('UPDATE attempts SET deadline = ?, submitted_at = NULL WHERE id = ?').run(base + minutes * 60000, attempt.id);
    return { ok: true };
  });

  add('GET', '/api/recordings/:id', (ctx) => {
    const user = requireStaff(ctx);
    const rec = q(`SELECT r.*, ps.attempt_id FROM recordings r JOIN proctor_sessions ps ON ps.id = r.proctor_session_id
      WHERE r.id = ?`).get(ctx.params.id);
    if (!rec) fail(404, 'Recording not found.');
    attemptFor(user, rec.attempt_id);
    const dir = path.join(RECORDINGS_DIR, String(rec.proctor_session_id));
    // After the AI review, a seekable copy exists; use it while it matches the clip.
    const seekable = path.join(dir, `${rec.segment}.seek.webm`);
    const file = rec.analyzed_bytes === rec.bytes && fs.existsSync(seekable) ? seekable : path.join(dir, `${rec.segment}.webm`);
    if (!fs.existsSync(file)) fail(404, 'Recording not found.');
    const size = fs.statSync(file).size;
    const headers = { 'Content-Type': rec.mime.split(';')[0], 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store' };
    const range = /^bytes=(\d*)-(\d*)$/.exec(ctx.req.headers.range || '');
    if (range && size > 0) {
      let start = range[1] === '' ? Math.max(0, size - Number(range[2])) : Number(range[1]);
      let end = range[1] !== '' && range[2] !== '' ? Number(range[2]) : size - 1;
      end = Math.min(end, size - 1);
      if (start > end) {
        ctx.res.writeHead(416, { 'Content-Range': `bytes */${size}` });
        ctx.res.end();
      } else {
        ctx.res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
        fs.createReadStream(file, { start, end }).pipe(ctx.res);
      }
    } else {
      ctx.res.writeHead(200, { ...headers, 'Content-Length': size });
      fs.createReadStream(file).pipe(ctx.res);
    }
    ctx.sent = true;
  });

  // =====================================================================
  // Students: join with a team code, take tests
  // =====================================================================
  function takeState(s) {
    const events = q(`SELECT e.id, e.name, e.duration_min, e.status,
        a.id AS attempt_id, a.deadline, a.submitted_at
      FROM events e LEFT JOIN attempts a ON a.event_id = e.id AND a.entry_id = ?
      WHERE e.competition_id = ? AND e.status != 'draft' ORDER BY e.name`).all(s.entry_id, s.competition_id);
    for (const e of events) {
      if (e.attempt_id && e.submitted_at === null && now() > e.deadline + GRACE_MS) e.submitted_at = e.deadline;
      e.state = e.submitted_at !== null ? 'submitted' : e.attempt_id ? 'in_progress' : e.status === 'open' ? 'available' : 'closed';
    }
    return {
      student_name: s.student_name,
      entry: { name: s.entry_name },
      competition: { name: s.competition_name, kind: s.kind },
      events,
    };
  }

  add('POST', '/api/take/join', async (ctx) => {
    rateLimit(`join:${ctx.ip}`, 30, 15 * 60 * 1000);
    const body = await ctx.json();
    const code = str(body.code, 'Code', { min: 1, max: 40 }).toUpperCase().replace(/[^A-Z0-9]/g, '');
    const name = str(body.name, 'Your name', { min: 1, max: 60 }).replace(/\s+/g, ' ');
    const entry = q('SELECT * FROM entries WHERE code = ?').get(code);
    if (!entry) fail(404, 'That code was not recognized. Check it with your coach or tournament director.');
    const token = newToken();
    q('INSERT INTO student_sessions (token_hash, entry_id, student_name, expires_at) VALUES (?,?,?,?)')
      .run(hashToken(token), entry.id, name, now() + STUDENT_SESSION_MS);
    ctx.setCookie(sessionCookie('st', token, STUDENT_SESSION_MS));
    return takeState(requireStudentFromToken(token));
  });
  function requireStudentFromToken(token) {
    return student({ cookies: { st: token } });
  }

  add('GET', '/api/take/me', (ctx) => {
    const s = student(ctx);
    return s ? takeState(s) : { student_name: null };
  });

  add('POST', '/api/take/leave', (ctx) => {
    if (ctx.cookies.st) q('DELETE FROM student_sessions WHERE token_hash = ?').run(hashToken(ctx.cookies.st));
    ctx.setCookie(clearCookie('st'));
    return { ok: true };
  });

  add('GET', '/api/take/events/:id', (ctx) => {
    const s = requireStudent(ctx);
    const event = q('SELECT id, name, instructions, duration_min, status, competition_id FROM events WHERE id = ?').get(ctx.params.id);
    if (!event || event.competition_id !== s.competition_id || event.status === 'draft') fail(404, 'Test not found.');
    const attempt = q('SELECT * FROM attempts WHERE event_id = ? AND entry_id = ?').get(event.id, s.entry_id);
    const count = q('SELECT COUNT(*) AS n FROM questions WHERE event_id = ?').get(event.id).n;
    return {
      event: { id: event.id, name: event.name, instructions: event.instructions, duration_min: event.duration_min, status: event.status, question_count: count },
      attempt: attempt ? finalizeIfExpired(attempt) : null,
      student_name: s.student_name, entry: { name: s.entry_name }, competition: { name: s.competition_name, kind: s.kind },
      now: now(),
    };
  });

  add('POST', '/api/take/events/:id/start', async (ctx) => {
    const s = requireStudent(ctx);
    const body = await ctx.json();
    const event = q('SELECT * FROM events WHERE id = ?').get(ctx.params.id);
    if (!event || event.competition_id !== s.competition_id || event.status === 'draft') fail(404, 'Test not found.');
    let attempt = q('SELECT * FROM attempts WHERE event_id = ? AND entry_id = ?').get(event.id, s.entry_id);
    if (!attempt) {
      if (event.status !== 'open') fail(409, 'This test is not open.');
      const t = now();
      q('INSERT OR IGNORE INTO attempts (event_id, entry_id, started_at, deadline) VALUES (?,?,?,?)')
        .run(event.id, s.entry_id, t, t + event.duration_min * 60000);
      attempt = q('SELECT * FROM attempts WHERE event_id = ? AND entry_id = ?').get(event.id, s.entry_id);
    }
    attempt = finalizeIfExpired(attempt);
    if (attempt.submitted_at !== null) fail(409, 'This test has already been submitted.');
    if (event.status === 'closed') fail(409, 'This test has been closed by the event supervisor.');

    const t = now();
    const ua = String(ctx.req.headers['user-agent'] || '').slice(0, 300);
    q(`INSERT INTO proctor_sessions (attempt_id, student_name, user_agent, ip, started_at, last_seen) VALUES (?,?,?,?,?,?)
       ON CONFLICT (attempt_id, student_name) DO UPDATE SET last_seen = excluded.last_seen, user_agent = excluded.user_agent, ip = excluded.ip`)
      .run(attempt.id, s.student_name, ua, ctx.ip, t, t);
    const ps = q('SELECT * FROM proctor_sessions WHERE attempt_id = ? AND student_name = ?').get(attempt.id, s.student_name);
    const resumed = ps.started_at !== t;
    q('INSERT INTO proctor_events (proctor_session_id, type, detail, at) VALUES (?,?,?,?)')
      .run(ps.id, resumed ? 'resume' : 'start', String(body.environment ?? '').slice(0, 500), t);

    const questions = questionsOf(event.id).map(({ id, position, type, prompt, choices, points, has_image }) =>
      ({ id, position, type, prompt, choices, points, has_image }));
    return {
      attempt: { id: attempt.id, deadline: attempt.deadline, submitted_at: attempt.submitted_at },
      proctor_session_id: ps.id,
      now: t,
      event: { id: event.id, name: event.name, instructions: event.instructions, duration_min: event.duration_min },
      competition: { name: s.competition_name },
      entry: { name: s.entry_name },
      student_name: s.student_name,
      questions,
      answers: answerMap(attempt.id),
    };
  });

  function answerMap(attemptId) {
    const out = {};
    for (const a of q('SELECT question_id, response, updated_by, updated_at FROM answers WHERE attempt_id = ?').all(attemptId)) {
      out[a.question_id] = { response: a.response, updated_by: a.updated_by, updated_at: a.updated_at };
    }
    return out;
  }
  function studentAttempt(s, id) {
    const attempt = q('SELECT * FROM attempts WHERE id = ?').get(id);
    if (!attempt || attempt.entry_id !== s.entry_id) fail(404, 'Test not found.');
    return finalizeIfExpired(attempt);
  }
  function studentProctorSession(s, id) {
    const ps = q('SELECT * FROM proctor_sessions WHERE id = ?').get(id);
    if (!ps || ps.student_name !== s.student_name) fail(404, 'Session not found.');
    const attempt = studentAttempt(s, ps.attempt_id);
    return { ps, attempt };
  }

  add('GET', '/api/take/attempts/:id/state', (ctx) => {
    const s = requireStudent(ctx);
    const attempt = studentAttempt(s, ctx.params.id);
    const event = q('SELECT status FROM events WHERE id = ?').get(attempt.event_id);
    return { now: now(), deadline: attempt.deadline, submitted_at: attempt.submitted_at, event_status: event.status, answers: answerMap(attempt.id) };
  });

  add('PUT', '/api/take/attempts/:id/answers', async (ctx) => {
    const s = requireStudent(ctx);
    const attempt = studentAttempt(s, ctx.params.id);
    if (attempt.submitted_at !== null) fail(409, 'This test has been submitted.');
    if (now() > attempt.deadline + GRACE_MS) fail(409, 'Time is up.');
    const event = q('SELECT status FROM events WHERE id = ?').get(attempt.event_id);
    if (event.status === 'closed') fail(409, 'This test has been closed by the event supervisor.');
    const body = await ctx.json();
    const qid = int(body.question_id, 'question_id', { min: 1 });
    const question = q('SELECT * FROM questions WHERE id = ? AND event_id = ?').get(qid, attempt.event_id);
    if (!question) fail(404, 'Question not found.');
    if (typeof body.response !== 'string' || body.response.length > 20000) fail(400, 'Answer is too long.');
    let response = body.response;
    if (question.type === 'mc' && response !== '') {
      const n = Number(response);
      const choices = JSON.parse(question.choices);
      if (!Number.isInteger(n) || n < 0 || n >= choices.length) fail(400, 'Invalid choice.');
      response = String(n);
    }
    const t = now();
    q(`INSERT INTO answers (attempt_id, question_id, response, updated_at, updated_by) VALUES (?,?,?,?,?)
       ON CONFLICT (attempt_id, question_id) DO UPDATE SET response = excluded.response,
         updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
      .run(attempt.id, qid, response, t, s.student_name);
    return { ok: true, updated_at: t };
  });

  add('POST', '/api/take/attempts/:id/submit', async (ctx) => {
    const s = requireStudent(ctx);
    const attempt = studentAttempt(s, ctx.params.id);
    const body = await ctx.json();
    const t = now();
    if (attempt.submitted_at === null) {
      q('UPDATE attempts SET submitted_at = ? WHERE id = ? AND submitted_at IS NULL').run(Math.min(t, attempt.deadline), attempt.id);
    }
    const ps = q('SELECT id FROM proctor_sessions WHERE attempt_id = ? AND student_name = ?').get(attempt.id, s.student_name);
    if (ps) q('INSERT INTO proctor_events (proctor_session_id, type, detail, at) VALUES (?,?,?,?)')
      .run(ps.id, 'submit', body.reason === 'timeout' ? 'time ran out' : 'submitted by student', t);
    return { ok: true };
  });

  // Integrity events and heartbeat (the page sends a batch every few seconds, possibly empty).
  add('POST', '/api/take/proctor/:id/events', async (ctx) => {
    const s = requireStudent(ctx);
    const { ps, attempt } = studentProctorSession(s, ctx.params.id);
    const body = await ctx.json(256 * 1024);
    const list = Array.isArray(body.events) ? body.events.slice(0, 200) : [];
    const t = now();
    const insert = q('INSERT INTO proctor_events (proctor_session_id, type, detail, duration_ms, at) VALUES (?,?,?,?,?)');
    tx(db, () => {
      if (attempt.submitted_at === null && t - ps.last_seen > HEARTBEAT_GAP_MS) {
        insert.run(ps.id, 'offline', 'no contact from the test page', t - ps.last_seen, ps.last_seen);
      }
      for (const e of list) {
        if (!e || !PROCTOR_EVENTS.has(e.type)) continue;
        const at = Number.isFinite(e.at) && Math.abs(e.at - t) < DAY ? Math.round(e.at) : t;
        const duration = Number.isFinite(e.duration_ms) ? Math.max(0, Math.min(DAY, Math.round(e.duration_ms))) : 0;
        insert.run(ps.id, e.type, String(e.detail ?? '').slice(0, 500), duration, at);
      }
      q('UPDATE proctor_sessions SET last_seen = ? WHERE id = ?').run(t, ps.id);
    });
    const event = q('SELECT status FROM events WHERE id = ?').get(attempt.event_id);
    return { ok: true, now: t, deadline: attempt.deadline, submitted_at: attempt.submitted_at, event_status: event.status };
  });

  // Webcam upload. Chunks are appended in order; `offset` makes retries safe.
  add('POST', '/api/take/proctor/:id/video', async (ctx) => {
    const s = requireStudent(ctx);
    const { ps, attempt } = studentProctorSession(s, ctx.params.id);
    const segment = ctx.query.get('segment') || '';
    const mime = ctx.query.get('mime') || 'video/webm';
    const offset = Number(ctx.query.get('offset'));
    const clipStart = Number(ctx.query.get('start')); // when the browser started recording (server clock)
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(segment)) fail(400, 'Bad segment id.');
    if (!/^video\/[\w.+-]+(;[\w=.,+ -]*)?$/.test(mime) || mime.length > 120) fail(400, 'Bad video type.');
    if (!Number.isInteger(offset) || offset < 0) fail(400, 'Bad offset.');
    // Accept the final chunks for a few minutes after the test ends.
    const end = attempt.submitted_at ?? attempt.deadline;
    if (now() > Math.max(end, attempt.deadline) + 5 * 60 * 1000) fail(409, 'This test has ended.');
    const buf = await readBody(ctx.req, 16 * 1024 * 1024);

    let rec = q('SELECT * FROM recordings WHERE proctor_session_id = ? AND segment = ?').get(ps.id, segment);
    if (!rec) {
      if (offset !== 0) fail(409, 'Unknown segment.');
      const t = now();
      const startedAt = Number.isFinite(clipStart) && clipStart <= t && t - clipStart < 10 * 60 * 1000 ? Math.round(clipStart) : t;
      q('INSERT OR IGNORE INTO recordings (proctor_session_id, segment, mime, bytes, started_at, updated_at) VALUES (?,?,?,0,?,?)')
        .run(ps.id, segment, mime, startedAt, t);
      rec = q('SELECT * FROM recordings WHERE proctor_session_id = ? AND segment = ?').get(ps.id, segment);
    }
    if (offset + buf.length === rec.bytes && buf.length > 0) return { ok: true, bytes: rec.bytes }; // duplicate retry
    if (offset !== rec.bytes) {
      ctx.status = 409;
      return { error: 'Offset mismatch.', bytes: rec.bytes };
    }
    if (rec.bytes + buf.length > 4 * 1024 * 1024 * 1024) fail(413, 'Recording too large.');
    const dir = path.join(RECORDINGS_DIR, String(ps.id));
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, `${segment}.webm`), buf);
    q('UPDATE recordings SET bytes = bytes + ?, updated_at = ? WHERE id = ?').run(buf.length, now(), rec.id);
    return { ok: true, bytes: rec.bytes + buf.length };
  });

  // =====================================================================
  // Dispatcher
  // =====================================================================
  return async function handle(req, res, url, ip) {
    const route = routes.find((r) => r.method === req.method && r.re.test(url.pathname));
    if (!route) {
      const pathMatches = routes.some((r) => r.re.test(url.pathname));
      return sendJson(res, pathMatches ? 405 : 404, { error: pathMatches ? 'Method not allowed' : 'Not found' });
    }
    const m = route.re.exec(url.pathname);
    const params = {};
    route.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));
    const setCookies = [];
    const ctx = {
      req, res, params, ip, query: url.searchParams, cookies: parseCookies(req),
      json: (limit) => readJson(req, limit),
      setCookie: (c) => setCookies.push(c),
      status: 200,
      sent: false,
    };
    try {
      const result = await route.handler(ctx);
      if (ctx.sent) return;
      sendJson(res, ctx.status, result ?? { ok: true }, setCookies.length ? { 'Set-Cookie': setCookies } : {});
    } catch (err) {
      if (res.headersSent) return res.destroy();
      if (err instanceof HttpError) return sendJson(res, err.status, { error: err.message });
      console.error(err);
      sendJson(res, 500, { error: 'Something went wrong on the server.' });
    }
  };
}
