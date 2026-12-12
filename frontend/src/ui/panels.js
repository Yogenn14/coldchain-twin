/**
 * DOM renderers for the sidebar, telemetry dock, AI diagnostics overlay and
 * audit overlay. Pure functions of (store state, ui state) -> DOM.
 */
import { FEATURE_LABELS, SHORT_NAMES } from '../config.js';
import { tempToCss } from '../twin/heatmapMaterial.js';

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (v, d = 1, unit = '') => (v == null || Number.isNaN(v) ? '--' : `${Number(v).toFixed(d)}${unit}`);
const icon = (id) => `<svg><use href="#${id}"/></svg>`;
export const timeStr = (ts) => new Date(ts * 1000).toLocaleTimeString([], { hour12: false });
const dateTimeStr = (ts) => { const d = new Date(ts * 1000); return `${d.toLocaleDateString([], { month: 'short', day: '2-digit' })} ${d.toLocaleTimeString([], { hour12: false })}`; };

export function healthClass(h) {
  if (h == null) return '';
  if (h < 50) return 'crit';
  if (h < 85) return 'warn';
  return 'ok';
}

// ---------------------------------------------------------------- sidebar
export function buildHierarchy(root, config, onPick, onAsset = null) {
  const equipment = (config.assets || []).filter((a) => a.category !== 'sensor').map((a) => `
        <li><div class="tree-item" data-asset="${esc(a.id)}">${icon(a.category === 'cooling' ? 'i-bolt' : a.category === 'access' ? 'i-door' : a.category === 'control' ? 'i-chip' : a.category === 'safety' ? 'i-alert' : 'i-folder')}<span>${esc(a.name)}</span><span class="val" data-tree-val="asset:${esc(a.id)}">${a.status !== 'installed' ? 'planned' : ''}</span></div></li>`).join('');
  const planned = new Set(config.planned_shelves || []);
  const shelves = config.shelves.map((id) => `
    <li>
      <div class="tree-item" data-shelf="${id}">${icon('i-chev-down').replace('<svg>', '<svg class="caret">')}${icon('i-shelf')}<span>Shelf ${id}</span><span class="val" data-tree-val="${id}">${planned.has(id) ? 'no node' : '--'}</span></div>
      <ul>
        ${config.sensors.map((s) => `<li><div class="tree-item" data-shelf="${id}" data-key="${s.key}">${icon(s.kind === 'dht22' ? 'i-drop' : 'i-thermo')}<span>${esc(SHORT_NAMES[s.key] || s.key)} · ${esc(s.label.replace(/^.*\((.*)\)$/, '$1'))}</span><span class="val" data-tree-val="${id}:${s.key}">--</span></div></li>`).join('')}
        <li><div class="tree-item" data-shelf="${id}" data-key="door">${icon('i-door')}<span>Door (reed switch)</span><span class="val" data-tree-val="${id}:door">--</span></div></li>
      </ul>
    </li>`).join('');
  root.innerHTML = `
    <li>
      <div class="tree-item" data-root>${icon('i-chev-down').replace('<svg>', '<svg class="caret">')}${icon('i-server')}<span>Cold-Chain Warehouse</span></div>
      <ul>
        <li>
          <div class="tree-item">${icon('i-chev-down').replace('<svg>', '<svg class="caret">')}${icon('i-chip')}<span>Edge Gateway · RPi 3B</span></div>
          <ul>
            <li>
              <div class="tree-item">${icon('i-chev-down').replace('<svg>', '<svg class="caret">')}${icon('i-folder')}<span>Rack 01</span></div>
              <ul>${shelves}</ul>
            </li>
            ${equipment ? `<li>
              <div class="tree-item">${icon('i-chev-down').replace('<svg>', '<svg class="caret">')}${icon('i-bolt')}<span>Equipment</span></div>
              <ul>${equipment}</ul>
            </li>` : ''}
          </ul>
        </li>
      </ul>
    </li>`;
  root.addEventListener('click', (e) => {
    const item = e.target.closest('.tree-item');
    if (!item) return;
    if (e.target.closest('.caret')) { item.classList.toggle('collapsed'); return; }
    if (item.dataset.asset) { onAsset?.(item.dataset.asset); return; }
    const shelf = item.dataset.shelf;
    if (shelf) onPick(shelf, item.dataset.key && item.dataset.key !== 'door' ? item.dataset.key : null);
  });
}

