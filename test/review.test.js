import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'secure-review-'));
process.env.DATA_DIR = dataDir;
const { classifyFrame, headTurn, toRanges, voiceRanges, toFlags } = await import('../src/review/classify.js');
const { ffmpegPath, ffmpegAvailable } = await import('../src/review/ffmpeg.js');
const { loadFaceDetector } = await import('../src/review/face.js');
const { analyzeRecording } = await import('../src/review/analyze.js');
const { createServer } = await import('../server.js');

const FACE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/face.jpg'); // public-domain portrait
const hasFfmpeg = ffmpegAvailable();
let video; // synthetic recording, see makeVideo()

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

// ---------------- pure logic ----------------
const face = (x, w, noseShift = 0) => ({
  x, y: 100, w, h: w * 1.2, score: 0.9,
  landmarks: [
    { x: x + w * 0.3, y: 150 }, { x: x + w * 0.7, y: 150 }, // eyes
    { x: x + w * 0.5 + noseShift * w * 0.4, y: 190 }, // nose
    { x: x + w * 0.35, y: 220 }, { x: x + w * 0.65, y: 220 },
  ],
});

test('frame classification', () => {
  assert.equal(classifyFrame([]), 'no_face');
  assert.equal(classifyFrame([face(200, 200)]), 'ok');
  assert.equal(classifyFrame([face(100, 200), face(400, 150)]), 'multiple_faces');
  assert.equal(classifyFrame([face(100, 200), face(400, 20)]), 'ok', 'tiny second detections are ignored');
  assert.ok(headTurn(face(200, 200, 0.2)) < 0.45);
  assert.equal(classifyFrame([face(200, 200, 0.2)]), 'ok');
  assert.equal(classifyFrame([face(200, 200, 0.6)]), 'turned_away');
});

test('ranges bridge single missed frames and drop short ones', () => {
  const labels = ['ok', 'no_face', 'no_face', 'ok', 'no_face', 'no_face', 'no_face', 'ok', 'ok', 'ok', 'ok', 'multiple_faces', 'ok'];
  const ranges = toRanges(labels.map((label, t) => ({ t, label })), 1);
  assert.deepEqual(ranges.map((r) => [r.label, r.start, r.end]), [['no_face', 1, 7], ['multiple_faces', 11, 12]]);
  const flags = toFlags(ranges);
  assert.deepEqual(flags.map((f) => f.type), ['no_face']); // 1 s of two faces is below the 2 s minimum
});

test('voice detection is relative to the quiet level', () => {
  const quiet = Array(200).fill(-60);
  const loud = Array(100).fill(-25); // 5 s at 50 ms windows
  const ranges = voiceRanges([...quiet, ...loud, ...quiet], 0.05);
  assert.equal(ranges.length, 1);
  assert.ok(Math.abs(ranges[0].start - 10) < 0.1 && Math.abs(ranges[0].end - 15) < 0.1);
  assert.equal(toFlags(ranges)[0].type, 'voice');
  assert.deepEqual(voiceRanges(Array(300).fill(-70), 0.05), [], 'steady room noise is not talking');
});

