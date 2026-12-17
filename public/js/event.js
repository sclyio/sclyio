import { api, el, $, param, siteHeader, onSubmit, KIND_LABEL, entryWord, badge, fmtDuration, showFatal, fill, add } from './common.js';

const id = param('id');
const main = $('main');
let data;
let tab = location.hash.slice(1) || 'test';
let refreshTimer;

const TYPE_LABEL = { mc: 'Multiple choice', short: 'Short answer', long: 'Free response' };

async function load() {
  data = await api('GET', `/api/events/${id}`);
  document.title = `${data.event.name} · Secure Test`;
  render();
}

function render() {
  const { event, competition, role } = data;
  const statusButtons = {
    draft: [['open', 'Open test']],
    open: [['closed', 'Close test']],
    closed: [['open', 'Reopen test'], ['draft', 'Back to draft']],
  }[event.status].map(([status, label]) => el(status === 'closed' ? 'button.danger' : 'button', {
    onclick: async () => {
      const msg = status === 'open'
        ? 'Open this test? Competitors will be able to start it right away.'
        : status === 'closed' ? 'Close this test? Anyone still taking it will be stopped and cannot save more answers.'
          : 'Move back to draft? Competitors will no longer see this event.';
      if (!confirm(msg)) return;
      try { await api('PATCH', `/api/events/${id}`, { status }); load(); } catch (err) { alert(err.message); }
    },
  }, label));

  const tabs = el('div.tabs', [['test', 'Test'], ['settings', 'Settings'], ['results', 'Results & grading']].map(([key, label]) =>
    el(`button${tab === key ? '.active' : ''}`, { onclick: () => { tab = key; location.hash = key; render(); } }, label)));

  const body = el('div');
  clearInterval(refreshTimer);
  if (tab === 'test') renderTest(body);
  else if (tab === 'settings') renderSettings(body);
  else renderResults(body);

  fill(main, 
    el('div.crumbs',
      el('a', { href: '/dashboard' }, 'Dashboard'),
      role === 'admin' ? [' / ', el('a', { href: `/competition?id=${competition.id}` }, competition.name)] : ` / ${competition.name}`),
    el('div.row.spread',
      el('div', el('h1', event.name, ' ', badge(event.status)),
        el('div.muted', `${KIND_LABEL[competition.kind]} · ${event.duration_min} minutes · ${data.questions.length} questions`)),
      el('div.row', statusButtons),
    ),
    tabs,
    body,
  );
}

// ---------------- Test editor ----------------
function renderTest(root) {
  if (data.attempt_count > 0) {
    add(root, el('p.notice', `${data.attempt_count} ${entryWord(data.competition.kind, data.attempt_count !== 1).toLowerCase()} have started this test. Edits apply right away; competitors see new or changed questions when they reload.`));
  }
  add(root, el('p.muted.small', 'Changes save automatically. Answer keys and grading notes are never sent to competitors.'));
  data.questions.forEach((q, i) => add(root, questionCard(q, i)));
  add(root, el('div.row',
    el('span.muted', 'Add question:'),
    Object.entries(TYPE_LABEL).map(([type, label]) => el('button.secondary', {
      onclick: async () => {
        const { question } = await api('POST', `/api/events/${id}/questions`, { type });
        data.questions.push(question);
        render();
        window.scrollTo(0, document.body.scrollHeight);
      },
    }, `+ ${label}`)),
  ));
}

