import { api, el, $, param, siteHeader, onSubmit, KIND_LABEL, entryWord, badge, showFatal, fill } from './common.js';

const id = param('id');
const main = $('main');

async function load() {
  const d = await api('GET', `/api/competitions/${id}`);
  const c = d.competition;
  const word = entryWord(c.kind);
  const words = entryWord(c.kind, true);
  document.title = `${c.name} · Secure Test`;

  // --- header & settings ---
  const settings = el('form.card', { hidden: true },
    el('div.grid2',
      el('div', el('label', 'Name'), el('input', { name: 'name', type: 'text', value: c.name, required: true })),
      el('div', el('label', 'Date'), el('input', { name: 'date_label', type: 'text', value: c.date_label })),
    ),
    el('p.error'),
    el('div.row.spread',
      el('button', { type: 'submit' }, 'Save'),
      el('button.danger', { type: 'button', onclick: remove }, 'Delete competition'),
    ),
  );
  onSubmit(settings, async (data) => { await api('PATCH', `/api/competitions/${id}`, data); load(); });

  // --- events ---
  const eventRows = d.events.map((e) => {
    const supForm = el('form.row', { style: 'margin-top:.3rem' },
      el('input', { name: 'email', type: 'email', placeholder: 'supervisor@email.com', required: true, style: 'max-width:220px' }),
      el('button.small.secondary', { type: 'submit' }, 'Add'),
    );
    onSubmit(supForm, async (data) => { await api('POST', `/api/events/${e.id}/supervisors`, data); load(); });
    return el('tr',
      el('td', el('a', { href: `/event?id=${e.id}` }, e.name), el('div.small.muted', `${e.duration_min} min · ${e.question_count} questions`)),
      el('td', badge(e.status)),
      el('td',
        e.supervisors.length ? e.supervisors.map((s) => el('div.small',
          s.name ? `${s.name} ` : '', el('span.muted', s.email), s.name ? '' : el('span.muted', ' (no account yet)'), ' ',
          el('button.link.small', { onclick: async () => {
            if (!confirm(`Remove ${s.email} from ${e.name}?`)) return;
            await api('POST', `/api/events/${e.id}/supervisors`, { email: s.email, remove: true });
            load();
          } }, 'remove'))) : el('div.small.muted', 'No supervisor yet'),
        supForm),
      el('td.num', e.attempt_count),
    );
  });

  const addEvent = el('form.row',
    el('input', { name: 'name', type: 'text', placeholder: 'Event name, e.g. Anatomy and Physiology', required: true, style: 'flex:1;min-width:220px' }),
    el('label.inline', 'Minutes', el('input', { name: 'duration_min', type: 'number', min: 1, max: 600, value: 50, style: 'width:5rem' })),
    el('button', { type: 'submit' }, 'Add event'),
    el('p.error', { style: 'width:100%' }),
  );
  onSubmit(addEvent, async (data) => { await api('POST', `/api/competitions/${id}/events`, data); load(); });

  // --- entries ---
  const addEntries = el('form',
    el('label', `Add ${words.toLowerCase()} (one per line)`),
    el('textarea', { name: 'names', placeholder: c.kind === 'tryout' ? 'Alex Chen\nPriya Patel' : 'Lakeside HS Team A\nLakeside HS Team B', required: true }),
    el('p.error'),
    el('button', { type: 'submit' }, `Add ${words.toLowerCase()}`),
  );
  onSubmit(addEntries, async (data) => {
    await api('POST', `/api/competitions/${id}/entries`, { names: data.names.split('\n') });
    load();
  });

  const entryTable = d.entries.length ? el('table',
    el('tr', el('th', word), el('th', 'Join code'), el('th', '')),
    d.entries.map((n) => el('tr',
      el('td', n.name),
      el('td.mono', n.code),
      el('td.num',
        el('button.small.secondary', { onclick: async () => {
          if (!confirm(`Make a new code for ${n.name}? The old code stops working and anyone signed in with it is signed out.`)) return;
          await api('POST', `/api/entries/${n.id}/new-code`);
          load();
        } }, 'New code'), ' ',
        el('button.small.danger', { onclick: async () => {
          if (!confirm(`Remove ${n.name}?`)) return;
          try { await api('DELETE', `/api/entries/${n.id}`); load(); } catch (err) { alert(err.message); }
        } }, 'Remove'))),
    )) : el('p.muted', `No ${words.toLowerCase()} yet.`);

  fill(main, 
    el('div.crumbs', el('a', { href: '/dashboard' }, 'Dashboard')),
    el('div.row.spread',
      el('div', el('h1', c.name), el('div.muted', KIND_LABEL[c.kind], c.date_label ? ` · ${c.date_label}` : '')),
      el('div.row',
        el('a.button.secondary', { href: `/standings?id=${id}` }, 'Standings'),
        el('button.secondary', { onclick: () => (settings.hidden = !settings.hidden) }, 'Settings'),
      ),
    ),
    settings,

    el('h2', 'Events'),
    el('p.muted.small', 'Each event has one test. Supervisors are added by email; they can write and grade only their events. You can edit and grade every event yourself.'),
    d.events.length ? el('table',
      el('tr', el('th', 'Event'), el('th', 'Test'), el('th', 'Supervisors'), el('th.num', 'Started')),
      eventRows) : el('p.muted', 'No events yet.'),
    el('div.card', addEvent),

    el('h2', words),
    el('div.notice.small',
      `Give each ${word.toLowerCase()} its join code. Competitors go to `,
      el('strong', `${location.origin}/take`),
      `, enter the code and their own name. ${c.kind === 'tryout' ? '' : 'Partners on the same team share one test and see each other\'s answers; each is proctored and recorded separately.'}`),
    entryTable,
    el('div.card', addEntries),
  );
}

async function remove() {
  const name = prompt('This deletes the competition, its tests, answers and recordings. Type DELETE to confirm.');
  if (name !== 'DELETE') return;
  await api('DELETE', `/api/competitions/${id}`);
  location.href = '/dashboard';
}

siteHeader({ requireLogin: true }).then(load).catch(showFatal);
