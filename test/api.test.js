import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'secure-test-'));
process.env.DATA_DIR = dataDir;
const { createServer } = await import('../server.js');

let server;
let base;

before(async () => {
  server = createServer({ aiReview: false });
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** A tiny cookie-keeping client. */
function client() {
  let jar = {};
  return async function call(method, url, body, { raw, type } = {}) {
    const headers = { Cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ') };
    let payload;
    if (raw !== undefined) {
      headers['Content-Type'] = type || 'application/octet-stream';
      payload = raw;
    } else if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(base + url, { method, headers, body: payload });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      jar[pair.slice(0, i)] = pair.slice(i + 1);
    }
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
  };
}

test('full competition flow', async () => {
  const director = client();
  const coach = client();
  const sup = client();
  const other = client();

  // --- accounts ---
  assert.equal((await director('POST', '/api/auth/signup', { email: 'TD@school.org', name: 'Dana', password: 'password123', role: 'director' })).status, 200);
  assert.equal((await coach('POST', '/api/auth/signup', { email: 'coach@school.org', name: 'Coach', password: 'password123', role: 'coach' })).status, 200);
  assert.equal((await other('POST', '/api/auth/signup', { email: 'other@school.org', name: 'Other', password: 'password123', role: 'supervisor' })).status, 200);
  assert.equal((await director('POST', '/api/auth/signup', { email: 'td@school.org', name: 'Dup', password: 'password123', role: 'director' })).status, 409);
  assert.equal((await director('POST', '/api/auth/signup', { email: 'x@y.org', name: 'Short', password: 'short', role: 'director' })).status, 400);

  // Role limits on what each account can create.
  assert.equal((await coach('POST', '/api/competitions', { kind: 'invitational', name: 'Nope' })).status, 403);
  assert.equal((await other('POST', '/api/competitions', { kind: 'mock', name: 'Nope' })).status, 403);
  assert.equal((await coach('POST', '/api/competitions', { kind: 'tryout', name: 'Tryouts' })).status, 200);
  const comp = await director('POST', '/api/competitions', { kind: 'invitational', name: 'Lakeside Invitational' });
  assert.equal(comp.status, 200);
  const compId = comp.data.id;

  // Others cannot see it.
  assert.equal((await coach('GET', `/api/competitions/${compId}`)).status, 404);

  // --- events, supervisors, entries ---
  const ev = await director('POST', `/api/competitions/${compId}/events`, { name: 'Anatomy', duration_min: 30 });
  const eventId = ev.data.id;
  const ev2 = await director('POST', `/api/competitions/${compId}/events`, { name: 'Geology', duration_min: 30 });
  assert.equal((await director('POST', `/api/events/${eventId}/supervisors`, { email: 'Sup@School.org' })).status, 200);
  await director('POST', `/api/competitions/${compId}/entries`, { names: ['Team A', 'Team B', ' ', 'Team C'] });
  const detail = await director('GET', `/api/competitions/${compId}`);
  assert.equal(detail.data.entries.length, 3);
  const [teamA, teamB] = detail.data.entries;
  assert.match(teamA.code, /^[A-Z2-9]{8}$/);

  // Supervisor signs up after being invited, and sees only their event.
  await sup('POST', '/api/auth/signup', { email: 'sup@school.org', name: 'Sam', password: 'password123', role: 'supervisor' });
  const dash = await sup('GET', '/api/dashboard');
  assert.deepEqual(dash.data.supervised.map((e) => e.id), [eventId]);
  assert.equal((await sup('GET', `/api/events/${ev2.data.id}`)).status, 404);
  assert.equal((await sup('GET', `/api/competitions/${compId}`)).status, 404);
  assert.equal((await other('GET', `/api/events/${eventId}`)).status, 404);
  assert.equal((await sup('POST', `/api/events/${eventId}/supervisors`, { email: 'friend@x.org' })).status, 403);

  // --- writing the test ---
  assert.equal((await sup('PATCH', `/api/events/${eventId}`, { status: 'open' })).status, 400); // no questions yet
  const q1 = (await sup('POST', `/api/events/${eventId}/questions`, { type: 'mc' })).data.question;
  await sup('PATCH', `/api/questions/${q1.id}`, { prompt: 'Largest organ?', choices: ['Heart', 'Skin', 'Liver'], answer: '1', points: 2 });
  const q2 = (await sup('POST', `/api/events/${eventId}/questions`, { type: 'short' })).data.question;
  await sup('PATCH', `/api/questions/${q2.id}`, { prompt: 'Bone of the thigh?', answer: 'femur\nthigh bone', points: 1 });
  const q3 = (await sup('POST', `/api/events/${eventId}/questions`, { type: 'long' })).data.question;
  await sup('PATCH', `/api/questions/${q3.id}`, { prompt: 'Explain homeostasis.', answer: 'Mentions feedback loops', points: 5 });
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4f40000000049454e44ae426082', 'hex');
  assert.equal((await sup('PUT', `/api/questions/${q1.id}/image`, undefined, { raw: png, type: 'image/png' })).status, 200);
  assert.equal((await sup('PATCH', `/api/events/${eventId}`, { status: 'open' })).status, 200);

  // --- students ---
  const alice = client();
  const bob = client();
  const carol = client();
  assert.equal((await alice('POST', '/api/take/join', { code: 'WRONG123', name: 'Alice' })).status, 404);
  const join = await alice('POST', '/api/take/join', { code: teamA.code.toLowerCase(), name: 'Alice' });
  assert.equal(join.status, 200);
  assert.deepEqual(join.data.events.map((e) => [e.name, e.state]), [['Anatomy', 'available']]); // draft Geology hidden
  await bob('POST', '/api/take/join', { code: teamA.code, name: 'Bob' });
  await carol('POST', '/api/take/join', { code: teamB.code, name: 'Carol' });

  // Images are private before the attempt starts.
  assert.equal((await alice('GET', `/api/questions/${q1.id}/image`)).status, 404);

  const start = await alice('POST', `/api/take/events/${eventId}/start`, { environment: 'test' });
  assert.equal(start.status, 200);
  const attemptId = start.data.attempt.id;
  assert.equal(start.data.questions.length, 3);
  for (const q of start.data.questions) assert.equal(q.answer, undefined, 'answer key must not reach students');
  assert.ok(start.data.attempt.deadline - start.data.now <= 30 * 60000);
  assert.equal((await alice('GET', `/api/questions/${q1.id}/image`)).status, 200);

  // Partner joins the same attempt with the same deadline.
  const startB = await bob('POST', `/api/take/events/${eventId}/start`, {});
  assert.equal(startB.data.attempt.id, attemptId);
  assert.equal(startB.data.attempt.deadline, start.data.attempt.deadline);
  assert.notEqual(startB.data.proctor_session_id, start.data.proctor_session_id);

  // Another team cannot touch this attempt.
  assert.equal((await carol('PUT', `/api/take/attempts/${attemptId}/answers`, { question_id: q1.id, response: '0' })).status, 404);
  assert.equal((await carol('GET', `/api/take/attempts/${attemptId}/state`)).status, 404);
  assert.equal((await carol('POST', `/api/take/proctor/${start.data.proctor_session_id}/events`, { events: [] })).status, 404);

  // Answers, shared between partners.
  assert.equal((await alice('PUT', `/api/take/attempts/${attemptId}/answers`, { question_id: q1.id, response: '1' })).status, 200);
  assert.equal((await alice('PUT', `/api/take/attempts/${attemptId}/answers`, { question_id: q1.id, response: '9' })).status, 400);
  await bob('PUT', `/api/take/attempts/${attemptId}/answers`, { question_id: q2.id, response: '  Femur. ' });
  await bob('PUT', `/api/take/attempts/${attemptId}/answers`, { question_id: q3.id, response: 'Negative feedback keeps things stable.' });
  const st = await alice('GET', `/api/take/attempts/${attemptId}/state`);
  assert.equal(st.data.answers[q2.id].response, '  Femur. ');
  assert.equal(st.data.answers[q2.id].updated_by, 'Bob');

  // Proctoring events and webcam upload (resumable by offset).
  const pid = start.data.proctor_session_id;
  const evs = await alice('POST', `/api/take/proctor/${pid}/events`, { events: [
    { type: 'fullscreen_exit' }, { type: 'away', duration_ms: 12000, detail: 'switched tab' }, { type: 'paste_attempt' }, { type: 'bogus' },
  ] });
  assert.equal(evs.status, 200);
  const seg = 'abcdef1234567890';
  const v1 = await alice('POST', `/api/take/proctor/${pid}/video?segment=${seg}&offset=0&mime=video%2Fwebm`, undefined, { raw: Buffer.from('chunk-one') });
  assert.equal(v1.data.bytes, 9);
  const dup = await alice('POST', `/api/take/proctor/${pid}/video?segment=${seg}&offset=0&mime=video%2Fwebm`, undefined, { raw: Buffer.from('chunk-one') });
  assert.equal(dup.data.bytes, 9); // retry is harmless
  const gap = await alice('POST', `/api/take/proctor/${pid}/video?segment=${seg}&offset=100&mime=video%2Fwebm`, undefined, { raw: Buffer.from('x') });
  assert.equal(gap.status, 409);
  await alice('POST', `/api/take/proctor/${pid}/video?segment=${seg}&offset=9&mime=video%2Fwebm`, undefined, { raw: Buffer.from('-two') });
  assert.equal((await bob('POST', `/api/take/proctor/${pid}/video?segment=${seg}&offset=13`, undefined, { raw: Buffer.from('x') })).status, 404); // not Bob's session

  // Submit, then no more edits.
  assert.equal((await bob('POST', `/api/take/attempts/${attemptId}/submit`, {})).status, 200);
  assert.equal((await alice('PUT', `/api/take/attempts/${attemptId}/answers`, { question_id: q1.id, response: '0' })).status, 409);
  assert.equal((await alice('POST', `/api/take/events/${eventId}/start`, {})).status, 409);

  // --- grading ---
  const sub = await sup('GET', `/api/attempts/${attemptId}`);
  assert.equal(sub.status, 200);
  assert.equal(sub.data.score, 3); // MC 2 + short 1; long ungraded
  assert.equal(sub.data.ungraded, 1);
  assert.equal(sub.data.max, 8);
  const aliceSession = sub.data.sessions.find((s) => s.student_name === 'Alice');
  assert.equal(aliceSession.away_ms, 12000);
  assert.equal(aliceSession.flags, 3);
  assert.equal(aliceSession.recordings[0].bytes, 13);
  const video = await sup('GET', `/api/recordings/${aliceSession.recordings[0].id}`);
  assert.equal(video.data, 'chunk-one-two');
  assert.equal((await other('GET', `/api/recordings/${aliceSession.recordings[0].id}`)).status, 404);

  assert.equal((await sup('POST', `/api/attempts/${attemptId}/grade`, { question_id: q3.id, points: 6 })).status, 400);
  await sup('POST', `/api/attempts/${attemptId}/grade`, { question_id: q3.id, points: 4 });
  const graded = await sup('GET', `/api/attempts/${attemptId}`);
  assert.equal(graded.data.score, 7);
  assert.equal(graded.data.ungraded, 0);

  // Team B takes it and scores lower.
  const startC = await carol('POST', `/api/take/events/${eventId}/start`, {});
  await carol('PUT', `/api/take/attempts/${startC.data.attempt.id}/answers`, { question_id: q1.id, response: '0' });
  await carol('POST', `/api/take/attempts/${startC.data.attempt.id}/submit`, {});

  const results = await sup('GET', `/api/events/${eventId}/results`);
  assert.deepEqual(results.data.rows.map((r) => [r.entry_name, r.rank, r.score]),
    [['Team A', 1, 7], ['Team B', 2, 0], ['Team C', null, null]]);

  const standings = await director('GET', `/api/competitions/${compId}/standings`);
  assert.deepEqual(standings.data.rows.map((r) => [r.entry_name, r.total, r.rank]),
    [['Team A', 1, 1], ['Team B', 2, 2], ['Team C', 4, 3]]);
  assert.equal((await sup('GET', `/api/competitions/${compId}/standings`)).status, 404);

  // Extending time reopens the attempt.
  await director('POST', `/api/attempts/${attemptId}/extend`, { minutes: 5 });
  assert.equal((await alice('PUT', `/api/take/attempts/${attemptId}/answers`, { question_id: q1.id, response: '0' })).status, 200);

  // Closing the event stops saving.
  await sup('PATCH', `/api/events/${eventId}`, { status: 'closed' });
  assert.equal((await alice('PUT', `/api/take/attempts/${attemptId}/answers`, { question_id: q1.id, response: '1' })).status, 409);

  // New code signs out students using the old one.
  await director('POST', `/api/entries/${teamA.id}/new-code`);
  assert.equal((await alice('GET', `/api/take/attempts/${attemptId}/state`)).status, 401);

  // Entries with attempts cannot be removed; deleting the competition removes recordings.
  assert.equal((await director('DELETE', `/api/entries/${teamA.id}`)).status, 409);
  assert.equal((await director('DELETE', `/api/competitions/${compId}`)).status, 200);
  assert.equal(fs.existsSync(path.join(dataDir, 'recordings', String(pid))), false);
});

test('expired attempts are submitted at the deadline', async () => {
  const coach = client();
  await coach('POST', '/api/auth/signup', { email: 'c2@school.org', name: 'C2', password: 'password123', role: 'coach' });
  const { data: { id: compId } } = await coach('POST', '/api/competitions', { kind: 'tryout', name: 'Fall tryouts' });
  const { data: { id: eventId } } = await coach('POST', `/api/competitions/${compId}/events`, { name: 'Chem', duration_min: 1 });
  const { data: { question } } = await coach('POST', `/api/events/${eventId}/questions`, { type: 'short' });
  await coach('PATCH', `/api/events/${eventId}`, { status: 'open' });
  await coach('POST', `/api/competitions/${compId}/entries`, { names: ['Jordan'] });
  const { data: { entries: [entry] } } = await coach('GET', `/api/competitions/${compId}`);

  const s = client();
  await s('POST', '/api/take/join', { code: entry.code, name: 'Jordan' });
  const start = await s('POST', `/api/take/events/${eventId}/start`, {});
  // Move the deadline into the past.
  server.db.prepare('UPDATE attempts SET deadline = ? WHERE id = ?').run(Date.now() - 60000, start.data.attempt.id);
  const put = await s('PUT', `/api/take/attempts/${start.data.attempt.id}/answers`, { question_id: question.id, response: 'late' });
  assert.equal(put.status, 409);
  const st = await s('GET', `/api/take/attempts/${start.data.attempt.id}/state`);
  assert.ok(st.data.submitted_at);
});

test('pages and security headers', async () => {
  for (const page of ['/', '/login', '/signup', '/dashboard', '/take', '/exam', '/event', '/competition', '/submission', '/standings']) {
    const res = await fetch(base + page);
    assert.equal(res.status, 200, page);
    assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
  }
  assert.equal((await fetch(base + '/../server.js')).status, 404);
  assert.equal((await fetch(base + '/%2e%2e/server.js')).status, 404);
  // JSON content type is required (blocks cross-site form posts).
  const res = await fetch(base + '/api/auth/login', { method: 'POST', body: 'email=a&password=b', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  assert.equal(res.status, 415);
});