// ---------------- real video ----------------
/** 30 s: face (0-8), nobody (8-16), two faces (16-22), face with loud sound (22-30). */
function makeVideo(dir) {
  const ff = ffmpegPath();
  const parts = [
    ['face', 8, `[0]scale=-2:400,pad=640:480:(ow-iw)/2:40:gray`, false],
    ['blank', 8, `[0]scale=640:480,drawbox=c=gray:t=fill`, false],
    ['two', 6, `[0][0]hstack,scale=-2:300,pad=640:480:(ow-iw)/2:90:gray`, false],
    ['loud', 8, `[0]scale=-2:400,pad=640:480:(ow-iw)/2:40:gray`, true],
  ];
  const list = [];
  for (const [name, dur, vf, loud] of parts) {
    const out = path.join(dir, `${name}.webm`);
    const audio = loud ? `sine=frequency=330:sample_rate=48000` : `anoisesrc=color=pink:amplitude=0.002:sample_rate=48000`;
    const r = spawnSync(ff, ['-loglevel', 'error', '-y', '-loop', '1', '-framerate', '15', '-i', FACE, '-f', 'lavfi', '-i', audio,
      '-filter_complex', `${vf},format=yuv420p[v]`, '-map', '[v]', '-map', '1:a', '-t', String(dur),
      '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '300k', '-c:a', 'libopus', '-b:a', '32k', out]);
    assert.equal(r.status, 0, String(r.stderr));
    list.push(`file '${out}'`);
  }
  fs.writeFileSync(path.join(dir, 'list.txt'), list.join('\n'));
  const final = path.join(dir, 'recording.webm');
  const r = spawnSync(ff, ['-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', path.join(dir, 'list.txt'), '-c', 'copy', final]);
  assert.equal(r.status, 0, String(r.stderr));
  return final;
}

before(() => {
  if (hasFfmpeg) video = makeVideo(fs.mkdtempSync(path.join(dataDir, 'video-')));
});

const near = (actual, expected, tol = 1.5) => Math.abs(actual - expected) <= tol;

test('scanning a recording finds each problem at the right time', { skip: !hasFfmpeg && 'ffmpeg not available' }, async () => {
  const detector = await loadFaceDetector();
  const { flags, duration_s } = await analyzeRecording(video, detector, { fps: 2 });
  assert.ok(near(duration_s, 30), `duration ${duration_s}`);
  const byType = Object.fromEntries(flags.map((f) => [f.type, f]));
  assert.deepEqual(Object.keys(byType).sort(), ['multiple_faces', 'no_face', 'voice'], JSON.stringify(flags));
  assert.ok(near(byType.no_face.start_s, 8) && near(byType.no_face.end_s, 16), JSON.stringify(byType.no_face));
  assert.ok(near(byType.multiple_faces.start_s, 16) && near(byType.multiple_faces.end_s, 22), JSON.stringify(byType.multiple_faces));
  assert.ok(near(byType.voice.start_s, 22) && near(byType.voice.end_s, 30), JSON.stringify(byType.voice));
});

// ---------------- end to end through the server ----------------
test('the worker scans recordings once the test is over', { skip: !hasFfmpeg && 'ffmpeg not available' }, async () => {
  const server = createServer({ reviewOptions: { log: { info() {}, warn: console.warn, error: console.error } } });
  await new Promise((r) => server.listen(0, r));
  server.review.stop(); // drive it by hand
  const base = `http://127.0.0.1:${server.address().port}`;
  const jar = { staff: '', student: '' };
  const call = async (who, method, url, body, raw) => {
    const headers = { Cookie: jar[who] };
    if (raw) headers['Content-Type'] = 'application/octet-stream';
    else if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(base + url, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
    for (const c of res.headers.getSetCookie()) jar[who] = c.split(';')[0];
    const text = await res.text();
    try { return { status: res.status, data: JSON.parse(text), headers: res.headers }; } catch { return { status: res.status, data: text, headers: res.headers }; }
  };
  try {
    await call('staff', 'POST', '/api/auth/signup', { email: 'td@x.org', name: 'TD', password: 'password123', role: 'director' });
    const { data: { id: compId } } = await call('staff', 'POST', '/api/competitions', { kind: 'invitational', name: 'Inv' });
    const { data: { id: eventId } } = await call('staff', 'POST', `/api/competitions/${compId}/events`, { name: 'Ecology', duration_min: 10 });
    await call('staff', 'POST', `/api/events/${eventId}/questions`, { type: 'short' });
    await call('staff', 'PATCH', `/api/events/${eventId}`, { status: 'open' });
    await call('staff', 'POST', `/api/competitions/${compId}/entries`, { names: ['Team A'] });
    const { data: { entries: [entry] } } = await call('staff', 'GET', `/api/competitions/${compId}`);

    await call('student', 'POST', '/api/take/join', { code: entry.code, name: 'Ana' });
    const { data: start } = await call('student', 'POST', `/api/take/events/${eventId}/start`, {});
    const bytes = fs.readFileSync(video);
    const clipStart = Date.now() - 1000;
    const half = Math.floor(bytes.length / 2);
    const seg = 'clip0000000001';
    const up = (from, to) => call('student', 'POST',
      `/api/take/proctor/${start.proctor_session_id}/video?segment=${seg}&offset=${from}&mime=video%2Fwebm&start=${clipStart}`, undefined, bytes.subarray(from, to));
    assert.equal((await up(0, half)).status, 200);
    assert.equal((await up(half, bytes.length)).status, 200);

    // Not scanned while the test is still running.
    const later = () => Date.now() + 5 * 60 * 1000;
    assert.equal(await server.review.runOnce({ now: later }), 0);

    await call('student', 'POST', `/api/take/attempts/${start.attempt.id}/submit`, {});
    // Not scanned until uploads have settled.
    assert.equal(await server.review.runOnce(), 0);
    let results = await call('staff', 'GET', `/api/events/${eventId}/results`);
    assert.equal(results.data.rows[0].ai_pending, 1);
    assert.equal(results.data.review.available, true);

    assert.equal(await server.review.runOnce({ now: later }), 1);
    assert.equal(await server.review.runOnce({ now: later }), 0, 'each clip is scanned once');

    results = await call('staff', 'GET', `/api/events/${eventId}/results`);
    assert.equal(results.data.rows[0].ai_pending, 0);
    assert.equal(results.data.rows[0].ai_flags, 3);

    const { data: sub } = await call('staff', 'GET', `/api/attempts/${start.attempt.id}`);
    const s = sub.sessions[0];
    assert.equal(s.recordings[0].review, 'done');
    assert.equal(s.recordings[0].started_at, clipStart);
    assert.deepEqual(s.ai_flags.map((f) => f.type), ['no_face', 'multiple_faces', 'voice']);
    assert.ok(near((s.ai_flags[0].at - clipStart) / 1000, 8), 'flag times map onto the clock');

    // The seekable copy is served once scanned.
    const rec = await fetch(`${base}/api/recordings/${s.recordings[0].id}`, { headers: { Cookie: jar.staff, Range: 'bytes=0-99' } });
    assert.equal(rec.status, 206);
    assert.ok(fs.existsSync(path.join(dataDir, 'recordings', String(start.proctor_session_id), `${seg}.seek.webm`)));
  } finally {
    server.close();
  }
});