function questionCard(q, index) {
  const status = el('span.small.muted');
  let timer;
  const save = (immediate = false) => {
    clearTimeout(timer);
    status.textContent = 'Saving…';
    timer = setTimeout(async () => {
      try {
        const res = await api('PATCH', `/api/questions/${q.id}`, {
          type: q.type, prompt: q.prompt, points: q.points, choices: q.choices, answer: q.answer,
        });
        Object.assign(q, res.question);
        status.textContent = 'Saved';
      } catch (err) {
        status.textContent = '';
        alert(err.message);
      }
    }, immediate ? 0 : 600);
  };
  const rerender = () => card.replaceWith(questionCard(q, index));

  const typeSelect = el('select', {
    style: 'width:auto',
    onchange: (e) => {
      q.type = e.target.value;
      if (q.type === 'mc' && !q.choices.length) q.choices = ['', '', '', ''];
      q.answer = '';
      save(true);
      rerender();
    },
  }, Object.entries(TYPE_LABEL).map(([k, v]) => el('option', { value: k, selected: q.type === k }, v)));

  const pointsInput = el('input', { type: 'number', min: 0, step: 'any', value: q.points, style: 'width:5rem',
    oninput: (e) => { q.points = Number(e.target.value) || 0; save(); } });

  const prompt = el('textarea', { placeholder: 'Question text', oninput: (e) => { q.prompt = e.target.value; save(); } });
  prompt.value = q.prompt;

  // Image
  const fileInput = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/gif,image/webp', hidden: true,
    onchange: async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const res = await fetch(`/api/questions/${q.id}/image`, { method: 'PUT', headers: { 'Content-Type': file.type }, body: file });
      if (!res.ok) return alert((await res.json().catch(() => ({}))).error || 'Upload failed');
      q.has_image = true;
      q.image_version = Date.now();
      rerender();
    } });
  const imageBlock = el('div',
    q.has_image ? el('img.q-image', { src: `/api/questions/${q.id}/image?v=${q.image_version || 0}`, alt: '' }) : null,
    el('div.row',
      el('button.small.secondary', { onclick: () => fileInput.click() }, q.has_image ? 'Replace image' : 'Add image'),
      q.has_image ? el('button.small.danger', { onclick: async () => {
        await api('DELETE', `/api/questions/${q.id}/image`);
        q.has_image = false;
        rerender();
      } }, 'Remove image') : null,
      fileInput),
  );

  // Answer key
  let answerBlock;
  if (q.type === 'mc') {
    const name = `correct-${q.id}`;
    answerBlock = el('div.choices',
      el('label', 'Choices (select the correct one)'),
      q.choices.map((choice, ci) => el('div.choice',
        el('input', { type: 'radio', name, checked: q.answer === String(ci), title: 'Correct answer',
          onchange: () => { q.answer = String(ci); save(true); } }),
        el('strong', String.fromCharCode(65 + ci)),
        el('input', { type: 'text', value: choice, placeholder: `Choice ${String.fromCharCode(65 + ci)}`,
          oninput: (e) => { q.choices[ci] = e.target.value; save(); } }),
        el('button.small.link', { title: 'Remove choice', onclick: () => {
          q.choices.splice(ci, 1);
          const a = Number(q.answer);
          if (q.answer !== '' && a === ci) q.answer = '';
          else if (q.answer !== '' && a > ci) q.answer = String(a - 1);
          save(true);
          rerender();
        } }, 'remove'),
      )),
      q.choices.length < 12 ? el('button.small.secondary', { onclick: () => { q.choices.push(''); save(true); rerender(); } }, '+ Choice') : null,
    );
  } else {
    const key = el('textarea', {
      placeholder: q.type === 'short' ? 'One accepted answer per line (not case sensitive). Leave empty to grade by hand.' : 'Rubric or model answer for graders',
      oninput: (e) => { q.answer = e.target.value; save(); },
    });
    key.value = q.answer;
    answerBlock = el('div',
      el('label', q.type === 'short' ? 'Accepted answers (auto-graded)' : 'Grading notes (graded by hand)'),
      key);
  }

  const card = el('div.card.q-edit',
    el('div.row.spread',
      el('div.row', el('strong', `Q${index + 1}`), typeSelect, el('label.inline', pointsInput, 'points'), status),
      el('div.row',
        el('button.small.secondary', { disabled: index === 0, onclick: () => move(q, 'up') }, '↑'),
        el('button.small.secondary', { disabled: index === data.questions.length - 1, onclick: () => move(q, 'down') }, '↓'),
        el('button.small.danger', { onclick: async () => {
          if (!confirm(`Delete Q${index + 1}? Any answers to it are deleted too.`)) return;
          await api('DELETE', `/api/questions/${q.id}`);
          load();
        } }, 'Delete'),
      ),
    ),
    el('label', 'Question'), prompt,
    imageBlock,
    answerBlock,
  );
  return card;
}

async function move(q, direction) {
  await api('POST', `/api/questions/${q.id}/move`, { direction });
  load();
}

