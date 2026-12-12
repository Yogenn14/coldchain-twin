/**
 * Cold-Chain Twin v2.4 – application entry point.
 *
 *   TelemetryStore (WebSocket :8765)  ──frame/event/status──►  TwinScene (Three.js)
 *            │                                                  ShelfTwin × N (IDW shader, pins, door)
 *            └──────────────► DOM panels (sidebar, dock, AI diagnostics, audit)
 *   REST (FastAPI /api/*) ── config, history, stats, events, ack, actuator override
 *
 * The 3D viewport is persistent; tabs only toggle overlay panels above it.
 */
import { TelemetryStore } from './services/telemetry.js';
import { api, LOGIN_PAGE } from './services/api.js';
import { TwinScene } from './twin/scene.js';
import { WarehouseView, WAREHOUSE_SCALE } from './twin/warehouse.js';
import { LineChart } from './ui/charts.js';
import { STALE_MS, SHORT_NAMES } from './config.js';
import {
  buildHierarchy, updateHierarchy, renderDevices, renderHealthCard, renderShelfSeg, renderDock,
  renderDiagnostics, renderKpis, renderEvents, renderBell, toast, renderEquipment, renderAssetCard, renderWhatIf, enclosureFrame,
} from './ui/panels.js';

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const storage = {
  get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};

// ------------------------------------------------------------------ state
const ui = {
  tab: 'operations',
  shelf: 'A',
  sensor: null,
  role: 'operator',          // replaced by the signed-in account's role (GET /api/auth/me)
  asset: null,               // selected asset id for the information panel
  view: storage.get('cct.view', 'prototype'),   // 3D view mode: prototype (1:1) | warehouse (1:20)
  horizon: 0,                // minutes ahead shown in 3D (0 = live readings, >0 = twin forecast)
  user: null,
  labels: true,
  rangeMin: 60,
  sevFilter: '',
  auditTimer: null,
};
const ROLE_NAMES = { operator: 'Operator', engineer: 'Engineer', admin: 'Admin' };
const BUCKET = { 15: 5, 60: 15, 360: 60, 1440: 300 };   // history range (min) -> bucket (s)
let historyCache = null;
let lastShelfIds = '';
let renderQueued = false;

// ------------------------------------------------------------------ theme
function initialTheme() {
  const saved = storage.get('cct.theme', null);
  return saved || 'dark';            // industrial dark is the default control-room theme
}
function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  storage.set('cct.theme', theme);
  $('#theme-toggle use').setAttribute('href', theme === 'dark' ? '#i-sun' : '#i-moon');
  scene?.applyTheme();                     // keep WebGL background/grid/materials in sync
  Object.values(charts).forEach((c) => c.draw());
  if (ui.tab === 'audit') drawHistoryChart();
}
let scene = null;
const charts = {};
document.documentElement.dataset.theme = initialTheme();

// ------------------------------------------------------------------ boot
const store = new TelemetryStore();
scene = new TwinScene($('#viewport'), store.config, { onSelect: select, onAsset: selectAsset, mode: ui.view });
scene.onFps = (fps) => { $('#vp-fps').textContent = `${fps} fps`; };
setTheme(document.documentElement.dataset.theme);

charts.rh = new LineChart($('#rh-chart'), { yMin: 30, yMax: 100, decimals: 0, unit: '%' });
charts.score = new LineChart($('#score-chart'), {
  yMin: 0, yMax: 1, decimals: 1, band: { from: 0.5, color: '#f5b031' },
  thresholds: [{ value: 0.5, color: '#f5b031', label: 'anomaly threshold' }],
});
charts.hist = new LineChart($('#hist-chart'), { decimals: 1, area: false });
charts.fc = new LineChart($('#fc-chart'), { decimals: 1, area: false });
charts.whatif = new LineChart($('#wi-chart'), { decimals: 1, area: false });

applyConfig(store.config);
store.connect();

// session check – no valid cookie -> sign-in page (role comes from the account, not the UI)
api.me().then((user) => { ui.user = user; applyRole(); })
  .catch(() => location.replace(LOGIN_PAGE));

