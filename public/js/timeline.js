// Canvas timeline: waveform + one lane per character. Drag on empty space to create a line window,
// drag a window to move it, drag its edges to resize it, click to move the playhead.

const H = 236;
const RULER = 18;
const WAVE_TOP = 20;
const WAVE_H = 96;
const LANE_TOP = 124;
const EDGE = 7;

export class Timeline {
  constructor(canvas, { onSeek, onCreate, onChange, onCommit, onSelect }) {
    this.c = canvas;
    this.g = canvas.getContext('2d');
    this.cb = { onSeek, onCreate, onChange, onCommit, onSelect };
    this.peaks = [];
    this.dur = 1000;
    this.lines = [];
    this.chars = [];
    this.sel = null;
    this.playhead = 0;
    this.zoom = 1;
    this.drag = null;
    this.ghost = null;
    canvas.style.touchAction = 'none';
    canvas.addEventListener('pointerdown', (e) => this.down(e));
    canvas.addEventListener('pointermove', (e) => this.move(e));
    canvas.addEventListener('pointerup', (e) => this.up(e));
    canvas.addEventListener('pointercancel', (e) => this.up(e, true));
    new ResizeObserver(() => this.layout()).observe(canvas.parentElement);
    this.layout();
  }

  setData({ peaks, durationMs, lines, characters }) {
    if (peaks) this.peaks = peaks;
    if (durationMs) this.dur = durationMs;
    if (lines) this.lines = lines;
    if (characters) this.chars = characters;
    this.draw();
  }
  setSelected(id) { this.sel = id; this.draw(); }
  setPlayhead(ms) { this.playhead = ms; this.draw(); }
  setZoom(z) { this.zoom = z; this.layout(); }

  layout() {
    const w = Math.max(300, Math.round(this.c.parentElement.clientWidth * this.zoom));
    const dpr = window.devicePixelRatio || 1;
    this.W = w;
    this.c.style.width = `${w}px`;
    this.c.style.height = `${H}px`;
    this.c.width = Math.round(w * dpr);
    this.c.height = Math.round(H * dpr);
    this.g.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.draw();
  }

  x(ms) { return (ms / this.dur) * this.W; }
  ms(x) { return Math.round(Math.max(0, Math.min(this.dur, (x / this.W) * this.dur)) / 10) * 10; }
  laneH() { return Math.max(8, Math.min(30, (H - LANE_TOP - 4) / Math.max(1, this.chars.length))); }
  laneOf(charId) { return Math.max(0, this.chars.findIndex((c) => c.id === charId)); }
  colorOf(charId) { return this.chars.find((c) => c.id === charId)?.color || '#ffb23e'; }

  draw() {
    const g = this.g;
    const W = this.W;
    if (!W) return;
    const css = getComputedStyle(document.documentElement);
    const ink = css.getPropertyValue('--ink').trim() || '#f6ead7';
    g.clearRect(0, 0, W, H);
    g.fillStyle = 'rgba(0,0,0,.28)';
    g.fillRect(0, 0, W, H);

    // ruler
    const pxPerSec = W / (this.dur / 1000);
    const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120];
    const step = steps.find((s) => s * pxPerSec >= 64) || 120;
    g.font = '11px system-ui, sans-serif';
    g.textBaseline = 'top';
    for (let t = 0; t <= this.dur / 1000 + 0.001; t += step) {
      const x = Math.round(this.x(t * 1000)) + 0.5;
      g.strokeStyle = 'rgba(255,255,255,.14)';
      g.beginPath(); g.moveTo(x, RULER - 5); g.lineTo(x, H); g.stroke();
      g.fillStyle = 'rgba(246,234,215,.7)';
      g.fillText(`${Math.floor(t / 60)}:${String(Math.round(t % 60)).padStart(2, '0')}`, x + 3, 3);
    }

    // waveform
    const mid = WAVE_TOP + WAVE_H / 2;
    if (this.peaks.length) {
      g.fillStyle = 'rgba(111,200,196,.75)';
      for (let px = 0; px < W; px += 2) {
        const p = this.peaks[Math.min(this.peaks.length - 1, Math.floor((px / W) * this.peaks.length))] / 100;
        const h = Math.max(1, p * (WAVE_H / 2 - 2));
        g.fillRect(px, mid - h, 1.4, h * 2);
      }
    } else {
      g.fillStyle = 'rgba(246,234,215,.35)';
      g.fillText('No audio track found. You can still add lines by dragging below.', 10, mid - 6);
    }

