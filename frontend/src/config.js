/**
 * Front-end defaults. The live values (profile, colour scale, sensor layout,
 * model metrics) arrive from the edge in the WebSocket "snapshot" message and
 * from GET /api/config – these are only fallbacks so the twin renders offline.
 */
const env = import.meta.env;

export const WS_URL = env.VITE_WS_URL || `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.hostname || 'localhost'}:8765`;
export const API_BASE = env.VITE_API_BASE || '';           // same origin (FastAPI or Vite proxy)

export const DEFAULT_CONFIG = {
  profile: 'prototype',
  scale: { min: 24, max: 32 },                               // ice-blue < 24 °C … alert red > 32 °C
  thresholds: { setpoint_low: 24.5, setpoint_high: 26.5, warn: 29, crit: 32 },
  shelf: { w: 15, d: 30, h: 17 },                            // cm – 3D-printed rack, long side (d) towards the door
  shelves: ['A', 'B'],
  sensors: [
    { key: 'rear_left',   label: 'Probe P1 (rear-left corner)',  kind: 'ds18b20', x: -4.5, z: -11 },
    { key: 'rear_center', label: 'Probe P2 (deck centre)',       kind: 'ds18b20', x: 0,    z: 0 },
    { key: 'rear_right',  label: 'Probe P3 (rear-right corner)', kind: 'ds18b20', x: 4.5,  z: -11 },
    { key: 'front_dht',   label: 'DHT22 (front, door side)',     kind: 'dht22',   x: 0,    z: 12.5 },
  ],
  enclosure: {                                               // shared styrofoam box, inner cm
    w: 37, d: 54, h: 28, wall: 2.5, rack_gap: 2,
    coolers: [
      { id: 'peltier-1', label: 'Peltier #1', shelf: 'A', status: 'installed' },
      { id: 'peltier-2', label: 'Peltier #2', shelf: 'B', status: 'planned' },
    ],
  },
  model: {},
};

export const SHORT_NAMES = { rear_left: 'P1', rear_center: 'P2', rear_right: 'P3', front_dht: 'DHT22' };
export const HISTORY_POINTS = 300;   // in-memory points per shelf for dock charts (≈5 min @1 Hz)
export const STALE_MS = 6000;        // shelf considered offline after this

export const FEATURE_LABELS = {
  t_mean: ['Mean probe temp', '°C'],
  t_spread: ['Spatial spread', '°C'],
  dtdt_short: ['dT/dt (60 s)', '°C/min'],
  dtdt_long: ['dT/dt (300 s)', '°C/min'],
  front_delta: ['Front − rear Δ', '°C'],
  rh: ['Relative humidity', '%'],
  door_ratio: ['Door-open ratio', ''],
  noise: ['Signal noise σ', '°C'],
  cycle_amp: ['Refrigeration swing', '°C'],
};
