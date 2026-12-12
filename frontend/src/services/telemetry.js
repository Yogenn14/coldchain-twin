/**
 * Telemetry store + resilient WebSocket client for edge_service.py (:8765).
 *
 * Emits:
 *   'config'    (config)                 – from snapshot
 *   'frame'     (frame)                  – every telemetry message (per shelf)
 *   'event'     (event)                  – new alarm / audit event
 *   'status'    (status)                 – liveness every 2 s
 *   'connection'(state: 'open'|'closed'|'connecting')
 */
import { DEFAULT_CONFIG, HISTORY_POINTS, WS_URL } from '../config.js';

class Emitter {
  #handlers = new Map();
  on(type, fn) { (this.#handlers.get(type) ?? this.#handlers.set(type, new Set()).get(type)).add(fn); return () => this.off(type, fn); }
  off(type, fn) { this.#handlers.get(type)?.delete(fn); }
  emit(type, ...args) { this.#handlers.get(type)?.forEach((fn) => { try { fn(...args); } catch (e) { console.error(e); } }); }
}

export class TelemetryStore extends Emitter {
  constructor(url = WS_URL) {
    super();
    this.url = url;
    this.config = structuredClone(DEFAULT_CONFIG);
    this.shelves = {};          // shelf_id -> latest frame
    this.history = {};          // shelf_id -> { ts:[], t_mean:[], rh:[], score:[], health:[] }
    this.events = [];           // newest last
    this.status = null;
    this.lastFrameAt = {};      // shelf_id -> performance.now()
    this.state = 'closed';
    this.retry = 0;
    this.ws = null;
  }

  connect() {
    this.#setState('connecting');
    let ws;
    try { ws = new WebSocket(this.url); } catch (e) { console.error(e); this.#scheduleReconnect(); return; }
    this.ws = ws;
    ws.onopen = () => { this.retry = 0; this.#setState('open'); this.#startPing(); };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      this.#handle(msg);
    };
    ws.onclose = () => { this.#stopPing(); this.#setState('closed'); this.#scheduleReconnect(); };
    ws.onerror = () => ws.close();
  }

  #setState(s) { this.state = s; this.emit('connection', s); }

  #scheduleReconnect() {
    const delay = Math.min(15000, 1000 * 2 ** this.retry++) + Math.random() * 400;
    setTimeout(() => this.connect(), delay);
  }

  #startPing() { this.ping = setInterval(() => this.ws?.readyState === 1 && this.ws.send('ping'), 15000); }
  #stopPing() { clearInterval(this.ping); }

  #ensureHistory(id) {
    return (this.history[id] ??= { ts: [], t_mean: [], rh: [], score: [], health: [], dtdt: [] });
  }

  pushHistory(id, point) {
    const h = this.#ensureHistory(id);
    for (const k of Object.keys(h)) {
      h[k].push(point[k] ?? null);
      if (h[k].length > HISTORY_POINTS) h[k].shift();
    }
  }

  /** Seed dock charts from REST history so they are not empty after a reload. */
  seedHistory(series) {
    for (const [id, rows] of Object.entries(series || {})) {
      const h = this.#ensureHistory(id);
      if (h.ts.length) continue;
      for (const r of rows.slice(-HISTORY_POINTS)) {
        this.pushHistory(id, { ts: r.ts * 1000, t_mean: r.t_mean, rh: r.rh, score: r.anomaly_score, health: r.health, dtdt: r.dtdt });
      }
    }
  }

  #handle(msg) {
    switch (msg.type) {
      case 'snapshot':
        if (msg.config) this.config = { ...this.config, ...msg.config, model: { ...this.config.model, ...msg.config.model } };
        this.emit('config', this.config);
        this.events = (msg.events || []).slice();
        for (const f of Object.values(msg.shelves || {})) this.#frame(f, false);
        if (msg.nodes) this.status = { ...(this.status || {}), nodes: msg.nodes };
        this.emit('events', this.events);
        break;
      case 'telemetry':
        this.#frame(msg, true);
        break;
      case 'event':
        this.events.push(msg.event);
        if (this.events.length > 300) this.events.shift();
        this.emit('event', msg.event);
        break;
      case 'status':
        this.status = msg;
        this.emit('status', msg);
        break;
      default:
        break;
    }
  }

  #frame(f, live) {
    if (!f?.shelf_id) return;
    this.shelves[f.shelf_id] = f;
    this.lastFrameAt[f.shelf_id] = live ? performance.now() : performance.now() - 4000;
    this.pushHistory(f.shelf_id, {
      ts: f.ts * 1000, t_mean: f.ai?.t_mean, rh: f.dht?.rh, score: f.ai?.anomaly_score,
      health: f.ai?.health, dtdt: f.ai?.dtdt,
    });
    this.emit('frame', f);
  }

  isStale(id, ms) { return !this.lastFrameAt[id] || performance.now() - this.lastFrameAt[id] > ms; }

  /** Rack without a node yet (settings PLANNED_SHELVES) that has never sent telemetry. */
  isPlanned(id) { return (this.config.planned_shelves || []).includes(id) && !this.lastFrameAt[id]; }
}