// pull richer config (full model report incl. envelope) + seed charts from REST
api.config().then((cfg) => {
  store.config = { ...store.config, ...cfg, model: { ...store.config.model, ...cfg.model } };
  applyConfig(store.config);
}).catch(() => { /* API offline – WS snapshot will still deliver config */ });
api.history(10, 2).then((h) => { store.seedHistory(h.series); scheduleRender(); }).catch(() => {});

// --------------------------------------------------------------- handlers
store.on('config', (cfg) => applyConfig(cfg));
store.on('frame', (f) => { pushFrame(f); scheduleRender(); });

/** Send a frame to the 3D twin – with the forecast field when a future horizon is selected. */
function pushFrame(f) {
  const fc = f.twin?.forecast;
  let pred = null;
  if (ui.horizon > 0 && fc && fc.p50.length > ui.horizon) {
    const d = fc.p50[ui.horizon] - fc.p50[0];          // predicted change of the mean, applied to each sensor
    pred = Object.fromEntries(Object.entries(f.probes || {}).map(([k, v]) => [k, v == null ? null : v + d]));
    if (f.dht?.t != null) pred.front_dht = f.dht.t + d;
  }
  scene.updateFrame(f, pred, ui.horizon);
}
$('#horizon-seg').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-h]'); if (!b) return;
  ui.horizon = Number(b.dataset.h);
  $$('#horizon-seg button').forEach((x) => x.classList.toggle('active', x === b));
  for (const f of Object.values(store.shelves)) pushFrame(f);
});

// ------------------------------------------------------------- what-if
function fillWhatIfShelves() {
  $('#wi-shelf').innerHTML = store.config.shelves.map((id) => `<option value="${id}" ${id === ui.shelf ? 'selected' : ''}>${id}</option>`).join('');
}
const WI_DEFAULT = { cooler_fail: 1, door_open: 5, gasket_leak: 3, room_hot: 3 };
$('#wi-scenario').addEventListener('change', (e) => { $('#wi-mag').value = WI_DEFAULT[e.target.value]; $('#wi-mag').disabled = e.target.value === 'cooler_fail'; });
$('#wi-mag').disabled = true;
$('#wi-run').addEventListener('click', async () => {
  const sc = $('#wi-scenario');
  const body = { shelf: $('#wi-shelf').value, scenario: sc.value, minutes: Number($('#wi-min').value) };
  if (sc.value !== 'cooler_fail') body.magnitude = Number($('#wi-mag').value);
  $('#wi-result').textContent = 'Simulating…';
  try {
    renderWhatIf(await api.whatIf(body), charts.whatif, sc.options[sc.selectedIndex].text);
  } catch (err) { $('#wi-result').textContent = `What-if unavailable: ${err.message}`; }
});
$('#diag-grid').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-reset]'); if (!b) return;
  try { await api.resetBaseline(b.dataset.reset); toast({ severity: 'info', type: 'system', message: `Twin baseline for shelf ${b.dataset.reset} will be re-learnt` }); }
  catch (err) { toast({ severity: 'warning', type: 'api', message: `Reset failed: ${err.message}` }); }
});
store.on('events', () => { renderBellNow(); if (ui.tab === 'audit') refreshAudit(); });
store.on('event', (e) => {
  if (e.severity !== 'info' || e.type === 'actuator') toast(e);
  renderBellNow();
  if (ui.tab === 'audit') refreshEvents();
});
store.on('status', () => { renderStatusPill(); renderDevices($('#device-list'), store); renderActuatorMode(); });
store.on('connection', (state) => {
  $('#conn-toast').hidden = state === 'open';
  renderStatusPill();
  renderDevices($('#device-list'), store);
});

function applyConfig(cfg) {
  scene.setConfig(cfg);
  if (!cfg.shelves.includes(ui.shelf)) ui.shelf = cfg.shelves[0];
  const ids = cfg.shelves.join(',') + JSON.stringify(cfg.sensors) + JSON.stringify((cfg.assets || []).map((a) => a.id));
  if (ids !== lastShelfIds) {
    lastShelfIds = ids;
    buildHierarchy($('#hierarchy'), cfg, select, selectAsset);
  }
  renderShelfSeg($('#shelf-seg'), cfg, ui, select);
  renderLegend(cfg);
  scheduleRender();
}

