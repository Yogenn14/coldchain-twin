/**
 * TwinScene – persistent Three.js viewport (renderer, camera, OrbitControls,
 * lighting, floor grid, CSS2D label layer) hosting the shared Enclosure and one ShelfTwin per shelf.
 * Two view modes share the same canvas, camera and live data: 'prototype' (1:1 physical box) and
 * 'warehouse' (WarehouseView – the full-scale cold room the prototype represents, 1:20).
 * The canvas is created once and never torn down when tabs change.
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { CSS2DRenderer } from 'three/addons/renderers/CSS2DRenderer.js';
import { ShelfTwin } from './shelf.js';
import { Enclosure } from './enclosure.js';
import { WarehouseView } from './warehouse.js';

const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

export class TwinScene {
  constructor(container, config, { onSelect, onAsset, mode = 'prototype' } = {}) {
    this.container = container;
    this.config = config;
    this.onSelect = onSelect;
    this.onAsset = onAsset;
    this.mode = mode;
    this.warehouse = null;
    this.shelves = new Map();
    this.enclosure = null;
    this.doors = {};            // shelf id -> last reed state; the enclosure door is open if any is
    this.levels = {};           // shelf id -> alarm level (status light shows the worst)
    this.wiring = null;         // optional wiring layer (sensor/actuator -> node), off by default
    this.wiringOn = false;
    this.autoRotate = false;
    this.fly = null;
    this.frames = 0;
    this.fpsT = 0;
    this.fps = 0;

    // renderer
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.domElement.className = 'webgl';
    this.renderer.domElement.tabIndex = 0;
    container.prepend(this.renderer.domElement);

    this.labels = new CSS2DRenderer();
    this.labels.domElement.className = 'label-layer';
    container.insertBefore(this.labels.domElement, this.renderer.domElement.nextSibling);

    // scene & camera
    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.Fog(0x11161d, 110, 260);
    this.camera = new THREE.PerspectiveCamera(38, 1, 0.5, 1000);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.minDistance = 18;
    this.controls.maxDistance = 220;
    this.controls.maxPolarAngle = Math.PI * 0.49;
    this.controls.autoRotateSpeed = 0.6;
    this.controls.addEventListener('start', () => { this.fly = null; });

    // lights
    this.scene.add(new THREE.HemisphereLight(0xdfe9ff, 0x1a1f26, 1.1));
    const key = new THREE.DirectionalLight(0xffffff, 1.6);
    key.position.set(40, 80, 60);
    this.scene.add(key);
    const rim = new THREE.DirectionalLight(0x88aaff, 0.6);
    rim.position.set(-60, 30, -50);
    this.scene.add(rim);

    // floor grids (major / minor)
    this.gridMajor = new THREE.GridHelper(400, 20, 0x263140, 0x263140);
    this.gridMinor = new THREE.GridHelper(400, 80, 0x1a222d, 0x1a222d);
    for (const g of [this.gridMajor, this.gridMinor]) {
      g.material.transparent = true;
      g.material.opacity = g === this.gridMajor ? 0.55 : 0.3;
      g.material.depthWrite = false;
      this.scene.add(g);
    }
    this.gridMinor.position.y = -0.02;

    this.buildShelves();
    this.applyTheme();
    this.setView('iso', false);

    this.clock = new THREE.Clock();
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    this.resize();
    this.renderer.setAnimationLoop(() => this.render());
  }

  // ------------------------------------------------------------- shelves
  buildShelves() {
    for (const s of this.shelves.values()) s.dispose();
    this.shelves.clear();
    // Racks stand side by side in one row inside the shared enclosure, long side towards the door
    // (+z), separated by an air gap – as in the physical styrofoam box.
    this.enclosure?.dispose();
    this.warehouse?.dispose();
    const ids = this.config.shelves;
    const enc = this.config.enclosure;
    const pitch = this.config.shelf.w + (enc?.rack_gap ?? 2);
    const coolerX = {};
    ids.forEach((id, i) => {
      const x = (i - (ids.length - 1) / 2) * pitch;
      coolerX[id] = x;
      const shelf = new ShelfTwin({ id, config: this.config, onSelect: this.onSelect, position: { x, z: 0 } });
      this.scene.add(shelf.group);
      this.shelves.set(id, shelf);
    });
    this.enclosure = enc ? new Enclosure(enc, coolerX, this.onAsset) : null;
    if (this.enclosure) this.scene.add(this.enclosure.group);
    if (enc) {
      const racks = ids.map((id) => ({ id, x: coolerX[id], heatY: this.shelves.get(id).heatY }));
      this.warehouse = new WarehouseView(enc, this.config.shelf, racks, this.config.sensors, this.onAsset);
      this.scene.add(this.warehouse.group);
    }
    const planned = new Set(this.config.planned_shelves || []);
    for (const [id, s] of this.shelves) if (planned.has(id)) s.setPlanned(true);
    this.#buildWiring();
    this.setMode(this.mode);
    this.span = enc ? Math.max(enc.w, enc.d) + 2 * enc.wall : ids.length * pitch;
    if (this.themeColors) {
      for (const s of this.shelves.values()) s.applyTheme(this.themeColors);
      this.enclosure?.applyTheme(this.themeColors);
      this.warehouse?.applyTheme(this.themeColors);
    }
  }

  /** 'prototype' | 'warehouse' – swaps models only; renderer, camera and live data are untouched. */
  setMode(mode) {
    this.mode = mode === 'warehouse' && this.warehouse ? 'warehouse' : 'prototype';
    const wh = this.mode === 'warehouse';
    if (this.enclosure) this.enclosure.group.visible = !wh;
    if (this.warehouse) this.warehouse.group.visible = wh;
    if (this.wiring) this.wiring.visible = this.wiringOn && !wh;
    for (const s of this.shelves.values()) s.setMode(this.mode);
    this.labels.domElement.classList.toggle('mode-warehouse', wh);
  }

  setConfig(config) {
    const layoutChanged = JSON.stringify([config.shelves, config.shelf, config.sensors, config.enclosure])
      !== JSON.stringify([this.config.shelves, this.config.shelf, this.config.sensors, this.config.enclosure]);
    this.config = config;
    if (layoutChanged) { this.buildShelves(); this.setView('iso', false); }
    for (const s of this.shelves.values()) s.setScale(config.scale.min, config.scale.max);
  }

  updateFrame(frame, predicted = null, horizon = 0) {
    const shelf = this.shelves.get(frame.shelf_id);
    shelf?.update(frame, this.config.thresholds, predicted, horizon);
    const ai = frame.ai || {};
    shelf?.setAttention(ai.is_anomaly || ai.anomaly_score >= 0.5 ? ai.sensor_weights : null);
    this.doors[frame.shelf_id] = frame.door ? 1 : 0;
    if (frame.door_ctl) this.doorCtl = frame.door_ctl;      // only the node with the servos reports it
    this.levels[frame.shelf_id] = frame.alarm?.level || 'normal';
    const open = Object.values(this.doors).some(Boolean);
    const cooler = frame.equipment?.cooler ?? null;
    for (const v of [this.enclosure, this.warehouse]) {
      v?.setDoor(open, this.doorCtl);
      v?.setCooler(frame.shelf_id, cooler);
    }
    const lv = Object.values(this.levels);
    this.enclosure?.setLed(lv.includes('critical') ? 'critical' : lv.includes('warning') ? 'warning' : 'normal');
    if ('smoke' in frame) this.enclosure?.setSmoke(frame.smoke, this.config.smoke);
  }

  // -------------------------------------------------------------- wiring
  /**
   * Schematic wiring layer: one clean polyline per connection from each sensor/actuator up over the
   * box rim and across to the NodeMCU, coloured by bus. Planned racks have no node and no wires.
   */
  #buildWiring() {
    if (this.wiring) { this.wiring.traverse((o) => { o.geometry?.dispose(); o.material?.dispose(); }); this.wiring.removeFromParent(); }
    this.wiring = null;
    const enc = this.enclosure;
    if (!enc) return;
    this.scene.updateMatrixWorld(true);
    const COL = { onewire: 0xfacc15, dht: 0x22c55e, servo: 0xf97316, smoke: 0xa855f7, led: 0x38bdf8, reed: 0xe5e7eb };
    const { node, items } = enc.wireAnchors();
    const planned = new Set(this.config.planned_shelves || []);
    for (const [id, s] of this.shelves) {
      if (planned.has(id)) continue;
      for (const sen of s.sensors) items.push({ pos: s.sensorWorldPosition(sen.key), kind: sen.kind === 'dht22' ? 'dht' : 'onewire' });
    }
    const rimY = this.config.enclosure.h + this.config.enclosure.wall + 1.2;
    const group = new THREE.Group();
    group.name = 'wiring';
    items.forEach((it, i) => {
      const lift = rimY + (i % 4) * 0.5;               // fan the cables out a little over the rim
      const pts = [it.pos, new THREE.Vector3(it.pos.x, lift, it.pos.z), new THREE.Vector3(node.x, lift, node.z), node];
      const mat = new THREE.LineDashedMaterial({ color: COL[it.kind] ?? 0xffffff, dashSize: 0.9, gapSize: 0.4, transparent: true, opacity: 0.9 });
      const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), mat);
      line.computeLineDistances();
      group.add(line);
    });
    group.visible = this.wiringOn && this.mode !== 'warehouse';
    this.scene.add(group);
    this.wiring = group;
  }

  setWiring(on) {
    this.wiringOn = on;
    if (this.wiring) this.wiring.visible = on && this.mode !== 'warehouse';
  }

  setStale(id, stale) { this.shelves.get(id)?.setStale(stale); }

  setHeatOptions(opts) { for (const s of this.shelves.values()) s.setHeatOptions(opts); }

  select(shelfId, key) {
    for (const [id, s] of this.shelves) s.setSelected(id === shelfId ? key : null);
  }

  // -------------------------------------------------------------- camera
  setView(name, animate = true) {
    const h = this.config.shelf.h;
    const r = Math.max(70, this.span * 1.5);
    const views = {
      iso: { pos: new THREE.Vector3(r * 0.55, r * 0.62, r * 0.78), target: new THREE.Vector3(0, h * 0.45, 0) },
      top: { pos: new THREE.Vector3(0, r * 1.25, 0.01), target: new THREE.Vector3(0, 0, 0) },
      // through the sliding door, along the racks towards the Peltier wall
      front: { pos: new THREE.Vector3(0, h * 1.8, r * 1.15), target: new THREE.Vector3(0, h * 0.4, 0) },
    };
    const v = views[name] || views.iso;
    this.flyTo(v.pos, v.target, animate);
  }

  focusShelf(id) {
    const s = this.shelves.get(id);
    if (!s) return;
    const c = s.group.getWorldPosition(new THREE.Vector3());
    this.flyTo(this.#facingOffset(s, c, 24, 34, 44), new THREE.Vector3(c.x, s.H * 0.5, c.z));
  }

  focusSensor(id, key) {
    const s = this.shelves.get(id);
    if (!s) return;
    const p = s.sensorWorldPosition(key);
    this.flyTo(this.#facingOffset(s, p, 12, 20, key === 'front_dht' ? 26 : 30), p);
  }

  /** Fly to an equipment asset (cooler, door) in the active view. */
  focusAsset(id) {
    const view = this.mode === 'warehouse' ? this.warehouse : this.enclosure;
    const obj = view?.assetObjs[id];
    if (!obj) return;
    const p = new THREE.Box3().setFromObject(obj).getCenter(new THREE.Vector3());   // centre of the actual unit
    const back = p.z < 0 ? 1 : -1;                     // look at rear-wall units from inside the room
    this.flyTo(new THREE.Vector3(p.x + 14, p.y + 14, p.z + back * 34), p);
  }

  /** Camera position `out` cm in front of a rack (its aisle side), `side` cm to its right, `up` cm up. */
  #facingOffset(shelf, from, side, up, out) {
    const n = shelf.frontDir();
    const right = new THREE.Vector3(n.z, 0, -n.x);
    return from.clone().addScaledVector(n, out).addScaledVector(right, side).setY(from.y + up);
  }

  flyTo(pos, target, animate = true) {
    if (!animate) {
      this.camera.position.copy(pos);
      this.controls.target.copy(target);
      this.controls.update();
      return;
    }
    this.fly = {
      t: 0, dur: 0.9,
      p0: this.camera.position.clone(), p1: pos.clone(),
      t0: this.controls.target.clone(), t1: target.clone(),
    };
  }

  setAutoRotate(on) { this.autoRotate = on; this.controls.autoRotate = on; }

  setLabelsVisible(on) { this.labels.domElement.classList.toggle('hide-labels', !on); }

  // --------------------------------------------------------------- theme
  applyTheme() {
    const css = getComputedStyle(document.documentElement);
    const v = (n) => css.getPropertyValue(n).trim() || '#000';
    const dark = document.documentElement.dataset.theme !== 'light';
    const bg = new THREE.Color(v('--scene-bg'));
    this.scene.background = bg;
    this.scene.fog.color.copy(bg);
    this.gridMajor.material.color.set(v('--scene-grid'));
    this.gridMinor.material.color.set(v('--scene-grid-2'));
    this.themeColors = { frame: v('--scene-frame'), glass: v('--scene-glass'), foam: v('--scene-foam'), dark };
    for (const s of this.shelves.values()) s.applyTheme(this.themeColors);
    this.enclosure?.applyTheme(this.themeColors);
    this.warehouse?.applyTheme(this.themeColors);
  }

  // -------------------------------------------------------------- render
  resize() {
    const { clientWidth: w, clientHeight: h } = this.container;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.labels.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  render() {
    const dt = Math.min(this.clock.getDelta(), 0.1);
    const time = this.clock.elapsedTime;
    if (this.fly) {
      this.fly.t = Math.min(1, this.fly.t + dt / this.fly.dur);
      const k = ease(this.fly.t);
      this.camera.position.lerpVectors(this.fly.p0, this.fly.p1, k);
      this.controls.target.lerpVectors(this.fly.t0, this.fly.t1, k);
      if (this.fly.t >= 1) this.fly = null;
    }
    for (const s of this.shelves.values()) s.tick(dt, time);
    if (this.mode === 'warehouse') this.warehouse?.tick(dt, time);
    else this.enclosure?.tick(dt, time);
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
    this.labels.render(this.scene, this.camera);

    this.frames++;
    this.fpsT += dt;
    if (this.fpsT >= 1) { this.fps = Math.round(this.frames / this.fpsT); this.frames = 0; this.fpsT = 0; this.onFps?.(this.fps); }
  }
}
