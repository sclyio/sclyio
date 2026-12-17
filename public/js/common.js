// Shared helpers for every page.

export async function api(method, url, body) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  let data = {};
  try { data = await res.json(); } catch { /* empty */ }
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

/** el('div.card', {onclick}, child, 'text', ...) */
export function el(spec, attrs, ...children) {
  const [tag, ...classes] = spec.split('.');
  const node = document.createElement(tag || 'div');
  if (classes.length) node.className = classes.join(' ');
  if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) {
    children.unshift(attrs);
    attrs = null;
  }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'value') node.value = v;
    else if (k === 'checked') node.checked = !!v;
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (!present(c)) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

export const $ = (sel, root = document) => root.querySelector(sel);

const present = (c) => c !== null && c !== undefined && c !== false;
/** Like node.replaceChildren / node.append, but skips null/false (which the DOM would print as text). */
export const fill = (node, ...children) => node.replaceChildren(...children.flat().filter(present));
export const add = (node, ...children) => node.append(...children.flat().filter(present));
export const param = (name) => new URLSearchParams(location.search).get(name);

export const KIND_LABEL = { invitational: 'Invitational', tryout: 'Team tryout', mock: 'Mock competition' };
export const ROLE_LABEL = { director: 'Tournament director', coach: 'Coach / captain', supervisor: 'Event supervisor' };
/** Tryouts rank individuals; other competitions rank teams. */
export const entryWord = (kind, plural = false) =>
  kind === 'tryout' ? (plural ? 'Participants' : 'Participant') : (plural ? 'Teams' : 'Team');

export function fmtDuration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}
export const fmtTime = (t) => (t ? new Date(t).toLocaleString() : '');
export const fmtClock = (t) => (t ? new Date(t).toLocaleTimeString() : '');

export function badge(state, text) {
  return el(`span.badge.${state}`, text ?? state.replace('_', ' '));
}

/** Bind a <form> to an async handler that shows errors in the form's .error element. */
export function onSubmit(form, handler) {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = form.querySelector('.error');
    if (errBox) errBox.textContent = '';
    const btn = form.querySelector('button[type=submit], button:not([type])');
    if (btn) btn.disabled = true;
    try {
      await handler(Object.fromEntries(new FormData(form)));
    } catch (err) {
      if (errBox) errBox.textContent = err.message;
      else alert(err.message);
    } finally {
      if (btn) btn.disabled = false;
    }
  });
}

/** Fill the site header. Staff pages redirect to sign-in when signed out. */
export async function siteHeader({ requireLogin = false } = {}) {
  const nav = $('header.site nav');
  const { user } = await api('GET', '/api/me');
  if (!user && requireLogin) {
    location.href = `/login?next=${encodeURIComponent(location.pathname + location.search)}`;
    throw new Error('redirecting');
  }
  if (nav) {
    fill(nav);
    if (user) {
      nav.append(
        el('a', { href: '/dashboard' }, 'Dashboard'),
        el('span.muted.small', `${user.name} · ${ROLE_LABEL[user.role]}`),
        el('button.link', { onclick: async () => { await api('POST', '/api/auth/logout'); location.href = '/'; } }, 'Sign out'),
      );
    } else {
      nav.append(el('a', { href: '/take' }, 'Take a test'), el('a', { href: '/login' }, 'Staff sign in'));
    }
  }
  return user;
}

export function showFatal(err) {
  if (err.message === 'redirecting') return;
  const main = $('main');
  fill(main, el('div.card', el('p.error', err.message), el('a', { href: '/dashboard' }, 'Back to dashboard')));
}