function renderLegend(cfg) {
  const { min, max } = cfg.scale;
  const n = 7;
  $('#legend-ticks').innerHTML = Array.from({ length: n }, (_, i) => `<span>${(min + ((max - min) * i) / (n - 1)).toFixed(1)}</span>`).join('');
}

// render throttled to one per animation frame (2 shelves × 1 Hz is light, but WS bursts happen)
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    renderDock(store, ui, charts);
    renderEquipment(store, ui);
    renderAssetCard(store, ui);
    renderHealthCard(store, ui);
    updateHierarchy($('#hierarchy'), store, ui);
    if (ui.tab === 'diagnostics') renderDiagnostics(store, ui.role);
  });
}

function renderStatusPill() {
  const pill = $('#system-status');
  const text = pill.querySelector('span');
  if (store.state !== 'open') { pill.className = 'status-pill crit'; text.textContent = 'Edge offline'; return; }
  const levels = Object.values(store.status?.shelves || {});
  const offline = levels.some((s) => !s.online && !s.planned);      // a rack without a node is not "offline"
  const crit = levels.some((s) => s.level === 'critical');
  const warn = levels.some((s) => s.level === 'warning');
  if (crit) { pill.className = 'status-pill crit'; text.textContent = 'Critical alarm'; }
  else if (warn || offline) { pill.className = 'status-pill warn'; text.textContent = offline ? 'Shelf offline' : 'Warning'; }
  else { pill.className = 'status-pill ok'; text.textContent = 'Current System Status · Nominal'; }
}

// staleness watchdog (desaturates heatmap + marks pins offline)
setInterval(() => {
  for (const id of store.config.shelves) if (!store.isPlanned(id)) scene.setStale(id, store.isStale(id, STALE_MS));
  scheduleRender();
  renderDevices($('#device-list'), store);
}, 1000);

// ------------------------------------------------------------- selection
function select(shelfId, key = null) {
  ui.shelf = shelfId;
  ui.sensor = key;
  ui.asset = key ? `${shelfId}:${key}` : null;      // a sensor is also an asset in the register
  scene.select(shelfId, key);
  if (key) scene.focusSensor(shelfId, key); else scene.focusShelf(shelfId);
  renderShelfSeg($('#shelf-seg'), store.config, ui, select);
  if (ui.tab !== 'operations') switchTab('operations');
  scheduleRender();
  renderActuatorMode();
}

/** Equipment / asset picked from a 3D label or the sidebar Equipment group. */
function selectAsset(id) {
  const a = (store.config.assets || []).find((x) => x.id === id);
  if (!a) return;
  if (a.binding === 'sensor') { select(a.shelf, a.key); return; }
  ui.asset = id;
  ui.sensor = null;
  if (a.shelf && store.config.shelves.includes(a.shelf)) ui.shelf = a.shelf;
  scene.select(ui.shelf, null);
  scene.focusAsset(id);
  renderShelfSeg($('#shelf-seg'), store.config, ui, select);
  if (ui.tab !== 'operations') switchTab('operations');
  scheduleRender();
}
$('#asset-close').addEventListener('click', () => { ui.asset = null; scheduleRender(); });

// ------------------------------------------------------------- view mode
function setViewMode(mode) {
  ui.view = mode === 'warehouse' ? 'warehouse' : 'prototype';
  storage.set('cct.view', ui.view);
  scene.setMode(ui.view);
  $$('#view-seg button').forEach((b) => b.classList.toggle('active', b.dataset.view === ui.view));
  const badge = $('#view-badge');
  const enc = store.config.enclosure;
  badge.hidden = ui.view !== 'warehouse' || !enc;
  if (enc) badge.innerHTML = `Scaled representation of the prototype · 1:${WAREHOUSE_SCALE}<b>${WarehouseView.realSize(enc)} cold room</b>`;
}
$('#view-seg').addEventListener('click', (e) => { const b = e.target.closest('button[data-view]'); if (b) setViewMode(b.dataset.view); });
setViewMode(ui.view);

$('#telemetry-list').addEventListener('click', (e) => {
  const li = e.target.closest('li[data-key]');
  if (li && li.dataset.key !== 'rh') select(ui.shelf, li.dataset.key);
});

