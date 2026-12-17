import { api, el, $, siteHeader, onSubmit, KIND_LABEL, badge, showFatal, fill } from './common.js';

async function load() {
  await siteHeader({ requireLogin: true });
  const d = await api('GET', '/api/dashboard');

  // Create form, only for accounts that can create competitions.
  const create = $('#create');
  fill(create);
  if (d.can_create.length) {
    const form = el('form.card',
      el('h2', { style: 'margin-top:0' }, d.user.role === 'director' ? 'New invitational' : 'New tryout or mock competition'),
      el('div.grid2',
        el('div', el('label', { for: 'kind' }, 'Type'),
          el('select', { id: 'kind', name: 'kind' }, d.can_create.map((k) => el('option', { value: k }, KIND_LABEL[k])))),
        el('div', el('label', { for: 'date' }, 'Date (optional)'), el('input', { id: 'date', name: 'date_label', type: 'text', placeholder: 'e.g. Jan 18, 2027' })),
      ),
      el('label', { for: 'name' }, 'Name'),
      el('input', { id: 'name', name: 'name', type: 'text', required: true,
        placeholder: d.user.role === 'director' ? 'e.g. Lakeside Invitational 2027' : 'e.g. Varsity tryouts, fall 2026' }),
      el('p.error'),
      el('button', { type: 'submit' }, 'Create'),
    );
    onSubmit(form, async (data) => {
      const { id } = await api('POST', '/api/competitions', data);
      location.href = `/competition?id=${id}`;
    });
    create.append(form);
  }

  const mine = $('#mine');
  fill(mine);
  if (d.can_create.length) {
    mine.append(el('h2', 'Competitions you run'));
    if (!d.competitions.length) mine.append(el('p.muted', 'None yet. Create one above.'));
    else mine.append(el('table',
      el('tr', el('th', 'Name'), el('th', 'Type'), el('th', 'Date'), el('th.num', 'Events'), el('th.num', 'Teams / participants')),
      d.competitions.map((c) => el('tr',
        el('td', el('a', { href: `/competition?id=${c.id}` }, c.name)),
        el('td', KIND_LABEL[c.kind]), el('td', c.date_label),
        el('td.num', c.event_count), el('td.num', c.entry_count))),
    ));
  }

  const sup = $('#supervised');
  fill(sup, el('h2', 'Events you supervise'));
  if (!d.supervised.length) {
    sup.append(el('p.muted', `None yet. Ask your tournament director or coach to add ${d.user.email} as a supervisor of an event.`));
  } else {
    sup.append(el('table',
      el('tr', el('th', 'Event'), el('th', 'Competition'), el('th', 'Test')),
      d.supervised.map((e) => el('tr',
        el('td', el('a', { href: `/event?id=${e.id}` }, e.name)),
        el('td', e.competition_name, ' ', el('span.muted.small', `(${KIND_LABEL[e.kind]})`)),
        el('td', badge(e.status)))),
    ));
  }
}
load().catch(showFatal);