// ---------------- Settings ----------------
function renderSettings(root) {
  const { event, role } = data;
  const instructions = el('textarea', { name: 'instructions', rows: 6, placeholder: 'Shown to competitors before they start, e.g. allowed materials, calculator rules.' });
  instructions.value = event.instructions;
  const form = el('form.card',
    el('div.grid2',
      el('div', el('label', 'Event name'), el('input', { name: 'name', type: 'text', value: event.name, required: true })),
      el('div', el('label', 'Time limit (minutes)'), el('input', { name: 'duration_min', type: 'number', min: 1, max: 600, value: event.duration_min, required: true })),
    ),
    el('label', 'Instructions'), instructions,
    el('p.small.muted', 'The timer for each team starts when its first member starts the test. A new time limit applies to teams that start after the change; use "Give more time" on a submission to extend one team.'),
    el('p.error'),
    el('button', { type: 'submit' }, 'Save'),
  );
  onSubmit(form, async (d) => { await api('PATCH', `/api/events/${id}`, d); await load(); });
  add(root, form);

  add(root, el('h2', 'Supervisors'),
    data.supervisors.length
      ? el('ul', data.supervisors.map((s) => el('li', s.name ? `${s.name} — ` : '', s.email, s.name ? '' : el('span.muted', ' (no account yet)'))))
      : el('p.muted', 'No supervisors assigned.'),
    role === 'admin' ? el('p.small.muted', 'Add or remove supervisors on the ', el('a', { href: `/competition?id=${data.competition.id}` }, 'competition page'), '.') : null,
  );

  if (role === 'admin') {
    add(root, el('h2', 'Delete event'), el('button.danger', { onclick: async () => {
      if (prompt('This deletes the test, every answer and every recording for this event. Type DELETE to confirm.') !== 'DELETE') return;
      await api('DELETE', `/api/events/${id}`);
      location.href = `/competition?id=${data.competition.id}`;
    } }, 'Delete this event'));
  }
}

// ---------------- Results ----------------
function aiCell(x, review) {
  if (!x.attempt_id) return '';
  if (!x.clips) return el('span.muted', '—');
  if (x.ai_pending) {
    if (!review.available) return el('span.muted.small', 'not scanned');
    return el('span.muted.small', x.status === 'submitted' ? 'scanning…' : 'after test');
  }
  return x.ai_flags ? el('span.badge.flag', x.ai_flags) : '0';
}

async function renderResults(root) {
  const word = entryWord(data.competition.kind);
  const draw = async () => {
    const r = await api('GET', `/api/events/${id}/results`);
    const ungraded = r.rows.reduce((t, x) => t + (x.ungraded || 0), 0);
    fill(root, 
      el('p.muted.small', 'Updates every 15 seconds. Flags count integrity events logged by the test page (full-screen exits, time away, blocked copy/paste, screenshot keys and so on). AI flags come from scanning the webcam recordings after the test ends, usually within a few minutes. Open a submission to see the log, the AI findings and the recordings.'),
      ungraded ? el('p.notice', `${ungraded} free-response answer(s) still need grading.`) : null,
      r.review.available ? null : el('p.notice', `AI review of recordings is not running: ${r.review.reason}`),
      el('table',
        el('tr', el('th.num', 'Rank'), el('th', word), el('th', 'Status'), el('th.num', `Score / ${r.max}`),
          el('th.num', 'Students'), el('th.num', 'Time away'), el('th.num', 'Full-screen exits'), el('th.num', 'Flags'), el('th.num', 'AI flags'), el('th', '')),
        r.rows.map((x) => el('tr',
          el('td.num', x.rank ?? '—'),
          el('td', x.entry_name),
          el('td', badge(x.status)),
          el('td.num', x.score === null ? '—' : x.score, x.ungraded ? el('div.small.muted', `${x.ungraded} to grade`) : null),
          el('td.num', x.students ?? ''),
          el('td.num', x.attempt_id ? fmtDuration(x.away_ms) : ''),
          el('td.num', x.attempt_id ? x.fullscreen_exits : ''),
          el('td.num', x.attempt_id ? (x.flags ? el('span.badge.flag', x.flags) : '0') : ''),
          el('td.num', aiCell(x, r.review)),
          el('td', x.attempt_id ? el('a', { href: `/submission?id=${x.attempt_id}` }, 'Review') : ''),
        )),
      ),
    );
  };
  add(root, el('p.muted', 'Loading…'));
  await draw();
  if (tab !== 'results' || !root.isConnected) return;
  clearInterval(refreshTimer);
  refreshTimer = setInterval(() => draw().catch(() => {}), 15000);
}

siteHeader({ requireLogin: true }).then(load).catch(showFatal);
