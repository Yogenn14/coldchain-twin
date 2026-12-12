/**
 * ShelfTwin – the virtual entity of ONE physical storage rack.
 *
 * Geometry follows the 3D-printed boltless rack (15 W × 30 D × 17 H cm, see settings.SHELF_*):
 *   two end frames with slotted uprights and K-pattern diagonal bracing, an open top,
 *   two slatted decks (bottom + "1st floor"), 3 DS18B20 probes and a DHT22 placed as on the
 *   prototype (settings.SENSORS x/y/z + mount: deck standoff | hanging under the deck | slanted along the
 *   end-frame diagonal brace, rack or outer side | box wall),
 *   a horizontal IDW thermal slice at the deck sensor height and floating CSS2D pins.
 *   Racks right of the centre line are mirrored (their wall sensor sits on the right wall).
 *   A planned rack (no node yet) is drawn greyed with "awaiting node" until telemetry arrives.
 * The door, Peltier units and styrofoam box belong to the shared Enclosure (enclosure.js).
 *
 * Local origin = floor centre of the rack; +x across, +y up, +z = front (towards the door).
 * The rack's long axis follows whichever of w / d is larger.
 */
import * as THREE from 'three';
import { CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
import { createHeatmapMaterial, MAX_SENSORS } from './heatmapMaterial.js';
import { SHORT_NAMES } from '../config.js';

const POST = 0.9;                  // upright profile (cm)
const BEAM = 0.7;                  // beam / deck-edge profile (cm)
const BRACE = 0.45;                // diagonal brace profile (cm)
const SLOT_PITCH = 1.6;            // spacing of the punched slots on the uprights (cm)
const DECK_LEVELS = [0.08, 0.43];  // deck heights as a fraction of H, measured from the printed rack
const SENSOR_LIFT = 2.5;           // probes & DHT22 sit this far above the upper deck (product level)
const LEVEL_COLORS = { normal: 0x22c55e, warning: 0xf5b031, critical: 0xef4444, offline: 0x7b8794, fault: 0x7b8794 };

function el(tag, cls, html) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html != null) e.innerHTML = html;
  return e;
}

export class ShelfTwin {
  constructor({ id, config, position = { x: 0, z: 0 }, rotationY = 0, onSelect }) {
    this.id = id;
    this.config = config;
    this.onSelect = onSelect;
    this.group = new THREE.Group();
    this.group.name = `shelf-${id}`;
    this.group.position.set(position.x, 0, position.z);
    this.group.rotation.y = rotationY;

    const { w, d, h } = config.shelf;
    this.W = w; this.D = d; this.H = h;
    this.deckTops = DECK_LEVELS.map((f) => f * h + BEAM / 2);
    this.heatY = this.deckTops[1] + SENSOR_LIFT;
    this.mirror = position.x > 0.01 ? -1 : 1;            // right-hand rack: wall sensor on the right wall
    this.sensors = config.sensors.slice(0, MAX_SENSORS).map((s) => ({ ...s, x: s.x * this.mirror }));
    this.planned = false;
    this.targets = new Array(MAX_SENSORS).fill(config.scale.min);
    this.valid = new Array(MAX_SENSORS).fill(0);
    this.door = 0;              // last reported reed state – the Enclosure animates the shared door
    this.level = 'offline';
    this.pins = {};             // key -> { head, line, label, els }
    this.bodies = [];           // physical sensor meshes (hidden in the warehouse view)
    this.disposables = [];

    this.#buildRack();
    this.#buildHeatmap();
    this.#buildSensors();
    this.#buildShelfLabel();
  }

  // ------------------------------------------------------------- building
  #track(...objs) { this.disposables.push(...objs); return objs[0]; }