// ------------------------------------------------------------------ tabs
function switchTab(tab) {
  ui.tab = tab;
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
  $$('.rail-btn[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab && tab !== 'operations'));
  $('#panel-diagnostics').hidden = tab !== 'diagnostics';
  $('#panel-audit').hidden = tab !== 'audit';
  $('#viewport').classList.toggle('overlay-open', tab !== 'operations');
  clearInterval(ui.auditTimer);
  if (tab === 'diagnostics') { renderDiagnostics(store, ui.role); fillWhatIfShelves(); }
  if (tab === 'audit') { refreshAudit(); ui.auditTimer = setInterval(refreshAudit, 15000); }
}
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-tab]');
  if (t && !t.closest('.tree')) switchTab(t.dataset.tab);
});

// ----------------------------------------------------------------- audit
async function refreshAudit() {
  try {
    const [hist, stats] = await Promise.all([
      api.history(ui.rangeMin, BUCKET[ui.rangeMin] || 30),
      api.stats(ui.rangeMin / 60),
    ]);
    historyCache = hist;
    drawHistoryChart();
    renderKpis(stats, store.config);
    $('#hist-meta').textContent = `${ui.rangeMin >= 60 ? `${ui.rangeMin / 60} h` : `${ui.rangeMin} min`} · ${hist.bucket}s buckets`;
  } catch (err) {
    $('#hist-meta').textContent = `REST API unavailable (${err.message})`;
  }
  refreshEvents();
}
function drawHistoryChart() {
  if (!historyCache) return;
  const palette = ['#3b82f6', '#f97316', '#22c55e', '#a855f7'];
  const series = Object.entries(historyCache.series).map(([id, rows], i) => ({
    label: `Shelf ${id}`, color: palette[i % palette.length], x: rows.map((r) => r.ts * 1000), y: rows.map((r) => r.t_mean),
  }));
  const th = store.config.thresholds;
  charts.hist.opts.thresholds = [
    { value: th.warn, color: '#f5b031', label: `warn ${th.warn} °C` },
    { value: th.crit, color: '#ef4444', label: `critical ${th.crit} °C` },
  ];
  charts.hist.setData(series);
}
async function refreshEvents() {
  try {
    const events = await api.events({ limit: 300, severity: ui.sevFilter });
    renderEvents(events, ui.role, ackEvent);
  } catch {
    renderEvents(store.events.slice().reverse().filter((e) => !ui.sevFilter || e.severity === ui.sevFilter), ui.role, ackEvent);
  }
}
async function ackEvent(id) {
  try {
    await api.ack(id);
    const ev = store.events.find((e) => e.id === id);
    if (ev) { ev.acked = 1; ev.acked_by = ui.user?.username; }
    renderBellNow();
    refreshEvents();
  } catch (err) { toast({ severity: 'warning', type: 'api', message: `Acknowledge failed: ${err.message}` }); }
}
$('#range-seg').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  ui.rangeMin = Number(b.dataset.min);
  $$('#range-seg button').forEach((x) => x.classList.toggle('active', x === b));
  $('#export-csv').href = api.exportUrl(Math.max(1, ui.rangeMin / 60));
  refreshAudit();
});
$('#event-filter').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  ui.sevFilter = b.dataset.sev;
  $$('#event-filter button').forEach((x) => x.classList.toggle('active', x === b));
  refreshEvents();
});
$('#export-csv').href = api.exportUrl(1);
$('#btn-apps').addEventListener('click', () => { window.location.href = api.exportUrl(24); });

// ------------------------------------------------------------------ bell
function renderBellNow() {
  renderBell(store.events, async (active) => {
    await Promise.allSettled(active.filter((e) => e.id).map((e) => api.ack(e.id)));
    active.forEach((e) => { e.acked = 1; });
    renderBellNow();
    if (ui.tab === 'audit') refreshEvents();
  });
}
$('#btn-bell').addEventListener('click', (e) => { e.stopPropagation(); $('#bell-dropdown').hidden = !$('#bell-dropdown').hidden; });
document.addEventListener('click', (e) => { if (!e.target.closest('.bell-wrap')) $('#bell-dropdown').hidden = true; });

