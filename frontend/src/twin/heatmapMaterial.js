/**
 * Thermal heatmap: custom GLSL shader performing Inverse Distance Weighting
 * (Shepard, 1968) across the 4 physical sensors of a shelf, evaluated per
 * fragment on the GPU.
 *
 *            Σ w_i · T_i                1
 *   T(x) = -------------- ,   w_i = ----------
 *              Σ w_i               d(x, s_i)^p
 *
 * p (uPower) = 2 by default. Invalid/faulted sensors are excluded (uValid).
 * The temperature is normalised with the live colour scale
 * (uMin = ice-blue, uMax = alert-red) and mapped through a 5-stop ramp that
 * is mirrored in JS (tempToColor) so DOM bars, legend and 3D all agree.
 * Extras: 0.5 °C isotherm contour lines, 2.5 cm grid, sensor pulse rings,
 * edge fade, and a desaturated "stale" look when the shelf goes offline.
 */
import * as THREE from 'three';

export const MAX_SENSORS = 4;

// colour ramp stops (t in 0..1) – keep in sync with GLSL `ramp()` and .legend-bar CSS
export const RAMP = [
  [0.00, [0.239, 0.549, 1.000]],  // ice blue
  [0.28, [0.247, 0.788, 0.949]],  // cyan
  [0.56, [0.949, 0.839, 0.302]],  // yellow
  [0.76, [1.000, 0.549, 0.149]],  // orange
  [1.00, [0.941, 0.149, 0.149]],  // alert red
];

export function rampColor(n) {
  const t = Math.min(1, Math.max(0, n));
  for (let i = 1; i < RAMP.length; i++) {
    const [t1, c1] = RAMP[i];
    const [t0, c0] = RAMP[i - 1];
    if (t <= t1) {
      const k = (t - t0) / (t1 - t0);
      return c0.map((v, j) => v + (c1[j] - v) * k);
    }
  }
  return RAMP[RAMP.length - 1][1];
}

export function tempToCss(temp, min, max) {
  if (temp == null || Number.isNaN(temp)) return 'var(--muted)';
  const [r, g, b] = rampColor((temp - min) / (max - min));
  return `rgb(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)})`;
}

const vertexShader = /* glsl */ `
  varying vec2 vLocal;
  void main() {
    vLocal = position.xy;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const fragmentShader = /* glsl */ `
  precision highp float;
  #define N ${MAX_SENSORS}
  uniform vec2  uPos[N];       // sensor positions in plane-local cm (x, -z)
  uniform float uTemp[N];      // °C (smoothed on CPU)
  uniform float uValid[N];     // 1 = use, 0 = excluded
  uniform float uMin;
  uniform float uMax;
  uniform float uPower;
  uniform float uOpacity;
  uniform float uStale;        // 0 live .. 1 offline
  uniform float uTime;
  uniform float uAlarm;        // 0 normal, 1 warning, 2 critical
  uniform vec2  uHalf;         // half extents of the plane (cm)
  uniform float uContours;     // 1 show isotherms
  varying vec2 vLocal;

  vec3 ramp(float t) {
    t = clamp(t, 0.0, 1.0);
    vec3 c0 = vec3(0.239, 0.549, 1.000);
    vec3 c1 = vec3(0.247, 0.788, 0.949);
    vec3 c2 = vec3(0.949, 0.839, 0.302);
    vec3 c3 = vec3(1.000, 0.549, 0.149);
    vec3 c4 = vec3(0.941, 0.149, 0.149);
    if (t < 0.28) return mix(c0, c1, t / 0.28);
    if (t < 0.56) return mix(c1, c2, (t - 0.28) / 0.28);
    if (t < 0.76) return mix(c2, c3, (t - 0.56) / 0.20);
    return mix(c3, c4, (t - 0.76) / 0.24);
  }

  void main() {
    float num = 0.0;
    float den = 0.0;
    float exact = -1000.0;     // sentinel: fragment not on top of a sensor
    float minD = 1e6;
    for (int i = 0; i < N; i++) {
      if (uValid[i] < 0.5) continue;
      float d = distance(vLocal, uPos[i]);
      minD = min(minD, d);
      if (d < 0.05) { exact = uTemp[i]; }
      float w = 1.0 / pow(max(d, 0.05), uPower);
      num += w * uTemp[i];
      den += w;
    }
    if (den <= 0.0) { gl_FragColor = vec4(0.4, 0.45, 0.5, 0.25 * uOpacity); return; }
    float temp = exact > -100.0 ? exact : num / den;
    float n = (temp - uMin) / max(uMax - uMin, 0.001);
    vec3 col = ramp(n);

    // isotherm contour lines every 0.5 °C (screen-space AA via fwidth)
    if (uContours > 0.5) {
      float v = temp * 2.0;
      float line = 1.0 - smoothstep(0.0, fwidth(v) * 1.5, abs(fract(v + 0.5) - 0.5));
      col = mix(col, col * 0.62, line * 0.55);
    }
    // engineering grid every 2.5 cm
    vec2 g = abs(fract(vLocal / 2.5 + 0.5) - 0.5) / fwidth(vLocal / 2.5);
    float grid = 1.0 - min(min(g.x, g.y), 1.0);
    col = mix(col, vec3(1.0), grid * 0.10);

    // expanding pulse ring around each sensor (live data indicator)
    float ring = fract(uTime * 0.35);
    float r = abs(minD - ring * 4.0);
    col += (1.0 - smoothstep(0.0, 0.25, r)) * (1.0 - ring) * 0.35 * (1.0 - uStale);

    // edge fade so the slice reads as a volume cut, not a sticker
    vec2 e = 1.0 - abs(vLocal) / uHalf;
    float edge = smoothstep(0.0, 0.08, min(e.x, e.y));

    // offline -> desaturate
    float grey = dot(col, vec3(0.299, 0.587, 0.114));
    col = mix(col, vec3(grey) * 0.8, uStale * 0.85);

    // critical alarm breathing glow
    if (uAlarm > 1.5) col = mix(col, vec3(1.0, 0.2, 0.2), 0.12 + 0.10 * sin(uTime * 6.0));

    gl_FragColor = vec4(col, uOpacity * edge);
  }
`;

export function createHeatmapMaterial({ width, depth, min, max }) {
  return new THREE.ShaderMaterial({
    vertexShader,
    fragmentShader,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    uniforms: {
      uPos: { value: Array.from({ length: MAX_SENSORS }, () => new THREE.Vector2()) },
      uTemp: { value: new Array(MAX_SENSORS).fill(min) },
      uValid: { value: new Array(MAX_SENSORS).fill(0) },
      uMin: { value: min },
      uMax: { value: max },
      uPower: { value: 2.0 },
      uOpacity: { value: 0.88 },
      uStale: { value: 1.0 },
      uTime: { value: 0 },
      uAlarm: { value: 0 },
      uHalf: { value: new THREE.Vector2(width / 2, depth / 2) },
      uContours: { value: 1 },
    },
  });
}