export function updateHierarchy(root, store, ui) {
  for (const [id, f] of Object.entries(store.shelves)) {
    const set = (k, v) => { const e = root.querySelector(`[data-tree-val="${k}"]`); if (e) e.textContent = v; };
    set(id, f.ai?.health != null ? `${Math.round(f.ai.health)}%` : '--');
    for (const [k, v] of Object.entries(f.probes || {})) set(`${id}:${k}`, fmt(v, 1, '°'));
    set(`${id}:front_dht`, fmt(f.dht?.t, 1, '°'));
    set(`${id}:door`, f.door ? 'OPEN' : 'closed');
    for (const a of store.config.assets || []) {
      if (a.binding === 'cooler' && a.shelf === id && a.status === 'installed') {
        const c = f.equipment?.cooler;
        set(`asset:${a.id}`, c === 1 ? 'ON' : c === 0 ? 'idle' : '--');
      }
    }
  }
  const door = Object.values(store.shelves).some((f) => f.door);
  const ef = enclosureFrame(store);
  const d = root.querySelector('[data-tree-val="asset:door"]');
  if (d) d.textContent = ef?.door_ctl?.fault ? 'FAULT' : Object.keys(store.shelves).length ? (door ? 'OPEN' : 'closed') : '--';
  const sm = root.querySelector('[data-tree-val="asset:smoke"]');
  if (sm) sm.textContent = ef ? (ef.smoke == null ? 'pre-heat' : String(ef.smoke)) : '--';
  root.querySelectorAll('.tree-item[data-shelf]').forEach((e) => {
    const sel = e.dataset.shelf === ui.shelf && ((e.dataset.key || null) === (ui.sensor || null));
    e.classList.toggle('selected', sel);
  });
  root.querySelectorAll('.tree-item[data-asset]').forEach((e) => e.classList.toggle('selected', e.dataset.asset === ui.asset));
}

/** The frame that carries the enclosure hardware (door servos, MQ-2) – rack A's node on the prototype. */
export function enclosureFrame(store) {
  return Object.values(store.shelves).find((f) => f.door_ctl || f.smoke != null)
    || Object.values(store.shelves).find((f) => 'smoke' in f && 'door_ctl' in f && f.node_id === store.config.enclosure?.node?.id);
}

export function renderDevices(root, store) {
  const now = store.status?.ts ?? Date.now() / 1000;
  const nodes = store.status?.nodes || {};
  const rows = [];
  rows.push(`<li>${icon('i-chip')}<span class="name">Edge service · MQTT</span>${chip(store.state === 'open' && store.status?.mqtt !== false ? 'live' : 'offline', store.state === 'open' ? 'Live' : 'Down')}</li>`);
  for (const [id, n] of Object.entries(nodes)) {
    const cls = n.state === 'online' ? 'live' : n.state === 'stale' ? 'warn' : 'offline';
    rows.push(`<li>${icon('i-server')}<span class="name" title="${esc(n.ip || '')} fw ${esc(n.fw || '')}">${esc(id)}${n.rssi ? ` <span class="muted small">${n.rssi} dBm</span>` : ''}</span>${chip(cls, n.state === 'online' ? 'Live' : n.state)}</li>`);
  }
  for (const id of store.config.shelves) {
    if (store.isPlanned(id)) {
      rows.push(`<li>${icon('i-shelf')}<span class="name">Rack ${id} · node not built yet</span>${chip('plain', 'Planned')}</li>`);
      continue;
    }
    const f = store.shelves[id];
    const stale = store.isStale(id, 6000);
    const invalid = new Set(f?.ai?.invalid_probes || []);
    for (const s of store.config.sensors) {
      let cls = 'live', txt = 'Live';
      if (stale) { cls = 'offline'; txt = 'Offline'; }
      else if (s.kind === 'dht22' ? f?.dht?.t == null : invalid.has(s.key)) { cls = 'crit'; txt = 'Fault'; }
      rows.push(`<li>${icon(s.kind === 'dht22' ? 'i-drop' : 'i-thermo')}<span class="name">${id} · ${SHORT_NAMES[s.key]} ${s.kind === 'dht22' ? 'DHT22' : 'DS18B20'}</span>${chip(cls, txt)}</li>`);
    }
  }
  root.innerHTML = rows.join('');
  void now;
}

const chip = (cls, txt) => `<span class="chip ${cls}">${esc(txt)}</span>`;

export function renderHealthCard(store, ui) {
  const card = $('#health-card');
  const f = store.shelves[ui.shelf];
  const stale = store.isStale(ui.shelf, 6000);
  const h = f?.ai?.health;
  card.className = `health-card ${stale ? '' : healthClass(h)}`;
  $('#health-value').textContent = h != null && !stale ? `${Math.round(h)}%` : '--%';
  const label = store.isPlanned(ui.shelf) ? `Rack ${ui.shelf} has no node yet – add a second ESP8266 (SHELF_ID "${ui.shelf}")` :
    !f ? 'Awaiting telemetry…' : stale ? 'Shelf offline' :
    !f.ai?.ready ? f.ai?.advice || 'Calibrating baseline…' :
    h >= 85 && f.ai.label === 'Normal' ? 'Healthy – no action required' : `(${f.ai.label}${f.ai.advice && f.ai.label !== 'Normal' ? ` – ${f.ai.advice}` : ''})`;
  $('#health-label').textContent = label;
  $('#health-sub').textContent = `Shelf ${ui.shelf} · Isolation Forest + envelope`;
}

