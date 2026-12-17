import { api, el, $, param, siteHeader, entryWord, badge, fmtDuration, fmtTime, fmtClock, showFatal, fill, add } from './common.js';

const id = param('id');
const main = $('main');

const EVENT_LABEL = {
  start: 'Started test', resume: 'Rejoined test', submit: 'Submitted',
  fullscreen_enter: 'Entered full screen', fullscreen_exit: 'Left full screen',
  camera_started: 'Camera on', camera_lost: 'Camera stopped',
  returned: 'Returned to test', away: 'Left the test window', offline: 'No contact (offline or page closed)',
  copy_attempt: 'Tried to copy', cut_attempt: 'Tried to cut', paste_attempt: 'Tried to paste',
  context_menu: 'Right-click blocked', blocked_shortcut: 'Blocked shortcut', drop_attempt: 'Tried to drag in content',
  screenshot_key: 'Screenshot key pressed', print_attempt: 'Tried to print',
  extended_display: 'Second display detected', window_resized: 'Window smaller than screen',
  recording_error: 'Recording problem',
};
const INFO = new Set(['start', 'resume', 'submit', 'fullscreen_enter', 'camera_started', 'returned']);

const AI_LABEL = {
  no_face: 'No face visible',
  multiple_faces: 'More than one face',
  turned_away: 'Head turned away',
  voice: 'Talking or sound',
};

let review = { available: false, reason: '' };

async function load() {
  const d = await api('GET', `/api/attempts/${id}`);
  review = d.review;
  const a = d.attempt;
  const status = a.submitted_at === null ? 'in_progress' : 'submitted';
  document.title = `${d.entry.name} · ${d.event.name} · Secure Test`;

  fill(main, 
    el('div.crumbs', el('a', { href: '/dashboard' }, 'Dashboard'), ' / ',
      el('a', { href: `/event?id=${d.event.id}#results` }, d.event.name)),
    el('div.row.spread',
      el('div',
        el('h1', d.entry.name, ' ', badge(status)),
        el('div.muted', `${d.competition.name} · ${d.event.name} · ${entryWord(d.competition.kind)}`)),
      el('div', el('div', { style: 'font-size:1.6rem;font-weight:700;text-align:right' }, `${d.score} / ${d.max}`),
        d.ungraded ? el('div.small.muted', `${d.ungraded} answer(s) to grade`) : null),
    ),
    el('p.small.muted',
      `Started ${fmtTime(a.started_at)} · Deadline ${fmtClock(a.deadline)}`,
      a.submitted_at ? ` · Submitted ${fmtClock(a.submitted_at)}` : ''),
    el('div.row',
      el('button.secondary', { onclick: extend }, 'Give more time'),
      el('span.small.muted', 'For a technical problem. Reopens a submitted test.')),

    el('h2', 'Proctoring'),
    d.sessions.length ? el('div', d.sessions.map(sessionCard)) : el('p.muted', 'No one has joined yet.'),

    el('h2', 'Answers'),
    el('p.small.muted', 'Override any score by typing points. Clear the box to go back to the automatic score.'),
    el('div', d.questions.map((q, i) => answerCard(q, i))),
  );
}

function sessionCard(s) {
  const flags = s.events.filter((e) => !INFO.has(e.type));
  const videos = new Map(); // recording id -> <video>
  const card = el('div.card',
    el('div.row.spread',
      el('h3', { style: 'margin:0' }, s.student_name),
      el('div.row',
        el('span', `Time away: `, el('strong', fmtDuration(s.away_ms))),
        flags.length ? el('span.badge.flag', `${flags.length} flags`) : el('span.badge.submitted', 'no flags'))),
    el('p.small.muted', `Joined ${fmtTime(s.started_at)} · Last contact ${fmtClock(s.last_seen)} · ${s.user_agent || 'unknown browser'}`),
    el('div.grid2',
      el('div',
        el('h3', 'Webcam'),
        s.recordings.length
          ? s.recordings.map((r) => el('div',
            remember(videos, r.id, el('video.rec', { controls: true, preload: 'metadata', src: `/api/recordings/${r.id}` })),
            el('div.small.muted', `${fmtClock(r.started_at)} – ${fmtClock(r.updated_at)} · ${(r.bytes / 1048576).toFixed(1)} MB`)))
          : el('p.muted', 'No recording received.'),
        s.recordings.length > 1 ? el('p.small.muted', 'Several clips mean the student reloaded or rejoined the test.') : null,
      ),
      el('div',
        el('h3', 'Event log'),
        el('div.log', el('table',
          s.events.map((e) => el(`tr${INFO.has(e.type) ? '' : '.flag'}`,
            el('td', fmtClock(e.at)),
            el('td', EVENT_LABEL[e.type] || e.type, e.duration_ms ? ` (${fmtDuration(e.duration_ms)})` : ''),
            el('td.muted', e.detail)))))),
    ),
    aiReview(s, videos),
  );
  return card;
}