// ------------------------------------------------------------- actuators
function currentNode() { return store.shelves[ui.shelf]?.node_id; }
function renderActuatorMode() {
  const node = currentNode();
  const manual = node && store.status?.nodes?.[node]?.manual_override;
  const chipEl = $('#act-mode');
  chipEl.textContent = manual ? 'MANUAL' : 'AUTO';
  chipEl.className = `chip ${manual ? 'warn' : 'live'}`;
  const locked = ui.role === 'operator';
  $('#actuator-card').classList.toggle('locked', locked);
  $('#act-hint').textContent = locked
    ? 'Sign in as an Engineer or Admin to override actuators.'
    : manual ? `Manual override latched on ${node}.` : `Edge AI drives the status light on ${node || 'node'} automatically.`;
}
$('#actuator-card').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-act]'); if (!b) return;
  const node_id = currentNode();
  if (!node_id) { toast({ severity: 'warning', type: 'actuator', message: 'No node online for this shelf' }); return; }
  const map = {
    'led-red': { led: 'red', override: true }, 'led-amber': { led: 'amber', override: true },
    'led-green': { led: 'green', override: true }, 'led-off': { led: 'off', override: true },
    'cooler-off': { cooler: 0, override: true }, 'cooler-on': { cooler: 1, override: true },
    auto: { override: false },
  };
  try {
    await api.actuate({ node_id, ...map[b.dataset.act] });
    toast({ severity: 'info', type: 'actuator', message: `${b.textContent.trim()} → ${node_id}` });
  } catch (err) {
    toast({ severity: 'warning', type: 'actuator', message: `Command failed: ${err.message}` });
  }
});

// --------------------------------------------------------- garage door
// Any signed-in user may open/close the door (server-side: POST /api/door, logged with the username).
$('#door-ctl').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-door]'); if (!b || b.disabled) return;
  const node = enclosureFrame(store)?.node_id;
  if (!node) { toast({ severity: 'warning', type: 'actuator', message: 'No node with door servos online' }); return; }
  b.disabled = true;
  try {
    await api.door(node, b.dataset.door);
    toast({ severity: 'info', type: 'actuator', message: `Door ${b.dataset.door} → ${node}` });
  } catch (err) {
    toast({ severity: 'warning', type: 'actuator', message: `Door command failed: ${err.message}` });
  } finally { scheduleRender(); }
});

// ------------------------------------------------------------ wiring layer
function setWiring(on) {
  ui.wiring = on;
  $('#toggle-wiring').classList.toggle('active', on);
  scene.setWiring(on);
}
$('#toggle-wiring').addEventListener('click', () => setWiring(!ui.wiring));

// ------------------------------------------------------------------ role
// The server enforces permissions (403 on /api/actuators for operators); this only mirrors them in the UI.
function applyRole() {
  ui.role = ui.user?.role || 'operator';
  $('#role-select').value = ui.role;
  $('#profile-name').textContent = ui.user ? (ui.user.full_name || ui.user.username) : ROLE_NAMES[ui.role];
  $('#profile-name').title = ui.user ? `${ui.user.username} · ${ROLE_NAMES[ui.role]}` : '';
  renderActuatorMode();
}
applyRole();

