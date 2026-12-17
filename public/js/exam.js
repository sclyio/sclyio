// The proctored test page.
//
// Rules enforced here: full screen, window focus, webcam on, no copy/paste/print,
// screenshot keys reported. Whenever a rule is broken the test is covered and
// the event is reported to the server, which keeps the log and the deadline.
import { api, el, $, param, fill, add } from './common.js';

const eventId = param('event');
const pre = $('#pre');

const state = {
  phase: 'pre', // pre | testing | done
  info: null,
  exam: null, // payload from /start
  stream: null,
  recorder: null,
  clockOffset: 0, // server time - local time
  awaySince: null,
  awayReason: '',
  cameraOk: false,
  closedBySupervisor: false,
  eventQueue: [],
  answerEls: new Map(), // question id -> {set(value), get(), focused(), byEl}
  dirty: new Set(), // question ids with edits not yet saved
  saveTimers: new Map(),
  saving: 0,
  saveFailed: false,
};

// =====================================================================
// Step 1: checks and consent
// =====================================================================
async function init() {
  let info;
  try {
    info = await api('GET', `/api/take/events/${eventId}`);
  } catch (err) {
    if (err.status === 401) location.href = '/take';
    return fill(pre, el('p.error', err.message), el('a', { href: '/take' }, 'Back'));
  }
  state.info = info;
  const { event, attempt } = info;
  if (attempt?.submitted_at) return showDone('This test has already been submitted.', false);
  if (!attempt && event.status !== 'open') {
    return fill(pre, el('h1', event.name), el('p', 'This test is not open.'), el('a', { href: '/take' }, 'Back'));
  }

  const supportsFullscreen = !!document.documentElement.requestFullscreen;
  const supportsCamera = !!navigator.mediaDevices?.getUserMedia;
  const supportsRecorder = typeof MediaRecorder !== 'undefined';
  const preview = el('video.cam-preview', { autoplay: true, muted: true, playsinline: true });
  const camStatus = el('span');
  const agree = el('input', { type: 'checkbox', id: 'agree' });
  const startBtn = el('button', { type: 'button', disabled: true }, attempt ? 'Enter full screen and rejoin' : 'Enter full screen and start');
  const err = el('p.error');
  const refresh = () => (startBtn.disabled = !(state.cameraOk && agree.checked));
  agree.addEventListener('change', refresh);

  const camBtn = el('button.secondary', { type: 'button', onclick: async () => {
    err.textContent = '';
    try {
      await startCamera();
      preview.srcObject = state.stream;
      fill(camStatus, el('span.ok', ' ✓ Camera on'), state.stream.getAudioTracks().length ? '' : el('span.muted', ' (no microphone found)'));
      camBtn.hidden = true;
      refresh();
    } catch (e) {
      fill(camStatus, el('span.bad', ' ✗ Camera blocked'));
      err.textContent = 'Allow camera access in your browser (the camera icon in the address bar), then try again.';
    }
  } }, 'Turn on camera');

  startBtn.addEventListener('click', () => {
    // requestFullscreen must be called directly in the click handler.
    const fs = document.documentElement.requestFullscreen({ navigationUI: 'hide' }).catch(() => null);
    begin(fs).catch((e) => {
      err.textContent = e.message;
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    });
  });

  const missing = [
    !supportsFullscreen && 'full screen',
    !supportsCamera && 'camera access',
    !supportsRecorder && 'video recording',
  ].filter(Boolean);

  fill(pre, 
    el('p.small', el('a', { href: '/take' }, '← All tests')),
    el('h1', event.name),
    el('p.muted', `${info.competition.name} · ${info.entry.name} · ${info.student_name}`),
    el('p', `${event.duration_min} minutes · ${event.question_count} questions`),
    attempt ? el('p.notice', `Your team has already started. Time left: ${fmtLeft(attempt.deadline - info.now)}. You are rejoining the same test.`) : null,
    event.instructions ? el('div.card', el('h3', { style: 'margin-top:0' }, 'Instructions'), el('div', { style: 'white-space:pre-wrap' }, event.instructions)) : null,
    el('div.card',
      el('h3', { style: 'margin-top:0' }, 'Rules'),
      el('ul.small.checks',
        el('li', 'The test runs in full screen. If you leave full screen, switch tabs or switch apps, the test is hidden and your supervisor is told how long you were away.'),
        el('li', 'Your webcam and microphone record the whole test. Stay in view. After the test, the recording is scanned automatically for times when you were out of view, another person was in view, or someone was talking. A supervisor reviews anything it finds.'),
        el('li', 'Copying, pasting, right-clicking and printing are blocked. Screenshot keys are reported. Every page is watermarked with your name.'),
        el('li', 'Answers save automatically. If your computer crashes, come back to this page to rejoin. The timer keeps running.'),
        el('li', 'The test is submitted automatically when time runs out.'),
      )),
    missing.length
      ? el('p.error', `This browser does not support ${missing.join(', ')}. Use Chrome, Edge or Firefox on a laptop or desktop computer.`)
      : el('div.card',
        el('h3', { style: 'margin-top:0' }, 'Camera check'),
        preview,
        el('div.row', { style: 'margin-top:.5rem' }, camBtn, camStatus),
        el('label.inline', { style: 'margin-top:1rem' }, agree, 'I agree to be recorded and to follow these rules.'),
        el('div', { style: 'margin-top:1rem' }, startBtn),
        err),
  );
}

