import { api, siteHeader, onSubmit, $ } from './common.js';

const HELP = {
  director: 'You will be able to create invitationals, add events and teams, and assign event supervisors.',
  coach: 'You will be able to create team tryouts and mock competitions for your team.',
  supervisor: 'A tournament director or coach adds you to events by your email. You can then write and grade those tests.',
};
const role = $('#role');
const help = () => ($('#role-help').textContent = HELP[role.value]);
role.addEventListener('change', help);
help();

siteHeader().then((user) => { if (user) location.href = '/dashboard'; });
onSubmit($('#form'), async (data) => {
  await api('POST', '/api/auth/signup', data);
  location.href = '/dashboard';
});
