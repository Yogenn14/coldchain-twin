/** Thin REST client for the FastAPI backend (api.py). */
import { API_BASE } from '../config.js';

export const LOGIN_PAGE = '/login.html';

// redirectOn401=false for the auth calls themselves (the login page must not bounce to itself)
async function request(path, options = {}, redirectOn401 = true) {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',          // send the HttpOnly session cookie
    ...options,
  });
  if (res.status === 401 && redirectOn401) location.replace(LOGIN_PAGE);
  if (!res.ok) {
    let detail = res.statusText;
    try { detail = (await res.json()).detail || detail; } catch { /* not JSON */ }
    throw new Error(`${res.status} ${detail}`);
  }
  return res.json();
}

export const api = {
  login: (username, password) =>
    request('/api/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) }, false),
  logout: () => request('/api/auth/logout', { method: 'POST' }, false),
  me: () => request('/api/auth/me', {}, false),
  health: () => request('/api/health'),
  config: () => request('/api/config'),
  history: (minutes = 60, bucket = 10, shelf = '') =>
    request(`/api/history?minutes=${minutes}&bucket=${bucket}${shelf ? `&shelf=${encodeURIComponent(shelf)}` : ''}`),
  stats: (hours = 24) => request(`/api/stats?hours=${hours}`),
  events: ({ limit = 200, severity = '', shelf = '', unacked = false } = {}) => {
    const q = new URLSearchParams({ limit });
    if (severity) q.set('severity', severity);
    if (shelf) q.set('shelf', shelf);
    if (unacked) q.set('unacked', 'true');
    return request(`/api/events?${q}`);
  },
  ack: (id) => request(`/api/events/${id}/ack`, { method: 'POST' }),       // acked_by = session user
  actuate: (body) => request('/api/actuators', { method: 'POST', body: JSON.stringify(body) }),
  door: (node_id, action) => request('/api/door', { method: 'POST', body: JSON.stringify({ node_id, action }) }),
  whatIf: (body) => request('/api/twin/whatif', { method: 'POST', body: JSON.stringify(body) }),
  resetBaseline: (shelf) => request(`/api/twin/baseline${shelf ? `?shelf=${encodeURIComponent(shelf)}` : ''}`, { method: 'DELETE' }),
  exportUrl: (hours = 24, shelf = '') => `${API_BASE}/api/export.csv?hours=${hours}${shelf ? `&shelf=${shelf}` : ''}`,
};