    // line windows: faint band over the waveform + solid block in the character's lane
    const lh = this.laneH();
    for (const l of this.lines) {
      const col = this.colorOf(l.characterId);
      const x1 = this.x(l.startMs);
      const x2 = this.x(l.endMs);
      g.fillStyle = `${col}22`;
      g.fillRect(x1, WAVE_TOP, x2 - x1, WAVE_H);
      const y = LANE_TOP + this.laneOf(l.characterId) * lh;
      g.fillStyle = `${col}${l.id === this.sel ? 'ff' : 'bb'}`;
      g.fillRect(x1, y + 1, Math.max(3, x2 - x1), lh - 2);
      if (l.id === this.sel) {
        g.strokeStyle = ink; g.lineWidth = 2;
        g.strokeRect(x1, y + 1, Math.max(3, x2 - x1), lh - 2);
        g.lineWidth = 1;
      }
      if (lh >= 14 && x2 - x1 > 40) {
        g.fillStyle = '#1a0f12';
        g.font = `${Math.min(12, lh - 4)}px system-ui, sans-serif`;
        g.textBaseline = 'middle';
        g.save(); g.beginPath(); g.rect(x1, y, x2 - x1, lh); g.clip();
        g.fillText(l.text || '(new line)', x1 + 4, y + lh / 2 + 1);
        g.restore();
        g.textBaseline = 'top';
      }
    }
    // lane separators
    g.strokeStyle = 'rgba(255,255,255,.08)';
    for (let i = 0; i <= this.chars.length; i++) {
      g.beginPath(); g.moveTo(0, LANE_TOP + i * lh + 0.5); g.lineTo(W, LANE_TOP + i * lh + 0.5); g.stroke();
    }
    if (this.ghost) {
      const gx1 = this.x(this.ghost.startMs);
      g.fillStyle = 'rgba(255,255,255,.25)';
      g.fillRect(gx1, WAVE_TOP, this.x(this.ghost.endMs) - gx1, H - WAVE_TOP);
    }
    // playhead
    const px = Math.round(this.x(this.playhead)) + 0.5;
    g.strokeStyle = '#ff4a3d'; g.lineWidth = 2;
    g.beginPath(); g.moveTo(px, 0); g.lineTo(px, H); g.stroke();
    g.lineWidth = 1;
  }

  pos(e) {
    const r = this.c.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  hit(x, y) {
    if (y < LANE_TOP) return null;
    const lane = Math.floor((y - LANE_TOP) / this.laneH());
    const hits = this.lines.filter((l) => this.laneOf(l.characterId) === lane && x >= this.x(l.startMs) - EDGE && x <= this.x(l.endMs) + EDGE);
    if (!hits.length) return null;
    const l = hits.find((h) => h.id === this.sel) || hits[hits.length - 1];
    const mode = Math.abs(x - this.x(l.startMs)) < EDGE ? 'start' : Math.abs(x - this.x(l.endMs)) < EDGE ? 'end' : 'move';
    return { line: l, mode };
  }

  down(e) {
    const { x, y } = this.pos(e);
    this.c.setPointerCapture(e.pointerId);
    const h = this.hit(x, y);
    if (h) {
      this.cb.onSelect?.(h.line.id);
      this.drag = { type: h.mode, id: h.line.id, x0: x, start: h.line.startMs, end: h.line.endMs, moved: false };
    } else this.drag = { type: 'new', x0: x, moved: false };
  }

  move(e) {
    const { x, y } = this.pos(e);
    if (!this.drag) {
      const h = this.hit(x, y);
      this.c.style.cursor = !h ? (y >= LANE_TOP || y >= WAVE_TOP ? 'crosshair' : 'default') : h.mode === 'move' ? 'grab' : 'ew-resize';
      return;
    }
    const d = this.drag;
    if (Math.abs(x - d.x0) > 4) d.moved = true;
    if (!d.moved) return;
    const dms = this.ms(x) - this.ms(d.x0);
    if (d.type === 'new') {
      const a = this.ms(d.x0);
      const b = this.ms(x);
      this.ghost = { startMs: Math.min(a, b), endMs: Math.max(a, b) };
      this.draw();
      return;
    }
    let { start, end } = d;
    if (d.type === 'move') {
      const len = end - start;
      start = Math.max(0, Math.min(this.dur - len, start + dms));
      end = start + len;
    } else if (d.type === 'start') start = Math.max(0, Math.min(end - 150, start + dms));
    else end = Math.min(this.dur, Math.max(start + 150, end + dms));
    this.cb.onChange?.(d.id, { startMs: Math.round(start), endMs: Math.round(end) });
  }

  up(e, cancelled = false) {
    const d = this.drag;
    this.drag = null;
    if (!d) return;
    const g = this.ghost;
    this.ghost = null;
    if (cancelled) { this.draw(); return; }
    if (d.type === 'new') {
      if (d.moved && g && g.endMs - g.startMs >= 200) this.cb.onCreate?.(g);
      else if (!d.moved) this.cb.onSeek?.(this.ms(this.pos(e).x));
      this.draw();
    } else if (d.moved) this.cb.onCommit?.();
  }
}
