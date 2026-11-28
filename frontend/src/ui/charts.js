/**
 * Dependency-free, theme-aware canvas line chart (keeps the bundle light enough
 * to be served from a Raspberry Pi 3). Supports multiple series, area fill,
 * threshold lines, a highlighted "alarm band" and time/value axes.
 */
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

export class LineChart {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {object} opts { yMin, yMax, unit, decimals, area, thresholds:[{value,color,label}], band:{from,color}, axes }
   */
  constructor(canvas, opts = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.opts = { decimals: 1, area: true, axes: true, ...opts };
    this.series = [];
    this.ro = new ResizeObserver(() => this.draw());
    this.ro.observe(canvas);
  }

  /** series: [{ x:number[] (ms), y:(number|null)[], color, label, dash?:bool, lo?:number[], hi?:number[] (uncertainty band) }] */
  setData(series) { this.series = series; this.draw(); }

  draw() {
    const { canvas, ctx, opts } = this;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = canvas.clientWidth, H = canvas.clientHeight;
    if (!W || !H) return;
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
      canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    const muted = css('--muted'), grid = css('--border');
    const padL = opts.axes ? 30 : 4, padR = 6, padT = 6, padB = opts.axes ? 16 : 4;
    const pw = W - padL - padR, ph = H - padT - padB;

    let xs = [], ys = [];
    for (const s of this.series) {
      xs = xs.concat(s.x);
      for (const arr of [s.y, s.lo, s.hi]) if (arr) ys = ys.concat(arr.filter((v) => v != null && Number.isFinite(v)));
    }
    if (!xs.length || !ys.length) {
      ctx.fillStyle = muted; ctx.font = '11px system-ui'; ctx.textAlign = 'center';
      ctx.fillText('waiting for data…', W / 2, H / 2 + 4);
      return;
    }
    const xMin = Math.min(...xs), xMax = Math.max(...xs);
    let yMin = opts.yMin ?? Math.min(...ys), yMax = opts.yMax ?? Math.max(...ys);
    if (opts.yMin == null || opts.yMax == null) {
      const padY = (yMax - yMin) * 0.15 || 0.5;
      if (opts.yMin == null) yMin -= padY;
      if (opts.yMax == null) yMax += padY;
    }
    for (const t of opts.thresholds || []) { if (opts.fitThresholds) { yMin = Math.min(yMin, t.value); yMax = Math.max(yMax, t.value); } }
    const X = (x) => padL + ((x - xMin) / Math.max(xMax - xMin, 1)) * pw;
    const Y = (y) => padT + (1 - (y - yMin) / Math.max(yMax - yMin, 1e-6)) * ph;

    // grid + y labels
    ctx.lineWidth = 1; ctx.font = '10px ui-monospace, monospace'; ctx.fillStyle = muted;
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    const ticks = 4;
    for (let i = 0; i <= ticks; i++) {
      const v = yMin + ((yMax - yMin) * i) / ticks;
      const y = Y(v);
      ctx.strokeStyle = grid; ctx.globalAlpha = 0.6;
      ctx.beginPath(); ctx.moveTo(padL, y + 0.5); ctx.lineTo(W - padR, y + 0.5); ctx.stroke();
      ctx.globalAlpha = 1;
      if (opts.axes) ctx.fillText(v.toFixed(opts.decimals), padL - 4, y);
    }
    // x labels (time)
    if (opts.axes) {
      ctx.textAlign = 'center'; ctx.textBaseline = 'top';
      const n = Math.max(2, Math.floor(pw / 80));
      for (let i = 0; i <= n; i++) {
        const x = xMin + ((xMax - xMin) * i) / n;
        const d = new Date(x);
        const label = (xMax - xMin) > 6 * 3600e3
          ? `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
          : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
        ctx.fillText(label, Math.min(Math.max(X(x), padL + 20), W - padR - 20), H - padB + 3);
      }
    }
    // alarm band
    if (opts.band) {
      const yb = Y(Math.min(Math.max(opts.band.from, yMin), yMax));
      ctx.fillStyle = opts.band.color; ctx.globalAlpha = 0.12;
      ctx.fillRect(padL, padT, pw, yb - padT);
      ctx.globalAlpha = 1;
    }
    // thresholds
    for (const t of opts.thresholds || []) {
      if (t.value < yMin || t.value > yMax) continue;
      const y = Y(t.value);
      ctx.strokeStyle = t.color; ctx.setLineDash([4, 3]); ctx.globalAlpha = 0.85;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(W - padR, y); ctx.stroke();
      ctx.setLineDash([]); ctx.globalAlpha = 1;
      if (t.label) { ctx.fillStyle = t.color; ctx.textAlign = 'left'; ctx.textBaseline = 'bottom'; ctx.fillText(t.label, padL + 4, y - 2); }
    }
    // uncertainty bands (drawn under the lines)
    for (const s of this.series) {
      if (!s.lo || !s.hi) continue;
      ctx.fillStyle = s.color; ctx.globalAlpha = 0.16; ctx.beginPath();
      s.x.forEach((x, i) => (i ? ctx.lineTo(X(x), Y(s.hi[i])) : ctx.moveTo(X(x), Y(s.hi[i]))));
      for (let i = s.x.length - 1; i >= 0; i--) ctx.lineTo(X(s.x[i]), Y(s.lo[i]));
      ctx.closePath(); ctx.fill(); ctx.globalAlpha = 1;
    }
    // series
    for (const s of this.series) {
      const pts = [];
      for (let i = 0; i < s.x.length; i++) if (s.y[i] != null && Number.isFinite(s.y[i])) pts.push([X(s.x[i]), Y(Math.min(Math.max(s.y[i], yMin), yMax))]);
      if (pts.length < 2) continue;
      ctx.lineWidth = 1.6; ctx.strokeStyle = s.color; ctx.lineJoin = 'round';
      if (s.dash) ctx.setLineDash([5, 4]);
      ctx.beginPath(); pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.stroke();
      ctx.setLineDash([]);
      if (opts.area && this.series.length === 1) {
        const g = ctx.createLinearGradient(0, padT, 0, padT + ph);
        g.addColorStop(0, s.color + '55'); g.addColorStop(1, s.color + '00');
        ctx.fillStyle = g;
        ctx.lineTo(pts[pts.length - 1][0], padT + ph); ctx.lineTo(pts[0][0], padT + ph); ctx.closePath(); ctx.fill();
      }
    }
    // legend
    if (this.series.length > 1) {
      ctx.textAlign = 'left'; ctx.textBaseline = 'top'; ctx.font = '10.5px system-ui';
      let x = padL + 6;
      for (const s of this.series) {
        ctx.fillStyle = s.color; ctx.fillRect(x, padT + 4, 10, 3);
        ctx.fillStyle = muted; ctx.fillText(s.label || '', x + 14, padT);
        x += ctx.measureText(s.label || '').width + 30;
      }
    }
  }
}
