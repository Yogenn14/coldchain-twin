/**
 * Enclosure – the shared EPS (styrofoam) box that holds every rack, as built on the prototype.
 *
 *   translucent foam walls with a dashed lid outline (lid see-through so the racks stay visible);
 *   a top-hinged "garage" door in the front (+z) wall lifted 0-90 deg by two mirrored SG90 servos,
 *   with the magnetic reed switch at its bottom edge; a traffic-light LED module on the front wall;
 *   an MQ-2 smoke/gas sensor under the lid facing down; Peltier coolers high on the rear (-z) wall
 *   (hot-side heatsink + fan outside, cold-side heatsink + fan inside); the NodeMCU outside the left wall.
 *   A cooler whose status is not "installed" is drawn as a dashed ghost labelled "upcoming".
 *   The door angle follows the node's servo command (door_ctl.angle) and the reed state; the cold-side
 *   fan follows the reported cooler state; the LEDs mirror the alarm level the edge drives them with.
 *   Labels open the asset panel. wireAnchors() feeds the optional wiring layer in scene.js.
 *
 * Local origin = inner floor centre; dimensions come from config.enclosure (settings.ENCLOSURE).
 */
import * as THREE from 'three';
import { CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';

const COOLER_DROP = 6.5;      // cooler centre this far below the rim (cm)
const LED_COLORS = { green: 0x22c55e, amber: 0xfacc15, red: 0xef4444 };
const LEVEL_LED = { normal: 'green', warning: 'amber', critical: 'red' };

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
    this.doorTarget = 0;        // 0..1 of the open angle
    this.doorOpen = 0;
    this.fans = [];
    this.smokeLevel = 0;        // 0 clean .. 1 critical, drives the haze
    this.ledLevel = null;

    this.foamMat = this.#track(new THREE.MeshStandardMaterial({
      color: 0xe8edf2, transparent: true, opacity: 0.1, roughness: 0.95, side: THREE.DoubleSide, depthWrite: false,
    }));
    this.foamEdgeMat = this.#track(new THREE.LineBasicMaterial({ color: 0xdce6f0, transparent: true, opacity: 0.35 }));
    this.metalMat = this.#track(new THREE.MeshStandardMaterial({ color: 0xc4ccd5, metalness: 0.8, roughness: 0.35 }));
    this.darkMat = this.#track(new THREE.MeshStandardMaterial({ color: 0x1b1f24, roughness: 0.7 }));
    this.pcbBlue = this.#track(new THREE.MeshStandardMaterial({ color: 0x1f4fa8, roughness: 0.6 }));
    this.servoMat = this.#track(new THREE.MeshStandardMaterial({ color: 0x2457c5, roughness: 0.5 }));
    this.whiteMat = this.#track(new THREE.MeshStandardMaterial({ color: 0xf1f3f5, roughness: 0.6 }));

    this.#buildShell();
    this.#buildDoor();
    this.#buildLeds();
    this.#buildSmoke();
    this.#buildNode();
    for (const c of cfg.coolers || []) this.#buildCooler(c, coolerX[c.shelf] ?? 0);
  }

  #track(...objs) { this.disposables.push(...objs); return objs[0]; }

  #mesh(geo, mat, x = 0, y = 0, z = 0, parent = this.group) {
    const m = new THREE.Mesh(this.#track(geo), mat);
    m.position.set(x, y, z);
    parent.add(m);
    return m;
  }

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
    const door = this.cfg.door || {};
    const ow = w + 2 * t;
    this.#slab(ow, t, d + 2 * t, 0, -t / 2, 0);                         // floor
    this.#slab(ow, h, t, 0, h / 2, -d / 2 - t / 2);                     // rear wall (coolers)
    for (const sx of [-1, 1]) this.#slab(t, h, d, sx * (w / 2 + t / 2), h / 2, 0);   // side walls
    // front wall with the door opening (from the floor up, centred)
    const dw = w * (door.w_frac ?? 0.5), dh = h * (door.h_frac ?? 0.62), side = (ow - dw) / 2, zf = d / 2 + t / 2;
    for (const sx of [-1, 1]) this.#slab(side, h, t, sx * (dw / 2 + side / 2), h / 2, zf);
    this.#slab(dw, h - dh, t, 0, dh + (h - dh) / 2, zf);
    this.doorW = dw; this.doorH = dh; this.ow = ow;
    // lid: dashed outline only – the MQ-2 hangs under it
    const lidMat = this.#track(new THREE.LineDashedMaterial({ color: 0xdce6f0, dashSize: 1.2, gapSize: 0.8, transparent: true, opacity: 0.4 }));
    const lid = new THREE.LineSegments(this.#track(new THREE.EdgesGeometry(this.#track(new THREE.BoxGeometry(ow, t, d + 2 * t)))), lidMat);
    lid.position.y = h + t / 2 + 0.05;
    lid.computeLineDistances();
    this.group.add(lid);
    this.lidMat = lidMat;
  }

  #buildDoor() {
    // Top-hinged panel outside the front wall. Two SG90 servos either side of the opening at hinge
    // height turn the panel 0 -> 90 deg (bottom edge swings out and up), the right one mirrored.
    // The reed switch sits beside the bottom-left corner, its magnet on the panel's bottom edge.
    const { d, wall: t } = this.cfg;
    const dw = this.doorW, dh = this.doorH, zf = d / 2 + t + 0.35;
    const L = dh + 0.4;                                  // panel length (hangs down from the hinge)
    this.doorPanel = new THREE.Group();
    this.doorPanel.position.set(0, dh + 0.2, zf);
    const g = this.#track(new THREE.PlaneGeometry(dw + 1.2, L));
    this.doorMat = this.#track(new THREE.MeshStandardMaterial({
      color: 0xdfe6ee, transparent: true, opacity: 0.35, side: THREE.DoubleSide, depthWrite: false, roughness: 0.8,
    }));
    const pane = new THREE.Mesh(g, this.doorMat);
    pane.position.y = -L / 2;
    pane.renderOrder = 2;
    this.doorPanel.add(pane);
    this.doorEdgeMat = this.#track(new THREE.LineBasicMaterial({ color: 0x3b82f6, transparent: true, opacity: 0.75 }));
    const outline = new THREE.LineSegments(this.#track(new THREE.EdgesGeometry(g)), this.doorEdgeMat);
    outline.position.copy(pane.position);
    this.doorPanel.add(outline);
    this.#mesh(new THREE.BoxGeometry(0.6, 0.5, 0.6), this.whiteMat, -dw / 2 + 0.8, -L + 0.4, 0.3, this.doorPanel);  // magnet
    this.group.add(this.doorPanel);

    // hinge bar + reed switch body (fixed)
    const hinge = this.#mesh(new THREE.BoxGeometry(dw + 1.6, 0.35, 0.35), this.metalMat, 0, dh + 0.2, zf);
    this.#mesh(new THREE.BoxGeometry(0.7, 0.5, 0.6), this.whiteMat, -dw / 2 + 0.8, 0.35, zf + 0.75);
    this.reedPos = new THREE.Vector3(-dw / 2 + 0.8, 0.35, zf + 0.75);

    // SG90 servos (body + mounting ears + output horn that turns with the door)
    this.horns = [];
    this.servoPos = [];
    for (const sx of [-1, 1]) {
      const x = sx * (dw / 2 + 2.0);
      const body = this.#mesh(new THREE.BoxGeometry(1.25, 2.3, 2.25), this.servoMat, x, dh + 0.2, zf + 0.4);
      this.#mesh(new THREE.BoxGeometry(1.25, 0.25, 3.2), this.servoMat, 0, 0.55, 0, body);   // ears
      const horn = new THREE.Group();
      horn.position.set(x - sx * 0.7, dh + 0.2, zf + 0.4);
      this.#mesh(new THREE.BoxGeometry(0.15, 2.2, 0.45), this.whiteMat, 0, -1.0, 0, horn);
      this.group.add(horn);
      this.horns.push(horn);
      this.servoPos.push(new THREE.Vector3(x, dh + 0.2, zf + 0.4));
    }

    this.doorLabel = this.#label('cooler-label door-label', 'Door<b>CLOSED</b>', 'door', 'Garage door: 2x SG90 servos + reed switch');
    this.doorLabel.obj.position.set(dw / 2 + 2.5, dh + 3.2, zf);
    this.doorLabel.obj.center.set(0.5, 1);
    this.group.add(this.doorLabel.obj);
    this.assetObjs.door = hinge;
  }

  #buildLeds() {
    // traffic-light module on the front wall, top-left: green, yellow, red from left to right
    const { d, h, wall: t } = this.cfg;
    const x0 = -this.ow / 2 + 4.2, y = h - 2.2, z = d / 2 + t + 0.15;
    const pcb = this.#mesh(new THREE.BoxGeometry(5.6, 1.5, 0.2), this.darkMat, x0, y, z);
    this.leds = {};
    ['green', 'amber', 'red'].forEach((c, i) => {
      const mat = this.#track(new THREE.MeshStandardMaterial({ color: LED_COLORS[c], emissive: LED_COLORS[c], emissiveIntensity: 0.05, roughness: 0.3, transparent: true, opacity: 0.9 }));
      const led = this.#mesh(new THREE.SphereGeometry(0.5, 16, 12), mat, x0 - 0.9 + i * 1.3, y, z + 0.35);
      this.leds[c] = { mat, led };
    });
    this.ledPos = new THREE.Vector3(x0, y, z);
    this.assetObjs.alarm = pcb;
    const { obj } = this.#label('cooler-label led-label', 'Status<b>LED</b>', 'alarm', 'Traffic-light LED module (D5/D6/D7)');
    obj.position.set(x0, y + 1.4, z);
    obj.center.set(0.5, 1);
    this.group.add(obj);
  }

  #buildSmoke() {
    // MQ-2 module under the lid, sensing face (steel mesh can) pointing down at the racks
    const { h } = this.cfg;
    const s = this.cfg.smoke || { x: 0, z: 0 };
    const unit = new THREE.Group();
    unit.position.set(s.x, h - 0.15, s.z);
    this.#mesh(new THREE.BoxGeometry(3.2, 0.16, 2.1), this.pcbBlue, 0, 0, 0, unit);
    this.#mesh(new THREE.CylinderGeometry(0.95, 0.95, 1.25, 20), this.metalMat, 0, -0.7, 0, unit);
    this.smokeGlowMat = this.#track(new THREE.MeshBasicMaterial({ color: 0xef4444, transparent: true, opacity: 0 }));
    this.#mesh(new THREE.SphereGeometry(0.28, 12, 8), this.smokeGlowMat, 1.2, -0.15, 0.7, unit);   // module power LED
    // haze below the sensor: opacity follows the reading above the warning level
    this.hazeMat = this.#track(new THREE.MeshBasicMaterial({ color: 0x9aa3ad, transparent: true, opacity: 0, depthWrite: false }));
    const haze = this.#mesh(new THREE.SphereGeometry(6, 24, 16), this.hazeMat, 0, -6, 0, unit);
    haze.scale.set(1.4, 0.7, 1.4);
    this.haze = haze;
    this.group.add(unit);
    this.smokePos = new THREE.Vector3(s.x, h - 0.15, s.z);
    this.assetObjs.smoke = unit;
    this.smokeLabel = this.#label('cooler-label smoke-label', 'MQ-2 smoke<b>--</b>', 'smoke', 'MQ-2 smoke / gas sensor under the lid');
    this.smokeLabel.obj.position.set(s.x, h + 2.6, s.z);
    this.smokeLabel.obj.center.set(0.5, 1);
    this.group.add(this.smokeLabel.obj);
  }

  #buildNode() {
    // NodeMCU ESP8266 on a small stand outside the left wall, near the front
    const { w, d, wall: t } = this.cfg;
    const x = -(w / 2 + t) - 4.5, z = d / 2 - 9;
    const board = new THREE.Group();
    board.position.set(x, 3.2, z);
    this.#mesh(new THREE.BoxGeometry(3.1, 0.2, 5.8), this.darkMat, 0, 0, 0, board);
    this.#mesh(new THREE.BoxGeometry(1.6, 0.35, 2.4), this.metalMat, 0, 0.25, -1.2, board);     // ESP-12E shield
    this.#mesh(new THREE.BoxGeometry(0.8, 0.35, 0.6), this.metalMat, 0, 0.25, 2.6, board);      // USB
    this.#mesh(new THREE.BoxGeometry(2.4, 3.0, 2.4), this.darkMat, 0, -1.6, 0, board);          // stand
    this.group.add(board);
    this.nodePos = new THREE.Vector3(x, 3.6, z);
    this.assetObjs.node = board;
    const { obj } = this.#label('cooler-label node-label', `IoT node<b>${this.cfg.node?.board || 'ESP8266'}</b>`, 'node', 'NodeMCU ESP8266 – MQTT node');
    obj.position.set(x, 5.6, z);
    obj.center.set(0.5, 1);
    this.group.add(obj);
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
      // cold side (inside): small heatsink + 40 mm fan blowing along the racks towards the door
      const cold = new THREE.Mesh(this.#track(new THREE.BoxGeometry(5, 5, 2)), this.darkMat);
      cold.position.z = zIn + 1;
      unit.add(cold);
      this.#fan(unit, 2.3, zIn + 2.6, 1, rec, 'cold');
      const airMat = this.#track(new THREE.MeshBasicMaterial({ color: 0x59c3ff, transparent: true, opacity: 0.08, depthWrite: false, side: THREE.DoubleSide }));
      const air = new THREE.Mesh(this.#track(new THREE.ConeGeometry(5, 16, 24, 1, true)), airMat);
      air.rotation.x = -Math.PI / 2 + 0.25;        // apex at the fan, opening towards the door and slightly down
      air.position.set(0, -2, zIn + 10.8);
      unit.add(air);
      rec.airMat = airMat;
    } else {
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
    obj.position.set(0, -6.5, zOut - 3);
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

  // ------------------------------------------------------------------ live state
  /** Cooling-unit state for the unit serving a shelf: 1 running, 0 idle, null = not reported. */
  setCooler(shelfId, state) {
    const rec = this.coolers[shelfId];
    if (!rec || !rec.installed || rec.state === state) return;
    rec.state = state;
    rec.el.innerHTML = `${rec.label}<b>${state === 1 ? 'RUNNING' : state === 0 ? 'IDLE' : 'TEC1-12706'}</b>`;
    rec.el.classList.toggle('running', state === 1);
    rec.el.classList.toggle('idle', state === 0);
  }

  /**
   * Shared garage door. `open` = reed switch, `ctl` = {cmd, angle, fault} from the node (optional).
   * The panel follows the servo angle when reported (a jammed door is drawn half open, red).
   */
  setDoor(open, ctl = null) {
    const max = this.cfg.door?.open_angle || 90;
    let frac = open ? 1 : 0;
    if (ctl?.angle != null) frac = Math.max(0, Math.min(1, ctl.angle / max));
    if (ctl?.fault === 'jammed') frac = 0.35;          // reed open while servos hold it shut: forced / ajar
    this.doorTarget = frac;
    this.doorFault = ctl?.fault || null;
    const txt = ctl?.fault === 'jammed' ? 'JAMMED' : ctl?.fault === 'stuck_shut' ? 'STUCK SHUT' : open ? 'OPEN' : 'CLOSED';
    this.doorLabel.el.innerHTML = `Door<b>${txt}</b>`;
    this.doorLabel.el.classList.toggle('alert', !!open || !!ctl?.fault);
  }

  /** Status light: one of normal | warning | critical (what the edge commands), null = unknown. */
  setLed(level) {
    if (level === this.ledLevel) return;
    this.ledLevel = level;
    const on = LEVEL_LED[level];
    for (const [c, { mat }] of Object.entries(this.leds)) mat.emissiveIntensity = c === on ? 1.6 : 0.05;
  }

  /** MQ-2 raw reading (null while pre-heating / not fitted). */
  setSmoke(value, th = { warn: 300, crit: 350 }) {
    const el = this.smokeLabel.el;
    el.innerHTML = `MQ-2 smoke<b>${value == null ? 'pre-heat' : value}</b>`;
    el.classList.toggle('alert', value != null && value >= th.warn);
    this.smokeLevel = value == null ? 0 : Math.max(0, Math.min(1, (value - th.warn * 0.85) / (th.crit - th.warn * 0.85)));
    this.smokeGlowMat.opacity = value == null ? 0.2 : 0.9;
  }

  /** World-space points for the wiring layer (enclosure sits at the origin, so local = world). */
  wireAnchors() {
    return {
      node: this.nodePos.clone(),
      items: [
        { pos: this.smokePos.clone(), kind: 'smoke' },
        { pos: this.ledPos.clone(), kind: 'led' },
        { pos: this.reedPos.clone(), kind: 'reed' },
        ...this.servoPos.map((p) => ({ pos: p.clone(), kind: 'servo' })),
      ],
    };
  }

  tick(dt, time) {
    this.doorOpen += (this.doorTarget - this.doorOpen) * (1 - Math.exp(-dt * 4));
    const a = this.doorOpen * THREE.MathUtils.degToRad(this.cfg.door?.open_angle || 90);
    this.doorPanel.rotation.x = -a;                   // bottom edge swings out (+z) and up
    for (const h of this.horns) h.rotation.x = -a;
    this.doorEdgeMat.color.setHex(this.doorFault ? 0xef4444 : this.doorTarget > 0.02 ? 0xf5b031 : this.edgeAccent ?? 0x3b82f6);
    // hot-side fan always runs; the cold-side fan and air throw stop when the cooler reports idle
    for (const f of this.fans) if (f.side === 'hot' || f.rec?.state !== 0) f.rotor.rotation.z += dt * 14 * f.dir;
    for (const rec of Object.values(this.coolers)) {
      if (rec.airMat) rec.airMat.opacity = rec.state === 0 ? 0 : 0.06 + 0.03 * Math.sin(time * 2.2);
    }
    // smoke haze + blinking LED on the MQ-2 board when alarming
    const pulse = 0.5 + 0.5 * Math.sin(time * 3);
    this.hazeMat.opacity = this.smokeLevel * (0.18 + 0.08 * pulse);
    this.haze.scale.set(1.4 + 0.2 * this.smokeLevel, 0.7 + 0.3 * this.smokeLevel, 1.4 + 0.2 * this.smokeLevel);
    if (this.smokeLevel > 0.5) this.smokeGlowMat.opacity = pulse;
    const on = LEVEL_LED[this.ledLevel];
    if (on && this.ledLevel !== 'normal') this.leds[on].mat.emissiveIntensity = 0.6 + 1.4 * pulse;
  }

  applyTheme(t) {
    this.foamMat.color.set(t.foam);
    this.foamMat.opacity = t.dark ? 0.08 : 0.22;
    this.foamEdgeMat.color.set(t.dark ? 0xdce6f0 : 0x7d8b9b);
    this.foamEdgeMat.opacity = t.dark ? 0.3 : 0.55;
    this.lidMat.color.set(t.dark ? 0xdce6f0 : 0x7d8b9b);
    this.doorMat.color.set(t.dark ? 0xdfe6ee : 0xc9d3de);
    this.edgeAccent = t.dark ? 0x3b82f6 : 0x2563eb;
  }

  dispose() {
    this.group.traverse((o) => { if (o.isCSS2DObject) o.element.remove(); });
    for (const d of this.disposables) d.dispose?.();
    this.group.removeFromParent();
  }
}
