/**
 * Enclosure – the shared EPS (styrofoam) box that holds every rack.
 *
 *   translucent foam walls (lid hidden so the racks stay visible), a motorised sliding
 *   acrylic door in the front (+z) wall with the MC-38 reed switch, and Peltier coolers
 *   mounted high on the rear (-z) wall: hot-side heatsink + fan outside, cold-side
 *   heatsink + fan inside. A cooler whose status is not "installed" is drawn as a dashed
 *   ghost labelled "upcoming" so the planned prototype stage is visible in the twin.
 *   The cold-side fan and air throw follow the reported cooler state (telemetry "cooler"); the
 *   hot-side fan is wired to 12 V and always spins. Cooler and door labels open the asset panel.
 *
 * Local origin = inner floor centre; dimensions come from config.enclosure (settings.ENCLOSURE).
 */
import * as THREE from 'three';
import { CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';

const DOOR_W_FRAC = 0.62;     // door opening as a fraction of the front wall width
const DOOR_H_FRAC = 0.82;     // ... and of the inner height
const COOLER_DROP = 6.5;      // cooler centre this far below the rim (cm)

export class Enclosure {
  /** @param coolerX map shelf id -> x position of that rack (coolers line up with their rack) */
  constructor(cfg, coolerX = {}, onAsset = null) {
    this.cfg = cfg;
    this.onAsset = onAsset;
    this.coolers = {};          // shelf id -> { id, label, installed, state, airMat, el }
    this.assetObjs = {};        // asset id -> Object3D (camera focus target)
    this.group = new THREE.Group();
    this.group.name = 'enclosure';
    this.disposables = [];
    this.doorTarget = 0;
    this.doorOpen = 0;
    this.fans = [];

    this.foamMat = this.#track(new THREE.MeshStandardMaterial({
      color: 0xe8edf2, transparent: true, opacity: 0.1, roughness: 0.95, side: THREE.DoubleSide, depthWrite: false,
    }));
    this.foamEdgeMat = this.#track(new THREE.LineBasicMaterial({ color: 0xdce6f0, transparent: true, opacity: 0.35 }));
    this.metalMat = this.#track(new THREE.MeshStandardMaterial({ color: 0xc4ccd5, metalness: 0.8, roughness: 0.35 }));
    this.darkMat = this.#track(new THREE.MeshStandardMaterial({ color: 0x1b1f24, roughness: 0.7 }));

    this.#buildShell();
    this.#buildDoor();
    for (const c of cfg.coolers || []) this.#buildCooler(c, coolerX[c.shelf] ?? 0);
  }

  #track(...objs) { this.disposables.push(...objs); return objs[0]; }

  #slab(sx, sy, sz, x, y, z, mat = this.foamMat) {
    const g = this.#track(new THREE.BoxGeometry(sx, sy, sz));
    const m = new THREE.Mesh(g, mat);
    m.position.set(x, y, z);
    m.renderOrder = 1;
    this.group.add(m);
    if (mat === this.foamMat) {
      const e = new THREE.LineSegments(this.#track(new THREE.EdgesGeometry(g)), this.foamEdgeMat);
      e.position.copy(m.position);
      this.group.add(e);
    }
    return m;
  }

  #buildShell() {
    const { w, d, h, wall: t } = this.cfg;
    const ow = w + 2 * t;
    this.#slab(ow, t, d + 2 * t, 0, -t / 2, 0);                         // floor
    this.#slab(ow, h, t, 0, h / 2, -d / 2 - t / 2);                     // rear wall (coolers)
    for (const sx of [-1, 1]) this.#slab(t, h, d, sx * (w / 2 + t / 2), h / 2, 0);   // side walls
    // front wall with the door opening
    const dw = w * DOOR_W_FRAC, dh = h * DOOR_H_FRAC, side = (ow - dw) / 2, zf = d / 2 + t / 2;
    for (const sx of [-1, 1]) this.#slab(side, h, t, sx * (dw / 2 + side / 2), h / 2, zf);
    this.#slab(dw, h - dh, t, 0, dh + (h - dh) / 2, zf);
    this.doorW = dw; this.doorH = dh;
  }

  #buildDoor() {
    // Clear acrylic panel riding in a top rail outside the front wall, driven by a TT gear motor
    // through a rack strip. Opens towards +x. The MC-38 magnet is on the closing edge.
    const { d, wall: t } = this.cfg;
    const dw = this.doorW, dh = this.doorH, zf = d / 2 + t + 0.4;
    this.doorPanel = new THREE.Group();
    this.doorPanel.position.set(0, 0, zf);
    const g = this.#track(new THREE.PlaneGeometry(dw + 1, dh + 0.5));
    this.doorMat = this.#track(new THREE.MeshStandardMaterial({
      color: 0x9fb8d6, transparent: true, opacity: 0.12, side: THREE.DoubleSide, depthWrite: false,
    }));
    const pane = new THREE.Mesh(g, this.doorMat);
    pane.position.y = (dh + 0.5) / 2;
    pane.renderOrder = 2;
    this.doorPanel.add(pane);
    this.doorEdgeMat = this.#track(new THREE.LineBasicMaterial({ color: 0x3b82f6, transparent: true, opacity: 0.7 }));
    const outline = new THREE.LineSegments(this.#track(new THREE.EdgesGeometry(g)), this.doorEdgeMat);
    outline.position.copy(pane.position);
    this.doorPanel.add(outline);
    const strip = new THREE.Mesh(this.#track(new THREE.BoxGeometry(dw + 1, 0.5, 0.4)), this.darkMat);  // gear rack
    strip.position.set(0, dh + 0.6, 0);
    this.doorPanel.add(strip);
    const magnetMat = this.#track(new THREE.MeshStandardMaterial({ color: 0xeeeeee, roughness: 0.6 }));
    const magnet = new THREE.Mesh(this.#track(new THREE.BoxGeometry(0.6, 2.2, 0.6)), magnetMat);
    magnet.position.set(-dw / 2 - 0.2, dh * 0.5, 0.4);
    this.doorPanel.add(magnet);
    this.group.add(this.doorPanel);

    // fixed parts: top rail, reed switch body, motor + pinion
    const rail = new THREE.Mesh(this.#track(new THREE.BoxGeometry(dw * 2 + 1, 0.35, 0.7)), this.metalMat);
    rail.position.set(dw / 2, dh + 1.2, zf);
    this.group.add(rail);
    const reed = new THREE.Mesh(this.#track(new THREE.BoxGeometry(0.6, 2.2, 0.6)), magnetMat);
    reed.position.set(-dw / 2 - 0.9, dh * 0.5, zf + 0.4);
    this.group.add(reed);
    const motorMat = this.#track(new THREE.MeshStandardMaterial({ color: 0xf2c230, roughness: 0.6 }));
    const motor = new THREE.Mesh(this.#track(new THREE.BoxGeometry(6.5, 2.2, 1.9)), motorMat);
    motor.position.set(dw / 2 + 4, dh + 2.6, zf + 0.2);
    this.group.add(motor);
    this.pinion = new THREE.Mesh(this.#track(new THREE.CylinderGeometry(0.9, 0.9, 0.6, 12)), this.darkMat);
    this.pinion.rotation.x = Math.PI / 2;
    this.pinion.position.set(dw / 2 + 1.5, dh + 1.1, zf + 0.6);
    this.group.add(this.pinion);

    this.doorLabel = this.#label('cooler-label door-label', 'Door<b>CLOSED</b>', 'door', 'Sliding door + MC-38 reed switch');
    this.doorLabel.obj.position.set(dw / 2 + 4, dh + 4.6, zf);
    this.doorLabel.obj.center.set(0.5, 1);
    this.group.add(this.doorLabel.obj);
    this.assetObjs.door = rail;
  }

  #label(cls, html, assetId, title) {
    const el = document.createElement('div');
    el.className = cls;
    el.innerHTML = html;
    el.title = title;
    el.addEventListener('click', (e) => { e.stopPropagation(); this.onAsset?.(assetId); });
    return { el, obj: new CSS2DObject(el) };
  }

  #buildCooler(c, x) {
    const { d, h, wall: t } = this.cfg;
    const y = h - COOLER_DROP, zIn = -d / 2, zOut = -d / 2 - t;
    const installed = c.status === 'installed';
    const unit = new THREE.Group();
    unit.position.set(x, y, 0);
    const rec = { id: c.id, label: c.label, installed, state: null, airMat: null, el: null };
    this.coolers[c.shelf] = rec;
    this.assetObjs[c.id] = unit;

    if (installed) {
      // hot side (outside): base plate, fins, 90 mm fan
      const base = new THREE.Mesh(this.#track(new THREE.BoxGeometry(10, 10, 0.8)), this.metalMat);
      base.position.z = zOut - 0.4;
      unit.add(base);
      for (let i = 0; i < 9; i++) {
        const fin = new THREE.Mesh(this.#track(new THREE.BoxGeometry(0.3, 9.5, 3.5)), this.metalMat);
        fin.position.set(-4.4 + i * 1.1, 0, zOut - 2.55);
        unit.add(fin);
      }
      this.#fan(unit, 4.5, zOut - 5.6, -1, rec, 'hot');
      // cold side (inside): small heatsink + fan blowing along the racks towards the door
      const cold = new THREE.Mesh(this.#track(new THREE.BoxGeometry(5, 5, 2)), this.darkMat);
      cold.position.z = zIn + 1;
      unit.add(cold);
      this.#fan(unit, 2.3, zIn + 2.6, 1, rec, 'cold');
      // cold-air throw: faint cone, shimmer animated in tick()
      const airMat = this.#track(new THREE.MeshBasicMaterial({ color: 0x59c3ff, transparent: true, opacity: 0.08, depthWrite: false, side: THREE.DoubleSide }));
      const air = new THREE.Mesh(this.#track(new THREE.ConeGeometry(5, 16, 24, 1, true)), airMat);
      air.rotation.x = -Math.PI / 2 + 0.25;        // apex at the fan, opening towards the door and slightly down
      air.position.set(0, -2, zIn + 10.8);
      unit.add(air);
      rec.airMat = airMat;
    } else {
      // planned unit: dashed outline of where it will be mounted
      const ghostMat = this.#track(new THREE.LineDashedMaterial({ color: 0x8fa3b8, dashSize: 0.6, gapSize: 0.4, transparent: true, opacity: 0.85 }));
      for (const [sx, sy, sz, z] of [[10, 10, 6.5, zOut - 3.25], [5, 5, 3.6, zIn + 1.8]]) {
        const e = new THREE.LineSegments(this.#track(new THREE.EdgesGeometry(this.#track(new THREE.BoxGeometry(sx, sy, sz)))), ghostMat);
        e.position.z = z;
        e.computeLineDistances();
        unit.add(e);
      }
    }

    const { el: label, obj } = this.#label(`cooler-label ${installed ? '' : 'planned'}`,
      installed ? `${c.label}<b>TEC1-12706</b>` : `${c.label}<b>upcoming</b>`, c.id,
      installed ? `${c.label} – installed, rack ${c.shelf}` : `${c.label} – planned for rack ${c.shelf} (next prototype stage)`);
    rec.el = label;
    obj.position.set(0, -6.5, zOut - 3);         // below the unit – the probe pins own the space above
    obj.center.set(0.5, 0);
    unit.add(obj);
    this.group.add(unit);
  }

  #fan(parent, r, z, dir, rec = null, side = 'hot') {
    const ring = new THREE.Mesh(this.#track(new THREE.TorusGeometry(r, 0.35, 8, 28)), this.darkMat);
    ring.position.z = z;
    parent.add(ring);
    const rotor = new THREE.Group();
    rotor.position.z = z;
    for (let i = 0; i < 5; i++) {
      const blade = new THREE.Mesh(this.#track(new THREE.BoxGeometry(r * 0.85, r * 0.3, 0.15)), this.darkMat);
      blade.position.x = r * 0.45;
      const arm = new THREE.Group();
      arm.rotation.z = (i / 5) * Math.PI * 2;
      blade.rotation.x = 0.4;
      arm.add(blade);
      rotor.add(arm);
    }
    parent.add(rotor);
    this.fans.push({ rotor, dir, rec, side });
  }

  /** Cooling-unit state for the unit serving a shelf: 1 running, 0 idle, null = not reported. */
  setCooler(shelfId, state) {
    const rec = this.coolers[shelfId];
    if (!rec || !rec.installed || rec.state === state) return;
    rec.state = state;
    rec.el.innerHTML = `${rec.label}<b>${state === 1 ? 'RUNNING' : state === 0 ? 'IDLE' : 'TEC1-12706'}</b>`;
    rec.el.classList.toggle('running', state === 1);
    rec.el.classList.toggle('idle', state === 0);
  }

  /** Shared door: open if ANY rack's reed reports open (one MC-38 on the enclosure door). */
  setDoor(open) {
    this.doorTarget = open ? 1 : 0;
    this.doorLabel.el.innerHTML = `Door<b>${open ? 'OPEN' : 'CLOSED'}</b>`;
    this.doorLabel.el.classList.toggle('alert', !!open);
  }

  tick(dt, time) {
    const prev = this.doorOpen;
    this.doorOpen += (this.doorTarget - this.doorOpen) * (1 - Math.exp(-dt * 3));
    this.doorPanel.position.x = this.doorOpen * this.doorW * 1.02;
    this.pinion.rotation.y += (this.doorOpen - prev) * 25;          // motor turns only while the door moves
    this.doorEdgeMat.color.setHex(this.doorTarget ? 0xef4444 : this.edgeAccent ?? 0x3b82f6);
    // hot-side fan always runs; the cold-side fan and air throw stop when the cooler reports idle
    for (const f of this.fans) if (f.side === 'hot' || f.rec?.state !== 0) f.rotor.rotation.z += dt * 14 * f.dir;
    for (const rec of Object.values(this.coolers)) {
      if (rec.airMat) rec.airMat.opacity = rec.state === 0 ? 0 : 0.06 + 0.03 * Math.sin(time * 2.2);
    }
  }

  applyTheme(t) {
    this.foamMat.color.set(t.foam);
    this.foamMat.opacity = t.dark ? 0.08 : 0.22;
    this.foamEdgeMat.color.set(t.dark ? 0xdce6f0 : 0x7d8b9b);
    this.foamEdgeMat.opacity = t.dark ? 0.3 : 0.55;
    this.doorMat.color.set(t.glass);
    this.edgeAccent = t.dark ? 0x3b82f6 : 0x2563eb;
  }

  dispose() {
    this.group.traverse((o) => { if (o.isCSS2DObject) o.element.remove(); });
    for (const d of this.disposables) d.dispose?.();
    this.group.removeFromParent();
  }
}