async function startCamera() {
  const video = { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 15 } };
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video, audio: true });
  } catch (e) {
    if (e.name === 'NotAllowedError') throw e;
    stream = await navigator.mediaDevices.getUserMedia({ video }); // no microphone
  }
  state.stream = stream;
  state.cameraOk = true;
  for (const track of stream.getVideoTracks()) {
    track.addEventListener('ended', () => {
      state.cameraOk = false;
      report('camera_lost', 'camera turned off or unplugged');
      updateShield();
    });
  }
}

// =====================================================================
// Step 2: the test
// =====================================================================
async function begin(fullscreenPromise) {
  await fullscreenPromise;
  if (!document.fullscreenElement) throw new Error('Full screen was blocked. Click the button again and allow full screen.');
  const environment = [
    `screen ${screen.width}x${screen.height}`,
    screen.isExtended ? 'multiple displays' : '',
    navigator.platform || '',
  ].filter(Boolean).join(', ');
  const exam = await api('POST', `/api/take/events/${eventId}/start`, { environment });
  state.exam = exam;
  state.clockOffset = exam.now - Date.now();
  state.phase = 'testing';

  pre.hidden = true;
  $('#test').hidden = false;
  document.body.classList.add('locked');
  $('#bar-event').textContent = exam.event.name;
  $('#bar-who').textContent = `· ${exam.entry.name} · ${exam.student_name}`;
  $('#cam').srcObject = state.stream;
  fillWatermark();
  renderQuestions();

  report('fullscreen_enter');
  report('camera_started', state.stream.getAudioTracks().length ? 'camera and microphone' : 'camera only (no microphone)');
  if (screen.isExtended) report('extended_display', 'more than one display connected');

  startRecording();
  installGuards();
  setInterval(tickTimer, 500);
  setInterval(heartbeat, 5000);
  setInterval(pollAnswers, 5000);
  heartbeat();
  updateShield();
}

