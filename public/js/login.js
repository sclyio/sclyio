import { api, siteHeader, onSubmit, $, param } from './common.js';

const next = param('next');
const safeNext = next && next.startsWith('/') && !next.startsWith('//') ? next : '/dashboard';
siteHeader().then((user) => { if (user) location.href = safeNext; });
onSubmit($('#form'), async (data) => {
  await api('POST', '/api/auth/login', data);
  location.href = safeNext;
});
