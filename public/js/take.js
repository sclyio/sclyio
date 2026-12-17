import { api, el, $, onSubmit, KIND_LABEL, entryWord, badge, siteHeader, fill } from './common.js';

const main = $('#main');
let timer;

async function load() {
  const me = await api('GET', '/api/take/me');
  clearInterval(timer);
  if (!me.student_name) return renderJoin();

  const word = entryWord(me.competition.kind);
  fill(main, 
    el('h1', me.competition.name),
    el('p.muted', `${KIND_LABEL[me.competition.kind]} · ${word}: `, el('strong', me.entry.name), ` · You: `, el('strong', me.student_name)),
    el('p.small', el('button.link', { onclick: leave }, 'Not you, or wrong team? Sign out')),
    el('h2', 'Tests'),
    me.events.length ? el('table',
      el('tr', el('th', 'Event'), el('th', 'Time'), el('th', ''), el('th', '')),
      me.events.map((e) => el('tr',
        el('td', e.name),
        el('td', `${e.duration_min} min`),
        el('td', badge(e.state, { available: 'open', in_progress: 'in progress', submitted: 'submitted', closed: 'closed' }[e.state])),
        el('td.num',
          e.state === 'available' ? el('a.button', { href: `/exam?event=${e.id}` }, 'Start') :
            e.state === 'in_progress' ? el('a.button', { href: `/exam?event=${e.id}` }, 'Rejoin') : ''),
      ))) : el('p.muted', 'No tests are open yet. This page updates by itself.'),
    el('p.small.muted', { style: 'margin-top:1rem' }, me.competition.kind === 'tryout' ? ''
      : 'Partners share one test: the timer starts when the first of you starts, and you see each other\'s answers. Only one of you needs to submit.'),
  );
  timer = setInterval(() => load().catch(() => {}), 20000);
}

function renderJoin() {
  const form = el('form.card',
    el('label', { for: 'code' }, 'Join code'),
    el('input.mono', { id: 'code', name: 'code', type: 'text', autocomplete: 'off', required: true, placeholder: 'e.g. K7QM2XPA', style: 'text-transform:uppercase' }),
    el('label', { for: 'name' }, 'Your full name'),
    el('input', { id: 'name', name: 'name', type: 'text', autocomplete: 'name', required: true }),
    el('p.error'),
    el('button', { type: 'submit' }, 'Continue'),
  );
  onSubmit(form, async (data) => {
    await api('POST', '/api/take/join', data);
    load();
  });
  fill(main, 
    el('h1', 'Take a test'),
    el('p.muted', 'Enter the code from your coach or tournament director.'),
    form,
    el('div.card',
      el('h3', { style: 'margin-top:0' }, 'Before you start'),
      el('ul.small',
        el('li', 'Use a laptop or desktop computer with a webcam, in Chrome, Edge or Firefox. Phones and tablets are not supported.'),
        el('li', 'Your camera and microphone are recorded for the whole test, and the recording is scanned automatically afterward.'),
        el('li', 'The test runs in full screen. Leaving full screen, switching tabs or switching apps hides the test and is reported to the supervisor.'),
        el('li', 'Copying, pasting, printing and screenshots are blocked or reported.'),
        el('li', 'Close other apps and notifications before you start.'),
      )),
  );
}

async function leave() {
  await api('POST', '/api/take/leave');
  load();
}

siteHeader();
load().catch((err) => fill(main, el('p.error', err.message)));