// ------------------------------------------------------------------- dock
export function renderShelfSeg(root, config, ui, onPick) {
  root.innerHTML = config.shelves.map((id) => `<button data-shelf="${id}" class="${id === ui.shelf ? 'active' : ''}">${id}</button>`).join('');
  root.onclick = (e) => { const b = e.target.closest('button'); if (b) onPick(b.dataset.shelf, null); };
}

export function renderDock(store, ui, charts) {
  const f = store.shelves[ui.shelf];
  const { scale, thresholds } = store.config;
  const list = $('#telemetry-list');
  const items = store.config.sensors.map((s) => {
    const t = s.kind === 'dht22' ? f?.dht?.t : f?.probes?.[s.key];
    const bad = s.kind !== 'dht22' && (f?.ai?.invalid_probes || []).includes(s.key);
    const pct = t == null || bad ? 0 : Math.max(2, Math.min(100, ((t - (scale.min - 2)) / (scale.max - scale.min + 4)) * 100));
    const col = bad ? 'var(--muted)' : tempToCss(t, scale.min, scale.max);
    return `<li data-key="${s.key}" class="${ui.sensor === s.key ? 'selected' : ''}">
      <div class="row"><span>${s.kind === 'dht22' ? 'Ambient (DHT22)' : `Temperature ${SHORT_NAMES[s.key]}`}</span><b style="color:${col}">${bad ? 'FAULT' : fmt(t, 1, ' °C')}</b></div>
      <div class="bar"><i style="width:${pct}%;background:${col}"></i></div></li>`;
  });
  items.push(`<li data-key="rh"><div class="row"><span>Humidity RH</span><b>${fmt(f?.dht?.rh, 1, ' %')}</b></div>
      <div class="bar"><i style="width:${f?.dht?.rh ?? 0}%;background:var(--accent)"></i></div></li>`);
  list.innerHTML = items.join('');

  const ef = enclosureFrame(store);
  const ctl = ef?.door_ctl;
  const door = $('#door-state');
  const fault = ctl?.fault === 'jammed' ? 'JAMMED / FORCED OPEN' : ctl?.fault === 'stuck_shut' ? 'STUCK SHUT' : '';
  const anyF = f || ef;
  door.textContent = fault || (!anyF ? '--' : anyF.door ? `OPEN ${Math.round(anyF.door_open_s || 0)} s` : 'Closed');
  door.className = fault ? 'fault' : anyF?.door ? 'open' : 'closed';
  const node = ef?.node_id;
  $('#door-ctl').querySelectorAll('button').forEach((b) => {
    b.disabled = !node || store.isStale(ef.shelf_id, 6000) || (b.dataset.door === 'open' ? ctl?.cmd === 1 : ctl?.cmd === 0 && !fault);
    b.title = node ? `${b.dataset.door === 'open' ? 'Lift' : 'Lower'} the garage door on ${node}` : 'No node with door servos online';
  });
  const smoke = $('#smoke-state');
  const sth = store.config.smoke || { warn: 300, crit: 350 };
  const sv = ef?.smoke;
  smoke.textContent = !ef ? '--' : sv == null ? 'pre-heating' : `${sv} ${sv >= sth.crit ? '· ALARM' : sv >= sth.warn ? '· rising' : '· clear'}`;
  smoke.className = sv == null ? '' : sv >= sth.crit ? 'crit' : sv >= sth.warn ? 'warn' : '';
  $('#rh-value').textContent = fmt(f?.dht?.rh, 0, '%');

  const h = store.history[ui.shelf];
  if (h) {
    charts.rh.setData([{ x: h.ts, y: h.rh, color: '#3b82f6' }]);
    charts.score.setData([{ x: h.ts, y: h.score, color: '#f5b031' }]);
  } else {
    charts.rh.setData([]);           // no history for this shelf (e.g. planned rack) – don't show the previous one
    charts.score.setData([]);
  }
  const ai = f?.ai;
  $('#pm-score').textContent = ai?.ready ? ai.anomaly_score.toFixed(2) : '--';
  $('#pm-drift').textContent = ai?.ready ? `${ai.dtdt >= 0 ? '+' : ''}${ai.dtdt.toFixed(2)}°/m` : '--';
  $('#pm-ttb').textContent = ai?.ttb_min != null ? (ai.ttb_min > 600 ? '>10 h' : `${Math.round(ai.ttb_min)} min`) : '—';
  renderForecast(f, h, charts.fc, thresholds);

  const alerts = [];
  if (sv != null && sv >= sth.warn) alerts.push([sv >= sth.crit ? 'crit' : 'warn', 'i-alert', `Smoke / gas: MQ-2 ${sv} (${sv >= sth.crit ? 'critical' : 'warning'} ≥ ${sv >= sth.crit ? sth.crit : sth.warn})`]);
  if (fault) alerts.push([ctl.fault === 'jammed' ? 'crit' : 'warn', 'i-door', ctl.fault === 'jammed' ? 'Door forced open / jammed while commanded shut' : 'Door did not lift – check servo horns / hinge']);
  if (store.isPlanned(ui.shelf)) alerts.push(['ok', 'i-check', `Rack ${ui.shelf}: awaiting its node (planned)`]);
  else if (!f) alerts.push(['ok', 'i-check', 'Waiting for first telemetry frame']);
  else if (store.isStale(ui.shelf, 6000)) alerts.push(['crit', 'i-alert', `Shelf ${ui.shelf} offline – no telemetry`]);
  else {
    if (!ai?.ready) alerts.push(['ok', 'i-check', ai?.advice || 'Calibrating baseline']);
    else if (ai.is_anomaly) alerts.push([ai.health < 50 ? 'crit' : 'warn', 'i-alert', `Anomaly detected: ${ai.label}`]);
    else if (ai.label !== 'Normal') alerts.push(['warn', 'i-alert', `Watch: ${ai.label}`]);
    else alerts.push(['ok', 'i-check', 'Thermal behaviour nominal']);
    if (ai?.advice && ai.label !== 'Normal') alerts.push([ai.is_anomaly ? 'crit' : 'warn', 'i-alert', `Alert: ${ai.advice}`]);
    const why = Object.entries(ai?.contributions || {}).slice(0, 2);
    if (why.length && ai.anomaly_score >= 0.5) alerts.push(['warn', 'i-brain', `Driven by: ${why.map(([k, v]) => `${FEATURE_LABELS[k]?.[0] || k} ${Math.round(v)}%`).join(', ')}`]);
    const fc = f.twin?.forecast;
    if (fc?.breach_prob >= 0.2) alerts.push([fc.breach_prob >= 0.5 ? 'crit' : 'warn', 'i-alert', `Forecast: ${Math.round(fc.breach_prob * 100)}% chance of exceeding ${thresholds.crit} °C${fc.breach_eta_min ? ` in ~${Math.round(fc.breach_eta_min)} min` : ''}`]);
    if (f.twin?.margin_pct != null && f.twin.margin_pct < 60) alerts.push(['warn', 'i-bolt', `Cooling margin ${Math.round(f.twin.margin_pct)}% of baseline`]);
    const maxT = Math.max(...Object.values(f.probes || {}).filter((v) => v != null && v > -100));
    if (maxT >= thresholds.crit) alerts.push(['crit', 'i-alert', `Critical: ${maxT.toFixed(1)} °C ≥ ${thresholds.crit} °C`]);
    if (f.door && f.door_open_s > 30) alerts.push(['warn', 'i-door', `Door open ${Math.round(f.door_open_s)} s`]);
  }
  $('#pm-alerts').innerHTML = alerts.map(([c, i, t]) => `<div class="alert ${c}">${icon(i)}<span>${esc(t)}</span></div>`).join('');
}

