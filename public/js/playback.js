// Previewing takes against the muted clip, and a cache of decoded takes.
import { decodeArrayBuffer, samplesToBuffer } from './audio.js';
import { takePlacement } from '/shared/scene.js';
import { takeUrl, once } from './common.js';

const cache = new Map(); // takeId -> Promise<Float32Array>

export function getTakeSamples(code, take, token) {
  if (!cache.has(take.id)) {
    cache.set(take.id, (async () => {
      const r = await fetch(takeUrl(code, take.id, token));
      if (!r.ok) throw new Error('Could not load that take');
      const buf = await decodeArrayBuffer(await r.arrayBuffer());
      return buf.getChannelData(0).slice();
    })().catch((e) => { cache.delete(take.id); throw e; }));
  }
  return cache.get(take.id);
}
export const primeTakeSamples = (takeId, samples) => cache.set(takeId, Promise.resolve(samples));

/** Plays a window of the clip (muted, or with its original audio) and lays takes over it at their mix positions. */
export class ClipPreview {
  constructor(video) {
    this.video = video;
    this.ctx = null;
    this.sources = [];
    this.raf = 0;
    this.run = 0;
    this.onStop = null;
  }

  async ensureCtx() {
    const AC = window.AudioContext || window.webkitAudioContext;
    this.ctx ||= new AC();
    if (this.ctx.state !== 'running') await this.ctx.resume();
  }

  stop() {
    this.run++;
    cancelAnimationFrame(this.raf);
    for (const s of this.sources) { try { s.stop(); } catch { /* already stopped */ } }
    this.sources = [];
    this.video.pause();
    this.onStop?.();
  }

  /** takes: [{samples: Float32Array, take: {recStartMs,durationMs,trimStartMs,trimEndMs,nudgeMs,latencyMs}}] */
  async play({ fromMs, toMs, takes = [], original = false, onTick }) {
    this.stop();
    const my = ++this.run;
    await this.ensureCtx();
    const v = this.video;
    v.muted = !original;
    v.volume = 1;
    const target = Math.max(0, fromMs) / 1000;
    if (Math.abs(v.currentTime - target) > 0.02) {
      v.currentTime = target;
      await once(v, 'seeked', 1000);
    }
    if (my !== this.run) return;
    await v.play();
    if (my !== this.run) { v.pause(); return; }
    const vNow = v.currentTime * 1000;
    const base = this.ctx.currentTime + 0.02;
    for (const { samples, take } of takes) {
      const pl = takePlacement(take);
      if (pl.durMs <= 0 || pl.whenMs + pl.durMs <= vNow) continue;
      let { whenMs: when, offsetMs: off, durMs: dur } = pl;
      if (when < vNow) { off += vNow - when; dur -= vNow - when; when = vNow; }
      const src = this.ctx.createBufferSource();
      src.buffer = samplesToBuffer(this.ctx, samples);
      src.connect(this.ctx.destination);
      src.start(base + (when - vNow) / 1000, off / 1000, dur / 1000);
      this.sources.push(src);
    }
    const loop = () => {
      if (my !== this.run) return;
      const t = v.currentTime * 1000;
      onTick?.(t);
      if (t >= toMs || v.ended) { this.stop(); return; }
      this.raf = requestAnimationFrame(loop);
    };
    loop();
  }
}
