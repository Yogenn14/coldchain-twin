/**
 * WarehouseView – the full-scale cold room that the physical prototype represents.
 *
 * Built on the SAME footprint and coordinates as the prototype (1 twin cm = 20 cm real), so the live
 * IDW heatmap, sensor pins and camera presets of each ShelfTwin line up without any re-mapping.
 * Each prototype part is replaced by its industrial equivalent:
 *
 *   EPS box            -> insulated sandwich-panel cold room
 *   3D-printed rack    -> selective pallet racking (blue uprights, orange beams, palletised goods)
 *   Peltier cold side  -> unit cooler / evaporator with fans on the rear wall
 *   Peltier hot side   -> condensing unit + compressor outside, joined by refrigerant lines
 *   sliding door + MC-38 -> high-speed roll-up dock door with door contact
 *   DS18B20 / DHT22    -> wall-bracket temperature loggers / humidity transmitter
 *
 * Driven by the same telemetry as the prototype view: door state, cooler state, heatmap, alarms.
 * This is a scaled representation, not a twin of a specific warehouse.
 */
import * as THREE from 'three';
import { CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';

export const WAREHOUSE_SCALE = 20;
const DECK_LEVELS = [0.08, 0.43];     // same load levels as the printed rack
const COOLER_DROP = 6.5;

export class WarehouseView {
  /**
   * @param cfg       config.enclosure
   * @param shelf     config.shelf {w,d,h}
   * @param racks     [{ id, x, heatY }] one per shelf
   * @param onAsset   callback(assetId) when an equipment label is clicked
   */
  constructor(cfg, shelf, racks, sensors, onAsset = null) {
    this.cfg = cfg; this.shelf = shelf; this.racks = racks; this.sensors = sensors; this.onAsset = onAsset;
    this.group = new THREE.Group();
    this.group.name = 'warehouse';
    this.disposables = [];
    this.fans = [];
    this.coolers = {};
    this.assetObjs = {};
    this.doorTarget = 0; this.doorOpen = 0;

    const m = (color, extra = {}) => this.#track(new THREE.MeshStandardMaterial({ color, roughness: 0.7, metalness: 0.1, ...extra }));
    this.mat = {
      floor: m(0x9aa3ad, { roughness: 0.95 }), panel: m(0xeef2f6, { transparent: true, opacity: 0.12, side: THREE.DoubleSide, depthWrite: false }),
      kick: m(0x8e98a4, { metalness: 0.5 }), upright: m(0x1f5fbf, { metalness: 0.35 }), beam: m(0xf07c1a, { metalness: 0.3 }),
      pallet: m(0xb48a5a), carton: m(0xc9a46a), carton2: m(0xb99358), casing: m(0xdfe4ea, { metalness: 0.4 }),
      dark: m(0x22272e), copper: m(0xb87333, { metalness: 0.8, roughness: 0.35 }), yellow: m(0xf2c230), logger: m(0xf5f7fa),
      door: m(0x3c4654, { metalness: 0.4, transparent: true, opacity: 0.9 }),
    };
    this.seamMat = this.#track(new THREE.LineBasicMaterial({ color: 0xc6ced8, transparent: true, opacity: 0.45 }));

    this.#buildRoom();
    for (const r of racks) this.#buildRack(r);
    this.#buildDoor();
    for (const c of cfg.coolers || []) this.#buildCooler(c, racks.find((r) => r.id === c.shelf)?.x ?? 0);
    this.#buildLoggers();
  }

  #track(...objs) { this.disposables.push(...objs); return objs[0]; }

  #box(sx, sy, sz, x, y, z, mat, parent = this.group) {
    const mesh = new THREE.Mesh(this.#track(new THREE.BoxGeometry(sx, sy, sz)), mat);
    mesh.position.set(x, y, z);
    parent.add(mesh);
    return mesh;
  }

  #label(text, assetId, pos, cls = 'cooler-label wh') {
    const el = document.createElement('div');
    el.className = cls;
    el.innerHTML = text;
    if (assetId) el.addEventListener('click', (e) => { e.stopPropagation(); this.onAsset?.(assetId); });
    const obj = new CSS2DObject(el);
    obj.position.copy(pos);
    obj.center.set(0.5, cls.includes('below') ? 0 : 1);   // 'below' labels hang under their anchor
    this.group.add(obj);
    return el;
  }

  // ------------------------------------------------------------------ room
  #buildRoom() {
    const { w, d, h, wall: t } = this.cfg;
    this.#box(w + 2 * t, 1.2, d + 2 * t, 0, -0.6, 0, this.mat.floor);
    // insulated sandwich panels: translucent walls with vertical seams every 1 m real (5 cm here)
    const wall = (sx, sz, x, z, alongX) => {
      this.#box(sx, h, sz, x, h / 2, z, this.mat.panel).renderOrder = 1;
      const inset = t / 2 + 0.15;                                      // steel kick plate on the inner face
      this.#box(alongX ? sx : 0.3, 1.2, alongX ? 0.3 : sz, alongX ? x : x - Math.sign(x) * inset, 0.6,
        alongX ? z - Math.sign(z) * inset : z, this.mat.kick);
      const len = alongX ? sx : sz, pts = [];
      for (let u = -len / 2 + 5; u < len / 2; u += 5) {
        const p = alongX ? [x + u, z] : [x, z + u];
        pts.push(new THREE.Vector3(p[0], 0, p[1]), new THREE.Vector3(p[0], h, p[1]));
      }
      const seams = new THREE.LineSegments(this.#track(new THREE.BufferGeometry().setFromPoints(pts)), this.seamMat);
      this.group.add(seams);
    };
    wall(w + 2 * t, t, 0, -d / 2 - t / 2, true);                       // rear
    wall(t, d, -(w / 2 + t / 2), 0, false);                              // left
    wall(t, d, w / 2 + t / 2, 0, false);                                 // right
    const dw = w * 0.62, side = (w + 2 * t - dw) / 2, dh = h * 0.82;
    for (const sx of [-1, 1]) wall(side, t, sx * (dw / 2 + side / 2), d / 2 + t / 2, true);   // front, beside the door
    this.#box(dw, h - dh, t, 0, dh + (h - dh) / 2, d / 2 + t / 2, this.mat.panel).renderOrder = 1;
    this.doorW = dw; this.doorH = dh;

    // floor safety markings: outline of each rack footprint and the staging zone inside the door
    const { w: rw, d: rd } = this.shelf;
    const line = (sx, sz, x, z) => this.#box(sx, 0.08, sz, x, 0.05, z, this.mat.yellow);
    for (const r of this.racks) {
      line(rw + 1.6, 0.35, r.x, -rd / 2 - 0.8); line(rw + 1.6, 0.35, r.x, rd / 2 + 0.8);
      line(0.35, rd + 1.6, r.x - rw / 2 - 0.8, 0); line(0.35, rd + 1.6, r.x + rw / 2 + 0.8, 0);
    }
    const zs = rd / 2 + 3, ze = d / 2 - 1;
    line(dw, 0.35, 0, zs); line(0.35, ze - zs, -dw / 2, (zs + ze) / 2); line(0.35, ze - zs, dw / 2, (zs + ze) / 2);
  }

  // ---------------------------------------------------------- pallet racking
  #buildRack(r) {
    const { w: rw, d: rd, h: rh } = this.shelf;
    const g = new THREE.Group();
    g.position.x = r.x;
    this.group.add(g);
    const P = 0.6;                                                    // upright section (12 cm real)
    const frames = [-rd / 2 + P / 2, 0, rd / 2 - P / 2];
    for (const z of frames) for (const sx of [-1, 1]) this.#box(P, rh, P, sx * (rw / 2 - P / 2), rh / 2, z, this.mat.upright, g);
    // frame bracing between the front/back upright pairs
    for (const z of frames) for (const y of [rh * 0.25, rh * 0.62]) this.#box(rw - P, 0.18, 0.18, 0, y, z, this.mat.upright, g);
    // orange beams at both load levels and the top, on both long sides
    const levels = DECK_LEVELS.map((f) => f * rh);
    for (const y of [...levels, rh * 0.92]) for (const sx of [-1, 1]) this.#box(0.35, 0.7, rd - P, sx * (rw / 2 - P / 2), y, 0, this.mat.beam, g);
    // pallets: 2 across x, 4 along z per level (1.0 x 1.2 m real). Upper loads are kept low so the
    // live thermal slice (sensor height) stays visible above them.
    const px = 5, pz = 6, gapZ = (rd - 4 * pz) / 5, gapX = (rw - 2 * px) / 3;
    levels.forEach((ly, li) => {
      const top = ly + 0.35, loadH = li === 0 ? Math.min(4.6, levels[1] - ly - 1.4) : 1.5;
      for (let i = 0; i < 2; i++) for (let j = 0; j < 4; j++) {
        const x = -rw / 2 + gapX * (i + 1) + px * (i + 0.5), z = -rd / 2 + gapZ * (j + 1) + pz * (j + 0.5);
        this.#box(px, 0.6, pz, x, top + 0.3, z, this.mat.pallet, g);
        this.#box(px - 0.4, loadH, pz - 0.5, x, top + 0.6 + loadH / 2, z, (i + j) % 2 ? this.mat.carton : this.mat.carton2, g);
      }
    });
    this.assetObjs[`rack-${r.id}`] = g;
  }

  // -------------------------------------------------------------- dock door
  #buildDoor() {
    const { d, wall: t } = this.cfg;
    const dw = this.doorW, dh = this.doorH, zf = d / 2 + t + 0.25;
    this.doorPanel = this.#box(dw, dh, 0.35, 0, dh / 2, zf, this.mat.door);
    // horizontal slat lines on the curtain
    const pts = [];
    for (let y = 1.2; y < dh; y += 1.2) pts.push(new THREE.Vector3(-dw / 2, y, 0.2), new THREE.Vector3(dw / 2, y, 0.2));
    this.doorPanel.add(new THREE.LineSegments(this.#track(new THREE.BufferGeometry().setFromPoints(pts)),
      this.#track(new THREE.LineBasicMaterial({ color: 0x9aa5b1 }))));
    this.#box(dw + 1.4, 1.6, 1.6, 0, dh + 0.8, zf, this.mat.casing);                 // roller box
    for (const sx of [-1, 1]) {                                                       // side guides + bollards
      this.#box(0.5, dh, 0.8, sx * (dw / 2 + 0.25), dh / 2, zf, this.mat.casing);
      const b = new THREE.Mesh(this.#track(new THREE.CylinderGeometry(0.5, 0.5, 3.6, 12)), this.mat.yellow);
      b.position.set(sx * (dw / 2 + 1.6), 1.8, zf + 2.2);
      this.group.add(b);
    }
    this.doorEl = this.#label('Dock door<b>CLOSED</b>', 'door', new THREE.Vector3(0, dh + 5.2, zf));
    this.assetObjs.door = this.doorPanel;
  }

  // -------------------------------------- unit cooler + condensing unit
  #buildCooler(c, x) {
    const { d, h, wall: t } = this.cfg;
    const y = h - COOLER_DROP, zIn = -d / 2;
    const installed = c.status === 'installed';
    const rec = { label: c.label.replace('Peltier', 'Unit cooler'), installed, state: null, el: null, air: null };
    this.coolers[c.shelf] = rec;
    const unit = new THREE.Group();
    unit.position.set(x, y, 0);
    this.group.add(unit);
    this.assetObjs[c.id] = unit;

    if (!installed) {
      const ghost = this.#track(new THREE.LineDashedMaterial({ color: 0x8fa3b8, dashSize: 0.6, gapSize: 0.4 }));
      const e = new THREE.LineSegments(this.#track(new THREE.EdgesGeometry(this.#track(new THREE.BoxGeometry(13, 4.5, 3.5)))), ghost);
      e.position.z = zIn + 1.9; e.computeLineDistances(); unit.add(e);
      rec.el = this.#label(`${rec.label}<b>upcoming</b>`, c.id, new THREE.Vector3(x, y - 2.8, zIn + 2), 'cooler-label wh planned below');
      return;
    }
    // evaporator casing with two fans blowing along the racks towards the door
    this.#box(13, 4.5, 3.4, 0, 0, zIn + 1.8, this.mat.casing, unit);
    for (const fx of [-3.2, 3.2]) {
      const ring = new THREE.Mesh(this.#track(new THREE.TorusGeometry(1.7, 0.22, 8, 24)), this.mat.dark);
      ring.position.set(fx, 0, zIn + 3.55);
      unit.add(ring);
      const rotor = this.#rotor(1.5);
      rotor.position.set(fx, 0, zIn + 3.6);
      unit.add(rotor);
      this.fans.push({ rotor, rec, always: false });
    }
    const airMat = this.#track(new THREE.MeshBasicMaterial({ color: 0x59c3ff, transparent: true, opacity: 0.07, depthWrite: false, side: THREE.DoubleSide }));
    const air = new THREE.Mesh(this.#track(new THREE.ConeGeometry(6, 20, 24, 1, true)), airMat);
    air.rotation.x = -Math.PI / 2 + 0.2;
    air.position.set(0, -2.2, zIn + 13.5);
    unit.add(air);
    rec.air = airMat;

    // condensing unit outside the rear wall, on the floor, with compressor and fan
    const cz = zIn - t - 5.5, cy = 4.2;
    const cond = new THREE.Group();
    cond.position.set(x, 0, 0);
    this.group.add(cond);
    this.#box(12, 8.4, 6.5, 0, cy, cz, this.mat.casing, cond);
    const ring = new THREE.Mesh(this.#track(new THREE.TorusGeometry(2.8, 0.25, 8, 28)), this.mat.dark);
    ring.position.set(2.2, cy, cz - 3.3); cond.add(ring);
    const rotor = this.#rotor(2.6);
    rotor.position.set(2.2, cy, cz - 3.35); cond.add(rotor);
    this.fans.push({ rotor, rec, always: false, dir: -1 });
    const comp = new THREE.Mesh(this.#track(new THREE.CylinderGeometry(1.4, 1.4, 4, 16)), this.mat.dark);
    comp.position.set(-3.6, 2.8, cz - 3.6); cond.add(comp);
    const dome = new THREE.Mesh(this.#track(new THREE.SphereGeometry(1.4, 16, 8, 0, Math.PI * 2, 0, Math.PI / 2)), this.mat.dark);
    dome.position.set(-3.6, 4.8, cz - 3.6); cond.add(dome);
    // refrigerant lines: evaporator -> through the rear wall -> down to the condensing unit
    for (const [dx, r0] of [[-0.7, 0.28], [0.7, 0.2]]) {
      const pts = [new THREE.Vector3(x + dx, y, zIn + 0.4), new THREE.Vector3(x + dx, y, zIn - t - 1.2),
        new THREE.Vector3(x + dx, cy + 4.6, zIn - t - 1.2), new THREE.Vector3(x + dx, cy + 4.6, cz)];
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1], len = a.distanceTo(b);
        const pipe = new THREE.Mesh(this.#track(new THREE.CylinderGeometry(r0, r0, len, 8)), this.mat.copper);
        pipe.position.copy(a).add(b).multiplyScalar(0.5);
        pipe.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), b.clone().sub(a).normalize());
        this.group.add(pipe);
      }
    }
    rec.el = this.#label(`${rec.label}<b>no data</b>`, c.id, new THREE.Vector3(x, y - 2.8, zIn + 2), 'cooler-label wh below');
    rec.condEl = this.#label('Condensing unit<b>compressor</b>', c.id, new THREE.Vector3(x, cy + 6.8, cz));
  }

  #rotor(r) {
    const rotor = new THREE.Group();
    for (let i = 0; i < 5; i++) {
      const arm = new THREE.Group();
      arm.rotation.z = (i / 5) * Math.PI * 2;
      const blade = new THREE.Mesh(this.#track(new THREE.BoxGeometry(r * 0.85, r * 0.32, 0.12)), this.mat.dark);
      blade.position.x = r * 0.45; blade.rotation.x = 0.4;
      arm.add(blade); rotor.add(arm);
    }
    return rotor;
  }

  // ------------------------------------------------ loggers at sensor points
  #buildLoggers() {
    for (const r of this.racks) {
      for (const s of this.sensors) {
        const dht = s.kind === 'dht22';
        const g = new THREE.Group();
        g.position.set(r.x + s.x, r.heatY, s.z);
        this.#box(dht ? 1.3 : 1.0, dht ? 1.6 : 1.1, 0.5, 0, 0.2, 0, this.mat.logger, g);
        this.#box(0.15, 2.4, 0.15, 0, -1.6, -0.1, this.mat.kick, g);            // bracket from the beam
        if (dht) this.#box(1.0, 0.25, 0.05, 0, 0.6, 0.28, this.mat.dark, g);   // display
        this.group.add(g);
      }
    }
  }

  /** Real-world size of the represented cold room, e.g. "7.4 × 10.8 × 5.6 m". */
  static realSize(cfg) {
    const m = (v) => ((v * WAREHOUSE_SCALE) / 100).toFixed(1);
    return `${m(cfg.w)} × ${m(cfg.d)} × ${m(cfg.h)} m`;
  }

  // ---------------------------------------------------------------- state
  setDoor(open) {
    this.doorTarget = open ? 1 : 0;
    this.doorEl.innerHTML = `Dock door<b>${open ? 'OPEN' : 'CLOSED'}</b>`;
    this.doorEl.classList.toggle('alert', !!open);
  }

  setCooler(shelfId, state) {
    const rec = this.coolers[shelfId];
    if (!rec || !rec.installed || rec.state === state) return;
    rec.state = state;
    rec.el.innerHTML = `${rec.label}<b>${state === 1 ? 'RUNNING' : state === 0 ? 'IDLE' : 'no data'}</b>`;
    rec.el.classList.toggle('running', state === 1);
    rec.el.classList.toggle('idle', state === 0);
    rec.condEl.innerHTML = `Condensing unit<b>compressor ${state === 1 ? 'ON' : state === 0 ? 'off' : '–'}</b>`;
  }

  tick(dt, time) {
    this.doorOpen += (this.doorTarget - this.doorOpen) * (1 - Math.exp(-dt * 3));
    this.doorPanel.scale.y = Math.max(0.04, 1 - this.doorOpen);                  // rolls up into the box
    this.doorPanel.position.y = this.doorH - (this.doorH * this.doorPanel.scale.y) / 2;
    for (const f of this.fans) if (f.rec.state !== 0) f.rotor.rotation.z += dt * 12 * (f.dir || 1);
    for (const rec of Object.values(this.coolers)) {
      if (rec.air) rec.air.opacity = rec.state === 0 ? 0 : 0.06 + 0.03 * Math.sin(time * 2.2);
    }
  }

  applyTheme(t) {
    this.mat.panel.color.set(t.foam);
    this.mat.panel.opacity = t.dark ? 0.1 : 0.22;
    this.seamMat.color.set(t.dark ? 0x9aa5b1 : 0x8a97a6);
  }

  dispose() {
    this.group.traverse((o) => { if (o.isCSS2DObject) o.element.remove(); });
    for (const d of this.disposables) d.dispose?.();
    this.group.removeFromParent();
  }
}