// ----------------------------------------------------------- equipment
const coolerText = (eq) => (eq?.cooler === 1 ? 'RUNNING' : eq?.cooler === 0 ? 'Idle' : '--');
const durText = (s) => (s == null ? '--' : s < 60 ? `${Math.round(s)} s` : s < 3600 ? `${Math.floor(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);

export function renderEquipment(store, ui) {
  const f = store.shelves[ui.shelf];
  const eq = f?.equipment;
  const chipEl = $('#cool-state');
  chipEl.textContent = coolerText(eq);
  chipEl.className = `chip ${eq?.cooler === 1 ? 'live' : eq?.cooler === 0 ? 'plain' : 'offline'}`;
  $('#cool-duty').textContent = fmt(eq?.duty_pct, 0, '%');
  $('#cool-cycles').textContent = fmt(eq?.cycles_per_h, 1);
  $('#cool-on').textContent = eq?.cooler === 1 ? durText(eq.on_s) : '--';
  $('#cool-bar').style.width = `${eq?.duty_pct ?? 0}%`;
  const cond = f?.alarm?.conditions || {};
  const notes = [];
  if (cond.cooling) notes.push(['warn', 'Running but temperature still rising – check Peltier, heatsink fan, seal']);
  if (cond.duty) notes.push(['warn', `Overworked: duty ${fmt(eq?.duty_pct, 0, '%')} – possible gasket leak or degraded cooling`]);
  if (!notes.length && eq?.cooler != null) notes.push(['ok', eq.control === 'fixed'
    ? 'Peltier wired straight to 12 V – runs continuously (100 % duty is normal); node thermostat once the MOSFET is fitted'
    : `Duty over last ${fmt(eq.window_min, 0)} min · thermostat on the node (26.5 / 24.5 °C)`]);
  if (eq == null || eq.cooler == null) notes.push(['ok', 'Node does not report cooler state yet (firmware ≥ 2.5.0)']);
  $('#cool-notes').innerHTML = notes.map(([c, t]) => `<div class="alert ${c}">${icon(c === 'ok' ? 'i-check' : 'i-alert')}<span>${esc(t)}</span></div>`).join('');
}

/** Asset information panel: register data + live state for the selected asset. */
export function renderAssetCard(store, ui) {
  const card = $('#asset-card');
  const a = (store.config.assets || []).find((x) => x.id === ui.asset);
  card.hidden = !a;
  if (!a) return;
  const f = a.shelf ? store.shelves[a.shelf] : Object.values(store.shelves)[0];
  const live = [];
  if (a.binding === 'sensor') {
    const s = store.config.sensors.find((x) => x.key === a.key);
    const v = s?.kind === 'dht22' ? f?.dht?.t : f?.probes?.[a.key];
    const bad = (f?.ai?.invalid_probes || []).includes(a.key) || v == null;
    live.push(['Reading', bad ? 'FAULT / no data' : `${v.toFixed(2)} °C`]);
    if (s?.kind === 'dht22') live.push(['Humidity', fmt(f?.dht?.rh, 1, ' %')]);
    live.push(['Shelf health', fmt(f?.ai?.health, 0, '%')]);
  } else if (a.binding === 'cooler') {
    const eq = f?.equipment;
    if (a.status !== 'installed') live.push(['State', 'Planned – not installed']);
    else {
      live.push(['State', coolerText(eq)], ['ON for', eq?.cooler === 1 ? durText(eq.on_s) : '--'],
        ['Duty (window)', fmt(eq?.duty_pct, 1, '%')], ['Cycles / h', fmt(eq?.cycles_per_h, 1)],
        ['Alarm', f?.alarm?.conditions?.cooling ? 'Cooling ineffective' : f?.alarm?.conditions?.duty ? 'Overworked' : 'None']);
    }
  } else if (a.binding === 'door') {
    const open = Object.values(store.shelves).find((x) => x.door);
    const ctl = enclosureFrame(store)?.door_ctl;
    live.push(['Reed switch', open ? `OPEN ${Math.round(open.door_open_s || 0)} s` : 'Shut'],
      ['Servo command', ctl ? (ctl.cmd ? 'OPEN' : 'CLOSE') : '--'], ['Servo angle', ctl?.angle != null ? `${Math.round(ctl.angle)}°` : '--'],
      ['Fault', ctl?.fault === 'jammed' ? 'Jammed / forced open' : ctl?.fault === 'stuck_shut' ? 'Stuck shut' : 'None']);
  } else if (a.binding === 'smoke') {
    const ef = enclosureFrame(store);
    const th = store.config.smoke || { warn: 300, crit: 350 };
    const v = ef?.smoke;
    live.push(['Reading (raw ADC)', !ef ? '--' : v == null ? 'pre-heating' : String(v)],
      ['Status', v == null ? '--' : v >= th.crit ? 'CRITICAL' : v >= th.warn ? 'Warning' : 'Clear'],
      ['Thresholds', `warn ${th.warn} · crit ${th.crit}`]);
  } else if (a.binding === 'node') {
    const nodes = store.status?.nodes || {};
    const id = nodes[store.config.enclosure?.node?.id] ? store.config.enclosure.node.id : Object.keys(nodes)[0];
    const n = nodes[id];
    live.push(['Node', id || '--'], ['State', n?.state || '--'], ['Signal', n?.rssi ? `${n.rssi} dBm` : '--'], ['Firmware', n?.fw || '--'],
      ['IP', n?.ip || '--'], ['Cooler control', n?.cooler_ctl || '--'], ['Control', n?.manual_override ? 'Manual override' : 'Auto']);
  } else if (a.binding === 'alarm') {
    const lv = Object.values(store.shelves).map((x) => x.alarm?.level || 'normal');
    const level = lv.includes('critical') ? 'critical' : lv.includes('warning') ? 'warning' : 'normal';
    live.push(['Light', level === 'critical' ? 'RED' : level === 'warning' ? 'YELLOW' : 'GREEN']);
  }
  const rec = (v) => (v ? esc(v) : '<span class="muted">not recorded</span>');
  $('#asset-title').textContent = a.name;
  $('#asset-status').textContent = a.status === 'installed' ? 'Installed' : 'Planned';
  $('#asset-status').className = `chip ${a.status === 'installed' ? 'live' : 'warn'}`;
  $('#asset-body').innerHTML = `
    <dl class="asset-dl">
      <dt>Model</dt><dd>${esc(a.model)}</dd>
      <dt>Specification</dt><dd>${esc(a.spec)}</dd>
      <dt>Location</dt><dd>${esc(a.location)}</dd>
      <dt>Real-world equivalent</dt><dd>${esc(a.equivalent)}</dd>
      <dt>Installed</dt><dd>${rec(a.installed)}</dd>
      <dt>Last calibration</dt><dd>${rec(a.calibrated)}</dd>
    </dl>
    ${live.length ? `<div class="asset-live">${live.map(([k, v]) => `<div><span class="muted small">${esc(k)}</span><b>${esc(v)}</b></div>`).join('')}</div>` : ''}`;
}

// ------------------------------------------------------- AI diagnostics tab
function gauge(h) {
  const r = 46, c = 2 * Math.PI * r;
  const v = h == null ? 0 : Math.max(0, Math.min(100, h));
  const color = h == null ? 'var(--muted)' : h < 50 ? 'var(--crit)' : h < 85 ? 'var(--warn)' : 'var(--ok)';
  return `<div class="gauge"><svg viewBox="0 0 112 112"><circle cx="56" cy="56" r="${r}" fill="none" stroke="var(--panel-3)" stroke-width="10"/>
    <circle cx="56" cy="56" r="${r}" fill="none" stroke="${color}" stroke-width="10" stroke-linecap="round" stroke-dasharray="${(c * v) / 100} ${c}"/></svg>
    <div class="g-val"><div><b>${h == null ? '--' : Math.round(h)}%</b><span>health</span></div></div></div>`;
}

/** Recent measured mean temperature joined to the twin's forecast (p50 dashed, p05–p95 band). */
function renderForecast(f, h, chart, thresholds) {
  if (!chart) return;
  const fc = f?.twin?.forecast;
  const meta = $('#fc-meta');
  if (!fc) { chart.setData([]); meta.textContent = f?.twin ? 'fitting…' : 'needs cooler state'; return; }
  const t0 = f.ts * 1000;
  const past = h ? h.ts.map((x, i) => [x, h.t_mean[i]]).filter(([x]) => x >= t0 - 15 * 60e3) : [];
  const fx = fc.minutes.map((m) => t0 + m * 60e3);
  chart.opts.thresholds = [{ value: thresholds.crit, color: '#ef4444', label: `critical ${thresholds.crit} °C` }];
  chart.setData([
    { x: past.map((p) => p[0]), y: past.map((p) => p[1]), color: '#3b82f6', label: 'measured' },
    { x: fx, y: fc.p50, lo: fc.p05, hi: fc.p95, color: '#f5b031', dash: true, label: `forecast +${fc.minutes.at(-1)} min` },
  ]);
  const n = fc.minutes.length - 1;
  meta.textContent = `+${fc.minutes[n]} min: ${fc.p50[n].toFixed(1)} °C (${fc.p05[n].toFixed(1)}–${fc.p95[n].toFixed(1)}) · breach ${Math.round(fc.breach_prob * 100)}%`;
}

function twinBlock(id, tw, role) {
  if (!tw) return `<div class="twin-block"><h5>Digital twin (grey-box)</h5><div class="muted small">Waiting for ≥10 min of data with cooler state…</div></div>`;
  const fc = tw.forecast;
  const m = (label, v, sub = '') => `<div class="metric"><span>${label}</span><b>${v}</b>${sub ? `<small class="muted"> ${sub}</small>` : ''}</div>`;
  const marginCls = tw.margin_pct == null ? '' : tw.margin_pct < 60 ? 'style="color:var(--crit)"' : tw.margin_pct < 85 ? 'style="color:var(--warn)"' : 'style="color:var(--ok)"';
  return `<div class="twin-block">
      <h5>Digital twin (grey-box) ${tw.baseline ? chip('live', 'Baseline locked') : chip('warn', 'Learning baseline')}
        ${role === 'admin' && tw.baseline ? `<button class="btn sm" data-reset="${esc(id)}" title="Forget the healthy reference and re-learn it">Re-learn</button>` : ''}</h5>
      <div class="metric-row">
        <div class="metric"><span>Cooling margin</span><b ${marginCls}>${fmt(tw.margin_pct, 0, '%')}</b></div>
        ${m('Capacity', fmt(tw.capacity_pct, 0, '%'), 'indicative')}
        ${m('Heat leak', tw.leak_factor != null ? `×${tw.leak_factor.toFixed(2)}` : '--', 'vs baseline')}
        ${m('Cooler RUL', tw.rul_h != null ? (tw.rul_h === 0 ? 'failed' : `${tw.rul_h} h`) : '—', tw.margin_trend_pct_h != null ? `${tw.margin_trend_pct_h} %/h` : '')}
        ${m('k_leak', tw.params ? `${(tw.params.k_leak * 1e3).toFixed(2)}` : '--', '×10⁻³ /s')}
        ${m('k_cool', tw.params ? `${(tw.params.k_cool * 1e3).toFixed(2)}` : '--', '×10⁻³ /s')}
        ${m('Fit R²', fmt(tw.r2, 2), `${fmt(tw.window_min, 0)} min window`)}
        ${m(`Breach in ${fc?.minutes?.at(-1) ?? 30} min`, fc ? `${Math.round(fc.breach_prob * 100)}%` : '--', fc?.breach_eta_min ? `ETA ${Math.round(fc.breach_eta_min)} min` : '')}
      </div></div>`;
}

function whyBlock(ai) {
  const c = Object.entries(ai?.contributions || {});
  if (!c.length) return `<div class="twin-block"><h5>Why this score</h5><div class="muted small">Score below 0.25 – nothing abnormal to explain.</div></div>`;
  return `<div class="twin-block"><h5>Why this score <span class="muted small">baseline-substitution attribution</span></h5><div class="why-list">
    ${c.map(([k, v]) => `<div class="why-row"><span>${esc(FEATURE_LABELS[k]?.[0] || k)}</span><div class="fbar"><i style="width:${Math.min(100, v)}%"></i></div><b>${Math.round(v)}%</b></div>`).join('')}
  </div></div>`;
}

/** What-if result: baseline vs scenario trajectories with uncertainty bands. */
export function renderWhatIf(res, chart, label) {
  const now = Date.now();
  const x = res.baseline.minutes.map((m) => now + m * 60e3);
  chart.opts.thresholds = [{ value: res.crit, color: '#ef4444', label: `critical ${res.crit} °C` }];
  chart.setData([
    { x, y: res.baseline.p50, lo: res.baseline.p05, hi: res.baseline.p95, color: '#3b82f6', label: 'as is' },
    { x, y: res.scenario.p50, lo: res.scenario.p05, hi: res.scenario.p95, color: '#ef4444', dash: true, label },
  ]);
  const s = res.scenario, b = res.baseline, n = s.minutes.length - 1;
  $('#wi-result').innerHTML = `Start ${res.t0.toFixed(2)} °C, cooler ${res.cooler ? 'ON' : 'off'} · after ${s.minutes[n]} min:
    as is <b>${b.p50[n].toFixed(1)} °C</b>, scenario <b>${s.p50[n].toFixed(1)} °C</b> (${s.p05[n].toFixed(1)}–${s.p95[n].toFixed(1)}).
    Probability of exceeding ${res.crit} °C: <b>${Math.round(s.breach_prob * 100)}%</b>${s.breach_eta_min ? `, expected after <b>~${Math.round(s.breach_eta_min)} min</b>` : ''}.
    Twin fit R² ${fmt(res.twin.r2, 2)}, margin ${fmt(res.twin.margin_pct, 0, '%')}.`;
}

export function renderDiagnostics(store, role = 'operator') {
  const grid = $('#diag-grid');
  const env = store.config.model?.envelope;
  grid.innerHTML = store.config.shelves.map((id) => {
    const f = store.shelves[id];
    const ai = f?.ai;
    const stale = store.isStale(id, 6000);
    const cls = !ai || stale ? '' : ai.is_anomaly ? (ai.health < 50 ? 'crit' : 'warn') : '';
    const feats = ai?.features || {};
    const rows = Object.entries(FEATURE_LABELS).map(([k, [label, unit]]) => {
      const v = feats[k];
      let pct = 0;
      if (env && v != null) {
        const lo = env.lo[k], hi = env.hi[k];
        pct = Math.max(0, Math.min(100, ((v - lo) / Math.max(hi - lo, 1e-6)) * 100));
      }
      return `<tr class="${ai?.top_feature === k ? 'top' : ''}"><td>${label}</td><td>${fmt(v, k === 'rh' ? 1 : 3)} ${unit}</td>
        <td><div class="fbar"><i style="width:${pct}%;${pct >= 99 || pct <= 1 ? 'background:var(--warn)' : ''}"></i></div></td></tr>`;
    }).join('');
    return `<div class="diag-card ${cls}">
      <div class="diag-top">${gauge(stale ? null : ai?.health)}
        <div class="diag-meta">
          <h4>Shelf ${id} ${stale ? chip('offline', 'Offline') : ai?.is_anomaly ? chip('crit', 'Anomaly') : ai?.ready ? chip('live', 'Nominal') : chip('warn', 'Calibrating')}</h4>
          <div class="diag-label">${esc(ai?.label || 'No data')}</div>
          <div class="diag-advice">${esc(ai?.advice || '')}</div>
          <div class="muted small">Node ${esc(f?.node_id || '--')} · seq ${f?.seq ?? '--'} · ${f ? timeStr(f.ts) : '--'}</div>
        </div>
      </div>
      <div class="metric-row">
        <div class="metric"><span>Anomaly score</span><b>${ai?.ready ? ai.anomaly_score.toFixed(3) : '--'}</b></div>
        <div class="metric"><span>IF score</span><b>${ai?.if_score != null ? ai.if_score.toFixed(3) : '--'}</b></div>
        <div class="metric"><span>Drift dT/dt</span><b>${ai?.ready ? `${ai.dtdt.toFixed(2)}` : '--'}<small class="muted"> °C/m</small></b></div>
        <div class="metric"><span>Time-to-breach</span><b>${ai?.ttb_min != null ? `${Math.round(ai.ttb_min)}m` : '—'}</b></div>
        <div class="metric"><span>Cooler</span><b>${coolerText(f?.equipment)}</b></div>
        <div class="metric"><span>Duty (window)</span><b>${fmt(f?.equipment?.duty_pct, 0, '%')}</b></div>
        <div class="metric"><span>Cycles / h</span><b>${fmt(f?.equipment?.cycles_per_h, 1)}</b></div>
        <div class="metric"><span>ON for</span><b>${durText(f?.equipment?.on_s)}</b></div>
      </div>
      ${twinBlock(id, f?.twin, role)}
      ${whyBlock(ai)}
      <div class="muted small" style="margin-top:8px">Feature vector (bar = position inside the learnt normal envelope)</div>
      <table class="feature-table">${rows}</table>
    </div>`;
  }).join('');

  const m = store.config.model || {};
  const rpf = m.recall_per_fault || {};
  const card = (k, v, s = '') => `<div class="kpi"><span>${k}</span><b>${v}</b>${s ? `<small> ${s}</small>` : ''}</div>`;
  $('#model-card').innerHTML = [
    card('Model', 'iForest', `${m.params?.n_estimators ?? '--'} trees · 9 features`),
    card('Precision', fmt(m.precision != null ? m.precision * 100 : null, 1, '%')),
    card('Recall', fmt(m.recall != null ? m.recall * 100 : null, 1, '%')),
    card('F1-score', fmt(m.f1, 3)),
    card('False-positive rate', fmt(m.false_positive_rate != null ? m.false_positive_rate * 100 : null, 2, '%')),
    ...Object.entries(rpf).map(([k, v]) => card(`Recall · ${k.replace('_', ' ')}`, fmt(v * 100, 1, '%'))),
    card('Trained', esc((m.trained_at || '--').replace('T', ' ')), esc(m.profile || '')),
  ].join('');
}

// ---------------------------------------------------------- audit / history
export function renderKpis(stats, config) {
  const root = $('#kpi-row');
  const shelves = stats?.shelves || {};
  const cells = [];
  for (const id of config.shelves) {
    const s = shelves[id];
    if (!s) { cells.push(`<div class="kpi"><span>Shelf ${id}</span><b>--</b><small> no data in range</small></div>`); continue; }
    cells.push(`<div class="kpi"><span>Shelf ${id} · MKT</span><b>${fmt(s.mkt, 2, ' °C')}</b><small> min ${fmt(s.t_min, 1)} / max ${fmt(s.t_max, 1)}</small></div>`);
    cells.push(`<div class="kpi"><span>Shelf ${id} · in spec</span><b>${fmt(s.pct_in_spec, 1, '%')}</b><small> door open ${fmt(s.pct_door_open, 1, '%')}</small></div>`);
    cells.push(`<div class="kpi"><span>Shelf ${id} · anomalous</span><b>${fmt(s.pct_anomalous, 1, '%')}</b><small> min health ${fmt(s.min_health, 0, '%')}</small></div>`);
    cells.push(`<div class="kpi"><span>Shelf ${id} · cooler duty</span><b>${fmt(s.pct_cooler_on, 1, '%')}</b><small> compressor ON time in range</small></div>`);
  }
  root.innerHTML = cells.join('');
}

export function renderEvents(events, role, onAck) {
  const body = $('#event-rows');
  if (!events.length) { body.innerHTML = '<tr><td colspan="6" class="muted">No events in log.</td></tr>'; return; }
  body.innerHTML = events.map((e) => `<tr class="${e.acked ? 'acked' : ''}">
      <td class="t">${dateTimeStr(e.ts)}</td><td>${esc(e.shelf_id || '—')}</td><td>${esc(e.type)}</td>
      <td>${chip(e.severity === 'critical' ? 'crit' : e.severity === 'warning' ? 'warn' : 'plain', e.severity)}</td>
      <td>${esc(e.message)}${e.acked ? `<div class="muted small">ack by ${esc(e.acked_by)}</div>` : ''}</td>
      <td>${!e.acked && e.severity !== 'info' && e.id ? `<button class="btn sm" data-ack="${e.id}">Ack</button>` : ''}</td></tr>`).join('');
  body.onclick = (ev) => { const b = ev.target.closest('[data-ack]'); if (b) onAck(Number(b.dataset.ack)); };
  void role;
}

// ------------------------------------------------------------ bell / toasts
export function renderBell(events, onAckAll) {
  const active = events.filter((e) => !e.acked && e.severity !== 'info').slice(-30).reverse();
  const badge = $('#bell-badge');
  badge.hidden = active.length === 0;
  badge.textContent = active.length > 99 ? '99+' : active.length;
  $('#bell-list').innerHTML = active.length
    ? active.map((e) => `<li><i class="sev" style="background:${e.severity === 'critical' ? 'var(--crit)' : 'var(--warn)'}"></i>
        <span>${e.shelf_id ? `<b>Shelf ${esc(e.shelf_id)}</b> · ` : ''}${esc(e.message)}</span><span class="when">${timeStr(e.ts)} · ${esc(e.type)}</span></li>`).join('')
    : '<li class="empty">No active alarms</li>';
  $('#ack-all').onclick = () => onAckAll(active);
  return active;
}

export function toast(event) {
  const stack = $('#toasts');
  const t = document.createElement('div');
  t.className = `toast ${event.severity}`;
  t.innerHTML = `${icon(event.severity === 'info' ? 'i-check' : 'i-alert')}<div><b>${esc(event.type.toUpperCase())}${event.shelf_id ? ` · Shelf ${esc(event.shelf_id)}` : ''}</b>${esc(event.message)}</div>`;
  stack.appendChild(t);
  while (stack.children.length > 4) stack.firstChild.remove();
  setTimeout(() => t.remove(), event.severity === 'critical' ? 9000 : 5000);
}
