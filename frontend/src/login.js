/** Sign-in page: POST /api/auth/login sets an HttpOnly session cookie, then go to the twin. */
import { api } from './services/api.js';

const $ = (s) => document.querySelector(s);
try { document.documentElement.dataset.theme = localStorage.getItem('cct.theme') || 'dark'; } catch { /* private mode */ }

// already signed in -> straight to the dashboard
api.me().then(() => location.replace('/')).catch(() => {});

const form = $('#login-form');
const err = $('#login-error');
const submit = $('#login-submit');

$('#pw-toggle').addEventListener('click', (e) => {
  const pw = $('#password');
  const show = pw.type === 'password';
  pw.type = show ? 'text' : 'password';
  e.currentTarget.textContent = show ? 'Hide' : 'Show';
  e.currentTarget.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const username = $('#username').value.trim();
  const password = $('#password').value;
  if (!username || !password) { showError('Enter your username and password.'); return; }
  submit.disabled = true;
  submit.textContent = 'Signing in…';
  err.hidden = true;
  try {
    await api.login(username, password);
    location.replace('/');
  } catch (ex) {
    showError(ex.message.replace(/^\d+\s*/, '') || 'Sign-in failed');
    $('#password').select();
  } finally {
    submit.disabled = false;
    submit.textContent = 'Sign in';
  }
});

function showError(msg) { err.textContent = msg; err.hidden = false; }