function remember(map, key, node) {
  map.set(key, node);
  return node;
}

/** Findings from the automatic scan, each with a button that plays that moment. */
function aiReview(s, videos) {
  const box = el('div', el('h3', 'AI review'));
  if (!s.recordings.length) return box;
  const states = s.recordings.map((r) => r.review);
  const failed = s.recordings.filter((r) => r.review === 'failed');
  if (states.some((x) => x === 'waiting' || x === 'running')) {
    add(box, el('p.muted.small', review.available
      ? 'The recording is scanned about a minute after the test ends. Reload this page to see the results.'
      : `Not scanned: ${review.reason}`));
  }
  for (const r of failed) add(box, el('p.error.small', `Scan failed for one clip: ${r.analysis_error || 'unknown error'}`));
  if (!s.ai_flags.length) {
    if (states.every((x) => x === 'done')) add(box, el('p.small', 'Nothing found.'));
    return box;
  }
  add(box, 
    el('p.small.muted', 'Possible problems found in the video. These are leads, not proof: watch each one and decide.'),
    el('table.log', s.ai_flags.map((f) => el('tr.flag',
      el('td', fmtClock(f.at)),
      el('td', AI_LABEL[f.type] || f.type, ` (${fmtDuration((f.end_s - f.start_s) * 1000)})`),
      el('td.muted', f.detail),
      el('td', el('button.small.secondary', { onclick: () => watch(videos.get(f.recording_id), f.start_s) }, '▶ Watch')))),
    ),
  );
  return box;
}

function watch(video, startS) {
  if (!video) return;
  video.scrollIntoView({ behavior: 'smooth', block: 'center' });
  video.currentTime = Math.max(0, startS - 2);
  video.play().catch(() => {});
}

function answerCard(q, i) {
  const response = q.response ?? '';
  let shown;
  if (q.type === 'mc') {
    shown = el('ol', { type: 'A' }, q.choices.map((c, ci) => el('li', {
      style: [String(ci) === response ? 'font-weight:700' : '', String(ci) === q.answer ? 'color:var(--ok)' : ''].join(';'),
    }, c, String(ci) === response ? ' ← their answer' : '', String(ci) === q.answer ? ' ✓ correct' : '')));
    if (response === '') shown = el('div', shown, el('p.muted', 'No answer.'));
  } else {
    shown = el('div', response
      ? el('div', { style: 'white-space:pre-wrap;background:#f6f7f9;padding:.6rem;border-radius:6px' }, response)
      : el('p.muted', 'No answer.'));
    if (q.answer) shown.append(el('p.small.muted', { style: 'white-space:pre-wrap' },
      q.type === 'short' ? `Accepted: ${q.answer.split('\n').join(' | ')}` : `Grading notes: ${q.answer}`));
  }

  const status = el('span.small.muted');
  const input = el('input', { type: 'number', min: 0, max: q.points, step: 'any', style: 'width:6rem',
    value: q.override ?? '', placeholder: q.auto ?? '?' });
  input.addEventListener('change', async () => {
    status.textContent = 'Saving…';
    try {
      await api('POST', `/api/attempts/${id}/grade`, { question_id: q.id, points: input.value === '' ? null : Number(input.value) });
      status.textContent = 'Saved';
      load();
    } catch (err) {
      status.textContent = '';
      alert(err.message);
    }
  });
  const needsGrade = q.earned === null;

  return el('div.card',
    el('div.row.spread',
      el('strong', `Q${i + 1} · ${q.points} pt${q.points === 1 ? '' : 's'}`),
      el('div.row',
        needsGrade ? el('span.badge.in_progress', 'needs grading') : el('span', `Earned: ${q.earned}`),
        q.auto !== null && q.auto !== undefined ? el('span.small.muted', `(auto ${q.auto})`) : null,
        el('label.inline', 'Points', input), status)),
    el('div', { style: 'white-space:pre-wrap;margin:.4rem 0' }, q.prompt),
    q.has_image ? el('img.q-image', { src: `/api/questions/${q.id}/image`, alt: '' }) : null,
    shown,
    q.updated_by ? el('p.small.muted', `Last answered by ${q.updated_by}`) : null,
  );
}

async function extend() {
  const minutes = prompt('How many extra minutes?', '10');
  if (!minutes) return;
  try {
    await api('POST', `/api/attempts/${id}/extend`, { minutes: Number(minutes) });
    load();
  } catch (err) { alert(err.message); }
}

siteHeader({ requireLogin: true }).then(load).catch(showFatal);
