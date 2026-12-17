import { api, el, $, param, siteHeader, entryWord, KIND_LABEL, showFatal, fill } from './common.js';

const id = param('id');

async function load() {
  const d = await api('GET', `/api/competitions/${id}/standings`);
  const c = d.competition;
  document.title = `Standings · ${c.name} · Secure Test`;
  const ungraded = d.rows.reduce((t, r) => t + r.ungraded, 0);
  fill($('main'), 
    el('div.crumbs', el('a', { href: '/dashboard' }, 'Dashboard'), ' / ', el('a', { href: `/competition?id=${id}` }, c.name)),
    el('h1', 'Standings'),
    el('p.muted', `${c.name} · ${KIND_LABEL[c.kind]}`),
    el('p.small.muted', `Each event ranks ${entryWord(c.kind, true).toLowerCase()} by score (ties share a rank). The total adds up event ranks, so lower is better. Not taking an event counts as rank ${d.no_show_rank}. Only open or closed events with questions are included.`),
    ungraded ? el('p.notice', `${ungraded} free-response answer(s) are still ungraded, so these standings may change.`) : null,
    d.events.length ? el('div', { style: 'overflow-x:auto' }, el('table',
      el('tr', el('th.num', 'Place'), el('th', entryWord(c.kind)), d.events.map((e) => el('th.num', el('a', { href: `/event?id=${e.id}#results` }, e.name))), el('th.num', 'Total')),
      d.rows.map((r) => el('tr',
        el('td.num', r.rank),
        el('td', r.entry_name),
        d.events.map((e) => el('td.num', r.ranks[e.id] ?? el('span.muted', 'NS'))),
        el('td.num', el('strong', r.total)))),
    )) : el('p.muted', 'No events are open yet.'),
  );
}

siteHeader({ requireLogin: true }).then(load).catch(showFatal);