  #buildRack() {
    // Built with the long axis on x; turned 90° when the rack's long side runs towards the door.
    const { H } = this;
    const W = Math.max(this.W, this.D), D = Math.min(this.W, this.D);
    this.frameMat = this.#track(new THREE.MeshStandardMaterial({
      color: 0xc9d2dc, metalness: 0.75, roughness: 0.32, emissive: 0x000000,
    }));
    this.slatMat = this.#track(new THREE.MeshStandardMaterial({ color: 0x9aa6b4, metalness: 0.6, roughness: 0.45 }));
    const rack = new THREE.Group();
    const box = (sx, sy, sz, x, y, z, mat = this.frameMat) => {
      const m = new THREE.Mesh(this.#track(new THREE.BoxGeometry(sx, sy, sz)), mat);
      m.position.set(x, y, z);
      rack.add(m);
      return m;
    };
    const ex = W / 2 - POST / 2, ez = D / 2 - POST / 2;
    const deckYs = DECK_LEVELS.map((f) => f * H);

    // 4 uprights + foot plates
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
      box(POST, H, POST, sx * ex, H / 2, sz * ez);
      box(POST + 0.5, 0.2, POST + 0.5, sx * ex, 0.1, sz * ez);
    }
    // punched slots on the outer face of every upright (one instanced draw call)
    const nSlots = Math.floor((H - SLOT_PITCH) / SLOT_PITCH);
    const slotMat = this.#track(new THREE.MeshBasicMaterial({ color: 0x06080b }));
    const slots = new THREE.InstancedMesh(this.#track(new THREE.BoxGeometry(0.06, 0.55, 0.34)), slotMat, 4 * nSlots);
    const mtx = new THREE.Matrix4();
    let k = 0;
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) for (let j = 0; j < nSlots; j++) {
      slots.setMatrixAt(k++, mtx.makeTranslation(sx * W / 2, SLOT_PITCH * (j + 1), sz * ez));
    }
    rack.add(slots);

    // end frames: top + deck beams across the depth, K-pattern diagonal bracing
    const brace = (x, y0, z0, y1, z1) => {
      const dy = y1 - y0, dz = z1 - z0;
      const m = box(BRACE, Math.hypot(dy, dz), BRACE, x, (y0 + y1) / 2, (z0 + z1) / 2);
      m.rotation.x = Math.atan2(dz, dy);         // turns the box's +y axis onto (dy, dz)
    };
    const iz = ez - POST / 2;
    for (const sx of [-1, 1]) {
      const x = sx * ex;
      for (const y of [H - BEAM / 2, ...deckYs]) box(BEAM, BEAM, D - 2 * POST, x, y, 0);
      brace(x, H - BEAM, -iz, deckYs[1] + BEAM / 2, iz);              // upper panel
      brace(x, deckYs[1] - BEAM / 2, iz, deckYs[0] + BEAM / 2, -iz);  // lower panel
    }

    // decks: front & rear edge beams, panel, raised ribs across the depth
    const nRibs = 7, inner = W - 2 * POST;
    for (const y of deckYs) {
      for (const sz of [-1, 1]) box(inner, BEAM, BEAM, 0, y, sz * ez);
      box(inner, 0.25, D - 2 * POST, 0, y + BEAM / 2 - 0.125, 0, this.slatMat);
      for (let i = 0; i < nRibs; i++) {
        box(0.45, 0.22, D - 2 * POST, -inner / 2 + (i + 0.5) * (inner / nRibs), y + BEAM / 2 + 0.11, 0);
      }
    }

    // footprint shadow
    const plinthG = this.#track(new THREE.PlaneGeometry(W + 3, D + 3));
    this.plinthMat = this.#track(new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.18, depthWrite: false }));
    const plinth = new THREE.Mesh(plinthG, this.plinthMat);
    plinth.rotation.x = -Math.PI / 2;
    plinth.position.y = 0.02;
    rack.add(plinth);
    if (this.D > this.W) rack.rotation.y = Math.PI / 2;
    this.group.add(rack);
    this.rack = rack;
  }

  #buildHeatmap() {
    const { W, D } = this;
    const pw = W - POST * 2, pd = D - POST * 2;
    this.heatMat = this.#track(createHeatmapMaterial({ width: pw, depth: pd, min: this.config.scale.min, max: this.config.scale.max }));
    const plane = new THREE.Mesh(this.#track(new THREE.PlaneGeometry(pw, pd, 1, 1)), this.heatMat);
    plane.rotation.x = -Math.PI / 2;           // local +y of the plane maps to world -z
    plane.position.y = this.heatY;
    plane.renderOrder = 3;
    this.heatPlane = plane;
    this.group.add(plane);
    this.sensors.forEach((s, i) => this.heatMat.uniforms.uPos.value[i].set(s.x, -s.z));

    // faint projection of the same field onto the bottom deck (reads as a volume). Uniform
    // objects are shared by reference with the main slice, except opacity and contour toggle.
    const floor = new THREE.Mesh(plane.geometry, new THREE.ShaderMaterial({
      vertexShader: this.heatMat.vertexShader, fragmentShader: this.heatMat.fragmentShader,
      uniforms: { ...this.heatMat.uniforms, uOpacity: { value: 0.22 }, uContours: { value: 0 } },
      transparent: true, depthWrite: false, side: THREE.DoubleSide,
    }));
    this.floorHeat = floor;
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = this.deckTops[0] + 0.25;
    floor.renderOrder = 2;
    this.group.add(floor);
    this.disposables.push(floor.material);
  }

  #buildSensors() {
    const { H } = this;
    const steel = this.#track(new THREE.MeshStandardMaterial({ color: 0xd8dde3, metalness: 0.9, roughness: 0.25 }));
    const cable = this.#track(new THREE.MeshStandardMaterial({ color: 0x1b1f24, roughness: 0.8 }));
    const dhtMat = this.#track(new THREE.MeshStandardMaterial({ color: 0xf2f4f6, roughness: 0.7 }));
    const ventMat = this.#track(new THREE.MeshStandardMaterial({ color: 0xc4cad1, roughness: 0.8 }));
    const standoffMat = this.#track(new THREE.MeshStandardMaterial({ color: 0x3a414b, roughness: 0.9 }));

    const deckY = this.deckTops[1];
    // Upper diagonal brace of the two end frames (front +z / back -z), same geometry as #buildRack():
    // runs from the top beam at x = -iz down to the 1st-floor deck beam at x = +iz.
    const Wl = Math.max(this.W, this.D), Ds = Math.min(this.W, this.D);
    const iz = Ds / 2 - POST, frameZ = Wl / 2 - POST / 2;
    const braceY0 = H - BEAM, braceY1 = DECK_LEVELS[1] * H + BEAM / 2;
    const braceA = Math.atan2(braceY0 - braceY1, 2 * iz);              // slope of the brace
    this.sensors.forEach((s, i) => {
      const mount = s.mount || 'deck';
      let y = s.y ?? this.heatY, px = s.x, pz = s.z;
      if (mount === 'brace') {                    // snap onto the brace, inner face of the end frame
        px = Math.max(-iz * 0.8, Math.min(iz * 0.8, s.x));
        y = braceY0 + (braceY1 - braceY0) * (px + iz) / (2 * iz);
        const out = s.face === 'out' ? 1 : -1;  // outer side of the frame (door / Peltier) or rack side
        pz = Math.sign(s.z || 1) * (frameZ + out * (BRACE / 2 + 0.35));
      }
      const anchor = new THREE.Group();
      anchor.position.set(px, y, pz);
      const body = new THREE.Group();             // physical parts (hidden in the warehouse view)
      anchor.add(body);
      const add = (geo, mat, x, yy, z) => { const m = new THREE.Mesh(this.#track(geo), mat); m.position.set(x, yy, z); body.add(m); return m; };
      if (s.kind === 'dht22') {
        add(new THREE.BoxGeometry(1.5, 2.5, 0.8), dhtMat, 0, 0, 0.3);
        for (let r = 0; r < 4; r++) add(new THREE.BoxGeometry(1.1, 0.18, 0.05), ventMat, 0, 0.6 - r * 0.42, 0.72);
        if (mount === 'wall') {
          body.rotation.y = this.mirror * Math.PI / 2;                           // vents face into the box
        } else {
          add(new THREE.BoxGeometry(0.35, Math.max(0.2, y - deckY - 1.25), 0.35), standoffMat, 0, -(y - deckY + 1.25) / 2, 0.3);
        }
      } else {
        const probe = add(new THREE.CylinderGeometry(0.3, 0.3, 2.6, 16), steel, 0, 0, 0.6);
        probe.rotation.x = Math.PI / 2;
        add(new THREE.SphereGeometry(0.3, 16, 8), steel, 0, 0, 1.9);
        const lead = add(new THREE.CylinderGeometry(0.14, 0.14, 2.2, 8), cable, 0, 0, -1.6);
        lead.rotation.x = Math.PI / 2;
        if (mount === 'brace') {                  // along the slanted brace, tip down towards the deck
          add(new THREE.CylinderGeometry(0.14, 0.14, 5.5, 8), cable, 0, 0, -5.4).rotation.x = Math.PI / 2;  // lead up to the corner
          body.rotation.order = 'ZYX';
          body.rotation.set(0, Math.PI / 2, -braceA);                            // probe axis (+z) -> along the brace
        } else if (mount === 'hang') {            // cable-tied under the deck: lead runs up to the deck
          const drop = Math.max(0.3, deckY - BEAM - y);
          add(new THREE.CylinderGeometry(0.14, 0.14, drop, 8), cable, 0, drop / 2, -0.6);
          add(new THREE.BoxGeometry(0.9, 0.25, 0.5), standoffMat, 0, drop, -0.6);   // cable tie
        } else {
          add(new THREE.BoxGeometry(0.35, Math.max(0.2, y - deckY - 0.3), 0.35), standoffMat, 0, -(y - deckY + 0.3) / 2, -0.2);
        }
      }
      this.bodies.push(body);

      // vertical pin + glowing head
      // staggered pin heights keep neighbouring badges apart
      const pinTop = (s.kind === 'dht22' ? H + 1.5 : H + 4 + 3.5 * i) - y;
      const lineGeo = this.#track(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, pinTop, 0)]));
      const lineMat = this.#track(new THREE.LineDashedMaterial({ color: 0x8fa3b8, dashSize: 0.5, gapSize: 0.35, transparent: true, opacity: 0.8 }));
      const line = new THREE.Line(lineGeo, lineMat);
      line.computeLineDistances();
      anchor.add(line);
      const headMat = this.#track(new THREE.MeshBasicMaterial({ color: LEVEL_COLORS.offline }));
      const head = new THREE.Mesh(this.#track(new THREE.SphereGeometry(0.45, 16, 12)), headMat);
      head.position.y = pinTop;
      anchor.add(head);
      if (mount === 'deck' || mount === 'hang') { // ring on the deck under (deck) / above (hang) the sensor
        const base = new THREE.Mesh(this.#track(new THREE.RingGeometry(0.5, 0.75, 24)), headMat);
        base.rotation.x = -Math.PI / 2;
        base.position.y = deckY + 0.02 - y + (mount === 'hang' ? 0.25 : 0);
        anchor.add(base);
      }

      // CSS2D badge
      const short = SHORT_NAMES[s.key] || s.key;
      const label = el('div', `pin-label ${s.kind === 'dht22' ? 'dht' : ''} fault`);
      label.innerHTML = `<div class="pin-head"><span>${short}</span><i class="pin-dot"></i></div>
        <div class="pin-val">--.- °C</div>${s.kind === 'dht22' ? '<div class="pin-sub">RH --.- %</div>' : ''}`;
      label.title = `Shelf ${this.id} · ${s.label}`;
      label.addEventListener('click', (e) => { e.stopPropagation(); this.onSelect?.(this.id, s.key); });
      const obj = new CSS2DObject(label);
      obj.position.set(0, pinTop + 0.6, 0);
      obj.center.set(0.5, 1);
      anchor.add(obj);

      this.group.add(anchor);
      this.pins[s.key] = {
        index: i, anchor, head, headMat, label, obj, sensor: s,
        val: label.querySelector('.pin-val'), sub: label.querySelector('.pin-sub'),
      };
    });
  }

  #buildShelfLabel() {
    const label = el('div', 'shelf-label offline', `SHELF ${this.id}<b>--%</b>`);
    label.addEventListener('click', (e) => { e.stopPropagation(); this.onSelect?.(this.id, null); });
    this.shelfLabelEl = label;
    this.shelfLabelVal = label.querySelector('b');
    const obj = new CSS2DObject(label);
    obj.position.set(0, -0.2, this.D / 2 + 3.2);
    obj.center.set(0.5, 0);
    this.group.add(obj);
    this.shelfLabelObj = obj;
  }

  // -------------------------------------------------------------- updates
  setScale(min, max) {
    this.heatMat.uniforms.uMin.value = min;
    this.heatMat.uniforms.uMax.value = max;
    this.floorHeat.material.uniforms.uMin.value = min;
    this.floorHeat.material.uniforms.uMax.value = max;
  }

  setHeatOptions({ power, opacity, contours }) {
    if (power != null) { this.heatMat.uniforms.uPower.value = power; this.floorHeat.material.uniforms.uPower.value = power; }
    if (opacity != null) this.heatMat.uniforms.uOpacity.value = opacity;
    if (contours != null) this.heatMat.uniforms.uContours.value = contours ? 1 : 0;
  }

  /**
   * Apply one telemetry frame from the edge. `predicted` (optional) maps sensor key -> forecast
   * temperature; when given, the heatmap and pins show the twin's prediction instead of the reading.
   */
  update(frame, thresholds, predicted = null, horizon = 0) {
    if (this.planned) this.setPlanned(false);    // its node came online
    const probes = frame.probes || {};
    const invalid = new Set(frame.ai?.invalid_probes || []);
    const level = frame.alarm?.level || 'normal';
    this.level = level;

    for (const s of this.sensors) {
      const pin = this.pins[s.key];
      let t; let ok;
      if (s.kind === 'dht22') { t = frame.dht?.t; ok = t != null; }
      else { t = probes[s.key]; ok = t != null && !invalid.has(s.key); }
      if (ok && predicted?.[s.key] != null) t = predicted[s.key];
      this.valid[pin.index] = ok ? 1 : 0;
      if (ok) this.targets[pin.index] = t;

      let cls = 'normal';
      if (!ok) cls = 'fault';
      else if (t >= thresholds.crit) cls = 'crit';
      else if (t >= thresholds.warn) cls = 'warn';
      pin.label.classList.remove('normal', 'warn', 'crit', 'fault');
      pin.label.classList.add(cls);
      pin.label.classList.toggle('forecast', !!predicted);
      if (predicted) pin.val.dataset.h = `+${horizon}m`;
      pin.val.textContent = ok ? `${t.toFixed(1)} °C` : 'FAULT';
      if (pin.sub) pin.sub.textContent = frame.dht?.rh != null ? `RH ${frame.dht.rh.toFixed(1)} %` : 'RH --';
      pin.headMat.color.setHex(LEVEL_COLORS[{ normal: 'normal', warn: 'warning', crit: 'critical', fault: 'fault' }[cls]]);
    }
    this.heatMat.uniforms.uValid.value = this.valid.slice();
    this.floorHeat.material.uniforms.uValid.value = this.heatMat.uniforms.uValid.value;
    this.heatMat.uniforms.uAlarm.value = level === 'critical' ? 2 : level === 'warning' ? 1 : 0;
    this.door = frame.door ? 1 : 0;

    const health = frame.ai?.health;
    this.shelfLabelEl.className = `shelf-label ${level === 'critical' ? 'crit' : level === 'warning' ? 'warn' : ''}`;
    this.shelfLabelVal.textContent = health != null ? `${Math.round(health)}%` : '--%';
  }

  /** Rack physically present but its node is not built yet: greyed, no heatmap, "awaiting node". */
  setPlanned(on) {
    this.planned = on;
    this.heatPlane.visible = !on;
    this.floorHeat.visible = !on;
    this.shelfLabelEl.className = `shelf-label ${on ? 'planned' : 'offline'}`;
    this.shelfLabelVal.textContent = on ? 'AWAITING NODE' : '--%';
    for (const pin of Object.values(this.pins)) {
      pin.headMat.color.setHex(LEVEL_COLORS.offline);
      pin.label.classList.toggle('planned', on);
      if (on) { pin.val.textContent = 'no node'; if (pin.sub) pin.sub.textContent = 'RH --'; }
    }
  }

  setStale(stale) {
    this.stale = stale;
    if (this.planned) return;
    if (stale) {
      this.shelfLabelEl.className = 'shelf-label offline';
      this.shelfLabelVal.textContent = 'OFFLINE';
      for (const pin of Object.values(this.pins)) pin.headMat.color.setHex(LEVEL_COLORS.offline);
    }
  }

  setSelected(key) {
    this.selectedKey = key;
    for (const [k, pin] of Object.entries(this.pins)) {
      const on = k === key;
      pin.label.classList.toggle('selected', on);
      pin.head.scale.setScalar(on ? 1.6 : 1);
    }
  }

  /** Explainable-AI highlight: sensor key -> 0..1 share of the current anomaly explanation. */
  setAttention(weights) {
    this.attention = weights || {};
    for (const [k, pin] of Object.entries(this.pins)) pin.label.classList.toggle('cause', (this.attention[k] || 0) >= 0.3);
  }

  /** Per-frame animation: smooth temperatures, alarm glow. */
  tick(dt, time) {
    const u = this.heatMat.uniforms;
    const k = 1 - Math.exp(-dt * 3);           // ~0.3 s smoothing
    for (let i = 0; i < MAX_SENSORS; i++) u.uTemp.value[i] += (this.targets[i] - u.uTemp.value[i]) * k;
    this.floorHeat.material.uniforms.uTemp.value = u.uTemp.value;
    u.uTime.value = time;
    this.floorHeat.material.uniforms.uTime.value = time;
    const staleT = this.stale ? 1 : 0;
    u.uStale.value += (staleT - u.uStale.value) * k;
    this.floorHeat.material.uniforms.uStale.value = u.uStale.value;


    const pulse = 0.5 + 0.5 * Math.sin(time * 5);
    for (const [k, pin] of Object.entries(this.pins)) {          // pulse the sensors that explain the alarm
      const w = this.attention?.[k] || 0;
      const base = k === this.selectedKey ? 1.6 : 1;
      pin.head.scale.setScalar(w >= 0.3 ? base * (1 + 0.7 * w * pulse) : base);
    }
    if (this.level === 'critical' && !this.stale) this.frameMat.emissive.setRGB(0.45 * pulse, 0.03, 0.03);
    else if (this.level === 'warning' && !this.stale) this.frameMat.emissive.setRGB(0.22 * pulse, 0.14 * pulse, 0);
    else this.frameMat.emissive.setRGB(0, 0, 0);
  }

  applyTheme(t) {
    this.frameMat.color.set(t.frame);
    this.slatMat.color.set(t.frame).multiplyScalar(0.82);
    this.plinthMat.opacity = t.dark ? 0.22 : 0.08;
  }

  /** 'prototype' shows the printed rack and sensor bodies; 'warehouse' keeps only the live field and pins. */
  setMode(mode) {
    const proto = mode !== 'warehouse';
    this.rack.visible = proto;
    for (const b of this.bodies) b.visible = proto;
  }

  /** World-space unit vector pointing out of the rack's front (door side). */
  frontDir(target = new THREE.Vector3()) {
    return target.set(0, 0, 1).applyQuaternion(this.group.quaternion);
  }

  sensorWorldPosition(key, target = new THREE.Vector3()) {
    const pin = this.pins[key];
    return pin ? pin.anchor.getWorldPosition(target) : this.group.getWorldPosition(target);
  }

  dispose() {
    this.group.traverse((o) => { if (o.isCSS2DObject) o.element.remove(); });
    for (const d of this.disposables) d.dispose?.();
    this.group.removeFromParent();
  }
}