// --------------------------------------------------------- sidebar & misc
const app = $('#app');
function toggleSidebar(force) {
  const collapsed = force ?? !app.classList.contains('sidebar-collapsed');
  app.classList.toggle('sidebar-collapsed', collapsed);
  $('#rail-sidebar').classList.toggle('active', !collapsed);
  storage.set('cct.sidebar', collapsed ? '1' : '0');
}
toggleSidebar(storage.get('cct.sidebar', '0') === '1');
$('#sidebar-collapse').addEventListener('click', () => toggleSidebar(true));
$('#rail-sidebar').addEventListener('click', () => toggleSidebar());
$('#mobile-menu').addEventListener('click', () => app.classList.toggle('mobile-open'));
$('#theme-toggle').addEventListener('click', () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'));

$('#cam-reset').addEventListener('click', () => { ui.sensor = null; scene.select(null, null); scene.setView('iso'); });
$('#cam-top').addEventListener('click', () => scene.setView('top'));
$('#cam-front').addEventListener('click', () => scene.setView('front'));
$('#toggle-labels').addEventListener('click', (e) => {
  ui.labels = !ui.labels; scene.setLabelsVisible(ui.labels); e.currentTarget.classList.toggle('active', ui.labels);
});
$('#toggle-rotate').addEventListener('click', (e) => {
  const on = !e.currentTarget.classList.contains('active'); scene.setAutoRotate(on); e.currentTarget.classList.toggle('active', on);
});

// help / settings modal
const modal = $('#help-modal');
$('#rail-help').addEventListener('click', () => { modal.hidden = false; });
$('#rail-settings').addEventListener('click', () => { modal.hidden = false; });
$('#help-close').addEventListener('click', () => { modal.hidden = true; });
modal.addEventListener('click', (e) => { if (e.target === modal) modal.hidden = true; });
$('#set-power').addEventListener('input', (e) => { const v = Number(e.target.value); $('#out-power').textContent = v.toFixed(1); scene.setHeatOptions({ power: v }); });
$('#set-opacity').addEventListener('input', (e) => { const v = Number(e.target.value); $('#out-opacity').textContent = v.toFixed(2); scene.setHeatOptions({ opacity: v }); });
$('#set-contours').addEventListener('change', (e) => scene.setHeatOptions({ contours: e.target.checked }));

// lock screen (UI only – real authentication belongs in a reverse proxy)
$('#rail-logout').addEventListener('click', async () => {
  try { await api.logout(); } catch { /* API down – drop to login anyway */ }
  location.replace(LOGIN_PAGE);
});

// sensor search
const searchInput = $('#sensor-search');
const results = $('#search-results');
function searchIndex() {
  const out = [];
  for (const id of store.config.shelves) {
    for (const s of store.config.sensors) {
      const f = store.shelves[id];
      const t = s.kind === 'dht22' ? f?.dht?.t : f?.probes?.[s.key];
      out.push({ id, key: s.key, text: `Shelf ${id} · ${SHORT_NAMES[s.key]} ${s.label}`, t });
    }
  }
  return out;
}
searchInput.addEventListener('input', () => {
  const q = searchInput.value.trim().toLowerCase();
  if (!q) { results.hidden = true; return; }
  const hits = searchIndex().filter((x) => x.text.toLowerCase().includes(q)).slice(0, 8);
  results.innerHTML = hits.map((h, i) => `<li data-id="${h.id}" data-key="${h.key}" class="${i === 0 ? 'hl' : ''}"><span>${h.text}</span><b>${h.t != null ? `${h.t.toFixed(1)}°` : ''}</b></li>`).join('')
    || '<li class="muted">No sensor matches</li>';
  results.hidden = false;
});
searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { const li = results.querySelector('li[data-id]'); if (li) { select(li.dataset.id, li.dataset.key); results.hidden = true; searchInput.blur(); } }
  if (e.key === 'Escape') { results.hidden = true; searchInput.blur(); }
});
results.addEventListener('mousedown', (e) => {
  const li = e.target.closest('li[data-id]'); if (!li) return;
  select(li.dataset.id, li.dataset.key); results.hidden = true; searchInput.value = '';
});
searchInput.addEventListener('blur', () => setTimeout(() => { results.hidden = true; }, 150));

// keyboard shortcuts
document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, select, textarea')) return;
  const k = e.key.toLowerCase();
  if (k === '1') switchTab('operations');
  else if (k === '2') switchTab('diagnostics');
  else if (k === '3') switchTab('audit');
  else if (k === '[') toggleSidebar();
  else if (k === 't') $('#theme-toggle').click();
  else if (k === 'l') $('#toggle-labels').click();
  else if (k === 'r') $('#cam-reset').click();
  else if (k === 'w') setWiring(!ui.wiring);
  else if (k === 'v') setViewMode(ui.view === 'warehouse' ? 'prototype' : 'warehouse');
  else if (k === '/') { e.preventDefault(); searchInput.focus(); }
  else if (k === 'escape') { modal.hidden = true; $('#bell-dropdown').hidden = true; }
});

// clock
setInterval(() => { $('#hud-clock').textContent = new Date().toLocaleTimeString([], { hour12: false }); }, 1000);

// expose for debugging in the browser console
window.coldchain = { store, scene, ui, api };