function renderQuestions() {
  const root = $('#questions');
  fill(root);
  const answers = state.exam.answers;
  state.exam.questions.forEach((q, i) => {
    const by = el('span.by');
    let control;
    let entry;
    if (q.type === 'mc') {
      const name = `q${q.id}`;
      const radios = q.choices.map((c, ci) => el('input', { type: 'radio', name, value: String(ci) }));
      control = el('div', q.choices.map((c, ci) => el('label.opt', radios[ci], el('strong', `${String.fromCharCode(65 + ci)}.`), el('span', c))));
      radios.forEach((r) => r.addEventListener('change', () => queueSave(q.id, 0)));
      entry = {
        get: () => radios.find((r) => r.checked)?.value ?? '',
        set: (v) => radios.forEach((r) => (r.checked = r.value === v)),
        focused: () => false,
      };
      control.append(el('button.link.small', { type: 'button', onclick: () => { entry.set(''); queueSave(q.id, 0); } }, 'Clear answer'));
    } else {
      const input = q.type === 'short'
        ? el('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: 'Your answer' })
        : el('textarea', { rows: 6, spellcheck: 'false', placeholder: 'Your answer' });
      input.addEventListener('input', () => queueSave(q.id, 800));
      input.addEventListener('blur', () => flushOne(q.id));
      control = input;
      entry = { get: () => input.value, set: (v) => (input.value = v), focused: () => document.activeElement === input };
    }
    entry.by = by;
    state.answerEls.set(q.id, entry);
    const a = answers[q.id];
    if (a) {
      entry.set(a.response);
      showBy(q.id, a.updated_by);
    }
    add(root, el('section.exam-question',
      el('div.qhead', el('strong', `Question ${i + 1}`), el('span', `${q.points} pt${q.points === 1 ? '' : 's'}`)),
      el('div.prompt', q.prompt),
      q.has_image ? el('img.q-image', { src: `/api/questions/${q.id}/image`, alt: `Figure for question ${i + 1}`, draggable: 'false' }) : null,
      control,
      by,
    ));
  });
  add(root, el('p.muted.small', { style: 'text-align:center;margin:2rem 0 6rem' }, 'End of test. Use the Submit button at the top when your team is done.'));
}

function showBy(qid, who) {
  const e = state.answerEls.get(qid);
  if (e) e.by.textContent = who && who !== state.exam.student_name ? `Answered by ${who}` : '';
}

function fillWatermark() {
  const text = `${state.exam.student_name} · ${state.exam.entry.name} · ${state.exam.event.name}`;
  const wm = $('#watermark');
  fill(wm, ...Array.from({ length: 80 }, () => el('span', text)));
}

// ---------------- saving answers ----------------
function queueSave(qid, delay) {
  if (state.phase !== 'testing') return;
  state.dirty.add(qid);
  setSaveState();
  clearTimeout(state.saveTimers.get(qid));
  state.saveTimers.set(qid, setTimeout(() => saveOne(qid), delay));
}
function flushOne(qid) {
  if (state.saveTimers.has(qid) && state.dirty.has(qid)) {
    clearTimeout(state.saveTimers.get(qid));
    saveOne(qid);
  }
}
async function saveOne(qid) {
  state.saveTimers.delete(qid);
  const value = state.answerEls.get(qid).get();
  state.saving++;
  setSaveState();
  try {
    await api('PUT', `/api/take/attempts/${state.exam.attempt.id}/answers`, { question_id: qid, response: value });
    // Only clear dirty if nothing changed while saving.
    if (state.answerEls.get(qid).get() === value && !state.saveTimers.has(qid)) state.dirty.delete(qid);
    state.saveFailed = false;
    showBy(qid, state.exam.student_name);
  } catch (err) {
    if (err.status === 409) return finish(err.message);
    state.saveFailed = true;
    state.saveTimers.set(qid, setTimeout(() => saveOne(qid), 3000)); // retry
  } finally {
    state.saving--;
    setSaveState();
  }
}
async function flushAll() {
  for (const qid of [...state.dirty]) {
    clearTimeout(state.saveTimers.get(qid));
    state.saveTimers.delete(qid);
    await saveOne(qid).catch(() => {});
  }
}
function setSaveState() {
  $('#save-state').textContent = state.saveFailed ? '⚠ Not saved — check your connection, retrying…'
    : state.saving || state.dirty.size ? 'Saving…' : 'All answers saved';
}

/** Pick up a partner's answers. Never overwrite what this student is editing. */
async function pollAnswers() {
  if (state.phase !== 'testing') return;
  try {
    const s = await api('GET', `/api/take/attempts/${state.exam.attempt.id}/state`);
    applyServerState(s);
    for (const [qid, a] of Object.entries(s.answers)) {
      const id = Number(qid);
      const e = state.answerEls.get(id);
      if (!e || state.dirty.has(id) || e.focused()) continue;
      if (e.get() !== a.response) e.set(a.response);
      showBy(id, a.updated_by);
    }
  } catch (err) {
    if (err.status === 401) finish('Your session ended.');
  }
}

function applyServerState(s) {
  state.clockOffset = s.now - Date.now();
  state.exam.attempt.deadline = s.deadline;
  if (s.submitted_at) finish('Your team has submitted this test.');
  else if (s.event_status === 'closed') {
    state.closedBySupervisor = true;
    finish('The event supervisor has closed this test.');
  }
}

// ---------------- timer ----------------
function tickTimer() {
  if (state.phase !== 'testing') return;
  const left = state.exam.attempt.deadline - (Date.now() + state.clockOffset);
  const t = $('#timer');
  t.textContent = fmtLeft(left);
  t.classList.toggle('low', left < 5 * 60 * 1000);
  if (left <= 0) submit('timeout');
}
function fmtLeft(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${pad(m)}:${pad(s % 60)}`;
}

// ---------------- submitting ----------------
$('#submit-btn').addEventListener('click', () => {
  const unanswered = [...state.answerEls.values()].filter((e) => e.get().trim() === '').length;
  confirmBox(
    'Submit the test?',
    `This submits for your whole team and cannot be undone.${unanswered ? ` ${unanswered} question(s) are unanswered.` : ''}`,
    () => submit('student'),
  );
});

let submitting = false;
async function submit(reason) {
  if (submitting || state.phase !== 'testing') return;
  submitting = true;
  await flushAll();
  try {
    await api('POST', `/api/take/attempts/${state.exam.attempt.id}/submit`, { reason });
  } catch { /* the server also closes the test at the deadline */ }
  finish(reason === 'timeout' ? 'Time is up. Your answers were submitted.' : 'Your test was submitted.');
}

// =====================================================================
// Step 3: done
// =====================================================================
async function finish(message) {
  if (state.phase === 'done') return;
  state.phase = 'done';
  await sendEvents().catch(() => {});
  document.body.classList.remove('locked');
  $('#test').hidden = true;
  $('#shield').classList.remove('show');
  $('#confirm').classList.remove('show');
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  showDone(message, true);
  await stopRecording();
  $('#upload-state')?.replaceChildren('Recording uploaded. You may close this window.');
}

function showDone(message, uploading) {
  pre.hidden = true;
  const done = $('#done');
  done.hidden = false;
  fill(done, 
    el('h1', 'Done'),
    el('p', message),
    uploading ? el('p.notice', { id: 'upload-state' }, 'Uploading the last part of your recording. Keep this page open…') : null,
    el('a.button', { href: '/take' }, 'Back to tests'),
  );
}

// =====================================================================
// Webcam recording: chunks every 5 s, uploaded in order, resumable
// =====================================================================
// Each recorder writes its own clip ("segment"). Queue items remember their clip,
// so a camera restart never mixes two clips in one file.
const rec = { queue: [], pumping: false };

function startRecording() {
  const types = ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus', 'video/webm', 'video/mp4'];
  const mimeType = types.find((t) => MediaRecorder.isTypeSupported(t)) || '';
  const recorder = new MediaRecorder(state.stream, { mimeType, videoBitsPerSecond: 300_000, audioBitsPerSecond: 32_000 });
  const clip = {
    id: crypto.randomUUID().replace(/-/g, ''),
    offset: 0,
    mime: recorder.mimeType || mimeType || 'video/webm',
    startedAt: Date.now() + state.clockOffset, // lets reviewers match video time to the clock
  };
  recorder.addEventListener('dataavailable', (e) => {
    if (e.data && e.data.size) {
      rec.queue.push({ blob: e.data, clip });
      pump();
    }
  });
  recorder.addEventListener('error', () => report('recording_error', 'recorder failed'));
  recorder.start(5000);
  state.recorder = recorder;
}

async function pump() {
  if (rec.pumping) return;
  rec.pumping = true;
  let delay = 1000;
  while (rec.queue.length) {
    const { blob, clip } = rec.queue[0];
    const url = `/api/take/proctor/${state.exam.proctor_session_id}/video?segment=${clip.id}&offset=${clip.offset}&mime=${encodeURIComponent(clip.mime)}&start=${clip.startedAt}`;
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: blob });
      if (res.ok) {
        clip.offset += blob.size;
        rec.queue.shift();
        delay = 1000;
        continue;
      }
      const data = await res.json().catch(() => ({}));
      if (res.status === 409 && typeof data.bytes === 'number') {
        // Server and page disagree on what was received; continue from the server's count.
        report('recording_error', `upload gap at ${clip.offset} bytes`);
        clip.offset = data.bytes;
        continue;
      }
      if (res.status === 409 || res.status === 401) { rec.queue.length = 0; break; } // test over
    } catch { /* network: retry */ }
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(delay * 2, 15000);
  }
  rec.pumping = false;
}

async function stopRecording() {
  const r = state.recorder;
  if (r && r.state !== 'inactive') {
    await new Promise((resolve) => {
      r.addEventListener('stop', resolve, { once: true });
      r.stop();
    });
  }
  state.stream?.getTracks().forEach((t) => t.stop());
  // Wait (up to 60 s) for the upload queue to drain.
  const until = Date.now() + 60000;
  while ((rec.queue.length || rec.pumping) && Date.now() < until) {
    pump();
    await new Promise((res) => setTimeout(res, 500));
  }
}

async function restartCamera() {
  try {
    if (state.recorder && state.recorder.state !== 'inactive') state.recorder.stop();
    await startCamera();
    $('#cam').srcObject = state.stream;
    startRecording();
    report('camera_started', 'camera turned back on');
  } catch {
    $('#shield-text').textContent = 'Camera access is blocked. Allow it in the address bar, then try again.';
  }
  updateShield();
}

// =====================================================================
// Integrity guards
// =====================================================================
function report(type, detail = '', duration_ms = 0) {
  state.eventQueue.push({ type, detail, duration_ms, at: Date.now() + state.clockOffset });
}

async function sendEvents() {
  const events = state.eventQueue.splice(0);
  try {
    return await api('POST', `/api/take/proctor/${state.exam.proctor_session_id}/events`, { events });
  } catch (err) {
    state.eventQueue.unshift(...events); // keep for next time
    throw err;
  }
}

async function heartbeat() {
  if (state.phase !== 'testing') return;
  try {
    applyServerState(await sendEvents());
  } catch (err) {
    if (err.status === 401) finish('Your session ended.');
  }
}

function isAway() {
  return document.hidden || !document.hasFocus();
}

function markAway(reason) {
  if (state.phase !== 'testing' || state.awaySince) return;
  state.awaySince = Date.now();
  state.awayReason = reason;
  updateShield();
}

function markBack() {
  if (!state.awaySince || isAway()) return;
  const ms = Date.now() - state.awaySince;
  report('away', state.awayReason, ms);
  state.awaySince = null;
  updateShield();
  heartbeat();
}

function installGuards() {
  const block = (type) => (e) => {
    if (state.phase !== 'testing') return;
    e.preventDefault();
    report(type);
  };
  document.addEventListener('copy', block('copy_attempt'));
  document.addEventListener('cut', block('cut_attempt'));
  document.addEventListener('paste', block('paste_attempt'));
  document.addEventListener('contextmenu', block('context_menu'));
  document.addEventListener('drop', block('drop_attempt'));
  document.addEventListener('dragstart', (e) => state.phase === 'testing' && e.preventDefault());
  window.addEventListener('beforeprint', () => report('print_attempt'));

  document.addEventListener('keydown', (e) => {
    if (state.phase !== 'testing') return;
    const k = e.key.toLowerCase();
    const mod = e.ctrlKey || e.metaKey;
    // Hide the test while Cmd/Win+Shift is held: macOS and Windows screenshot shortcuts start that way.
    if (e.metaKey && e.shiftKey) document.body.classList.add('hide-content');
    if (e.metaKey && e.shiftKey && ['3', '4', '5', '6', 's'].includes(k)) {
      e.preventDefault();
      report('screenshot_key', `${e.metaKey ? 'Cmd/Win' : 'Ctrl'}+Shift+${e.key}`);
      return;
    }
    const devtools = e.key === 'F12' || (mod && e.shiftKey && ['i', 'j', 'c'].includes(k)) || (e.metaKey && e.altKey && ['i', 'j', 'c'].includes(k));
    if (devtools || (mod && ['c', 'v', 'x', 'p', 's', 'u', 'a'].includes(k))) {
      e.preventDefault();
      report('blocked_shortcut', describeKey(e));
    }
  }, true);
  document.addEventListener('keyup', (e) => {
    if (!(e.metaKey && e.shiftKey)) document.body.classList.remove('hide-content');
    if (state.phase !== 'testing') return;
    if (e.key === 'PrintScreen') {
      report('screenshot_key', 'Print Screen');
      navigator.clipboard?.writeText('').catch(() => {}); // wipe the captured image where allowed
    }
  }, true);

  document.addEventListener('fullscreenchange', () => {
    if (state.phase !== 'testing') return;
    if (document.fullscreenElement) report('fullscreen_enter');
    else report('fullscreen_exit');
    updateShield();
  });
  document.addEventListener('visibilitychange', () => (document.hidden ? markAway('switched tab or minimized') : markBack()));
  window.addEventListener('blur', () => {
    document.body.classList.remove('hide-content');
    markAway('switched to another window or app');
  });
  window.addEventListener('focus', markBack);
  // Catch focus changes the browser does not report as events.
  setInterval(() => (isAway() ? markAway('left the test window') : markBack()), 1000);

  screen.addEventListener?.('change', () => {
    if (screen.isExtended) report('extended_display', 'a display was connected');
  });
  window.addEventListener('beforeunload', (e) => {
    if (state.phase !== 'testing') return;
    sendEventsOnUnload();
    e.preventDefault();
    e.returnValue = '';
  });
}

function sendEventsOnUnload() {
  if (state.awaySince) report('away', state.awayReason, Date.now() - state.awaySince);
  report('away', 'tried to leave or reload the page');
  const body = JSON.stringify({ events: state.eventQueue.splice(0) });
  fetch(`/api/take/proctor/${state.exam.proctor_session_id}/events`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true,
  }).catch(() => {});
}

function describeKey(e) {
  return [e.ctrlKey && 'Ctrl', e.metaKey && 'Cmd/Win', e.altKey && 'Alt', e.shiftKey && 'Shift', e.key].filter(Boolean).join('+');
}

// ---------------- the shield ----------------
function updateShield() {
  if (state.phase !== 'testing') return;
  const shield = $('#shield');
  const title = $('#shield-title');
  const text = $('#shield-text');
  const btn = $('#shield-btn');
  let show = true;
  if (!state.cameraOk) {
    title.textContent = 'Your camera stopped';
    text.textContent = 'The test is hidden until your camera is back on. This has been reported to your supervisor.';
    btn.textContent = 'Turn camera back on';
    btn.onclick = restartCamera;
  } else if (!document.fullscreenElement) {
    title.textContent = 'You left full screen';
    text.textContent = 'The test is hidden until you return to full screen. This has been reported to your supervisor, and the timer is still running.';
    btn.textContent = 'Return to full screen';
    btn.onclick = () => document.documentElement.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
  } else if (state.awaySince) {
    title.textContent = 'Test hidden';
    text.textContent = 'You left the test window. Click here to continue. Time away is reported to your supervisor.';
    btn.textContent = 'Continue test';
    btn.onclick = () => { window.focus(); markBack(); };
  } else {
    show = false;
  }
  shield.classList.toggle('show', show);
}

function confirmBox(title, text, onYes) {
  const box = $('#confirm');
  $('#confirm-title').textContent = title;
  $('#confirm-text').textContent = text;
  box.classList.add('show');
  $('#confirm-no').onclick = () => box.classList.remove('show');
  $('#confirm-yes').onclick = () => { box.classList.remove('show'); onYes(); };
}

init();
