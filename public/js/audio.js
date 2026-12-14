// Audio helpers. The pure functions (encodeWav, computePeaks, detectSpeech, autoTrim) have no browser dependencies.

export const SR = 44100;

// ---------- pure helpers ----------
export function encodeWav(channels, sampleRate = SR) {
  const nCh = channels.length;
  const n = channels[0].length;
  const bytes = n * nCh * 2;
  const buf = new ArrayBuffer(44 + bytes);
  const v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + bytes, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, nCh, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * nCh * 2, true);
  v.setUint16(32, nCh * 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, bytes, true);
  let o = 44;
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < nCh; c++) {
      const s = Math.max(-1, Math.min(1, channels[c][i]));
      v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      o += 2;
    }
  }
  return new Blob([buf], { type: 'audio/wav' });
}

/** Peak envelope as ints 0..100 (normalised to the loudest bucket). */
export function computePeaks(data, n = 800) {
  const step = Math.max(1, Math.floor(data.length / n));
  const out = new Array(n).fill(0);
  let max = 1e-9;
  for (let i = 0; i < n; i++) {
    let m = 0;
    const e = Math.min(data.length, (i + 1) * step);
    for (let j = i * step; j < e; j++) { const a = Math.abs(data[j]); if (a > m) m = a; }
    out[i] = m;
    if (m > max) max = m;
  }
  return out.map((v) => Math.round((v / max) * 100));
}

/** Energy-based speech/sound segment detector. Returns [{startMs,endMs}]. */
export function detectSpeech(data, sr = SR, { frameMs = 20, minMs = 300, gapMs = 350, padMs = 80 } = {}) {
  const fl = Math.round((sr * frameMs) / 1000);
  const nF = Math.floor(data.length / fl);
  if (nF < 5) return [];
  const rms = new Float32Array(nF);
  for (let f = 0; f < nF; f++) {
    let s = 0;
    for (let i = f * fl; i < (f + 1) * fl; i++) s += data[i] * data[i];
    rms[f] = Math.sqrt(s / fl);
  }
  const sorted = Array.from(rms).sort((a, b) => a - b);
  const noise = sorted[Math.floor(nF * 0.2)];
  const peak = sorted[Math.floor(nF * 0.95)];
  if (peak < 0.004) return [];
  const thr = noise + (peak - noise) * 0.2;
  const raw = [];
  let start = -1;
  for (let f = 0; f <= nF; f++) {
    const on = f < nF && rms[f] > thr;
    if (on && start < 0) start = f;
    if (!on && start >= 0) { raw.push([start, f]); start = -1; }
  }
  const gapF = Math.round(gapMs / frameMs);
  const merged = [];
  for (const seg of raw) {
    const last = merged[merged.length - 1];
    if (last && seg[0] - last[1] <= gapF) last[1] = seg[1]; else merged.push([...seg]);
  }
  const total = (data.length / sr) * 1000;
  return merged
    .map(([a, b]) => ({ startMs: Math.max(0, a * frameMs - padMs), endMs: Math.min(total, b * frameMs + padMs) }))
    .filter((s) => s.endMs - s.startMs >= minMs)
    .map((s) => ({ startMs: Math.round(s.startMs), endMs: Math.round(s.endMs) }));
}

/** First/last sample (ms) above a threshold, with a little padding: used for "auto-trim". */
export function autoTrim(samples, sr = SR, { padMs = 120 } = {}) {
  let peak = 0;
  for (let i = 0; i < samples.length; i += 8) peak = Math.max(peak, Math.abs(samples[i]));
  if (peak < 0.01) return null;
  const thr = peak * 0.08;
  let a = 0;
  let b = samples.length - 1;
  while (a < samples.length && Math.abs(samples[a]) < thr) a++;
  while (b > a && Math.abs(samples[b]) < thr) b--;
  const ms = (i) => (i / sr) * 1000;
  return { trimStartMs: Math.max(0, Math.round(ms(a) - padMs)), trimEndMs: Math.min(Math.round((samples.length / sr) * 1000), Math.round(ms(b) + padMs)) };
}

export function toMono(buf) {
  const n = buf.length;
  const out = new Float32Array(n);
  const ch = buf.numberOfChannels;
  for (let c = 0; c < ch; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < n; i++) out[i] += d[i] / ch;
  }
  return out;
}

// ---------- browser: decoding ----------
/** Decode any browser-supported audio (or the audio track of a video file) at 44.1 kHz. */
export function decodeArrayBuffer(ab, sr = SR) {
  const Off = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const ctx = new Off(1, 1, sr);
  return new Promise((res, rej) => {
    const p = ctx.decodeAudioData(ab, res, rej);
    p?.catch?.(rej);
  });
}

export function samplesToBuffer(ctx, samples, sr = SR) {
  const b = ctx.createBuffer(1, samples.length, sr);
  b.copyToChannel(samples, 0);
  return b;
}

// ---------- browser: microphone ----------
export class MicError extends Error {}

export function explainMicError(e) {
  if (e instanceof MicError) return e;
  const name = e?.name || '';
  let msg;
  if (name === 'NotAllowedError' || name === 'SecurityError') msg = 'Microphone access is blocked. Tap the lock or mic icon in your browser\'s address bar, allow the microphone, then try again.';
  else if (name === 'NotFoundError' || name === 'OverconstrainedError') msg = 'No microphone was found. Plug one in or check your device settings.';
  else if (name === 'NotReadableError' || name === 'AbortError') msg = 'Your microphone is busy. Close other apps or tabs that use it, then try again.';
  else msg = `The microphone could not be started (${name || e?.message || 'unknown error'}).`;
  return new MicError(msg);
}

export async function openMic({ echoCancellation = true, noiseSuppression = true, autoGainControl = false } = {}) {
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    throw new MicError(window.isSecureContext
      ? 'This browser cannot record audio. Try a recent Chrome, Edge, Firefox or Safari.'
      : 'Recording needs a secure (https) connection. Ask the host for the https link to this room.');
  }
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation, noiseSuppression, autoGainControl, channelCount: 1 } });
  } catch (e) { throw explainMicError(e); }
}

export function createMeter(stream, onLevel) {
  const AC = window.AudioContext || window.webkitAudioContext;
  const ctx = new AC();
  const src = ctx.createMediaStreamSource(stream);
  const an = ctx.createAnalyser();
  an.fftSize = 1024;
  src.connect(an);
  const buf = new Float32Array(an.fftSize);
  let raf;
  const tick = () => {
    an.getFloatTimeDomainData(buf);
    let s = 0;
    for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
    onLevel(Math.min(1, Math.sqrt(s / buf.length) * 4));
    raf = requestAnimationFrame(tick);
  };
  tick();
  return { stop() { cancelAnimationFrame(raf); try { src.disconnect(); ctx.close(); } catch { /* ignore */ } } };
}

export function pickMime() {
  const c = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm', 'audio/ogg;codecs=opus'];
  return c.find((t) => window.MediaRecorder?.isTypeSupported?.(t)) || '';
}

export class TakeRecorder {
  constructor(stream) { this.stream = stream; this.chunks = []; }
  async start() {
    const mime = pickMime();
    this.mr = new MediaRecorder(this.stream, mime ? { mimeType: mime } : undefined);
    this.chunks = [];
    this.mr.ondataavailable = (e) => { if (e.data.size) this.chunks.push(e.data); };
    const started = new Promise((r) => this.mr.addEventListener('start', r, { once: true }));
    this.mr.start(250);
    await started;
    this.startedAt = performance.now();
  }
  stop() {
    return new Promise((res) => {
      if (!this.mr || this.mr.state === 'inactive') return res(new Blob(this.chunks, { type: this.mr?.mimeType }));
      this.mr.onstop = () => res(new Blob(this.chunks, { type: this.mr.mimeType }));
      this.mr.stop();
    });
  }
}

/** Blob (from MediaRecorder) -> mono Float32 samples at 44.1 kHz. */
export async function blobToSamples(blob) {
  const buf = await decodeArrayBuffer(await blob.arrayBuffer());
  return toMono(buf);
}

/**
 * Round-trip latency test: play a short beep through the speakers and time when the mic hears it.
 * Only works with speakers on (not headphones). Returns median ms, or null if the beep was not heard.
 */
export async function measureLatency(stream, onProgress) {
  const AC = window.AudioContext || window.webkitAudioContext;
  const ctx = new AC();
  await ctx.resume();
  const src = ctx.createMediaStreamSource(stream);
  const an = ctx.createAnalyser();
  an.fftSize = 256;
  src.connect(an);
  const buf = new Float32Array(an.fftSize);
  const level = () => { an.getFloatTimeDomainData(buf); let m = 0; for (const v of buf) m = Math.max(m, Math.abs(v)); return m; };
  const results = [];
  for (let k = 0; k < 4; k++) {
    onProgress?.(k / 4);
    await new Promise((r) => setTimeout(r, 500));
    let base = 0;
    for (let i = 0; i < 20; i++) { base = Math.max(base, level()); await new Promise((r) => setTimeout(r, 10)); }
    const thr = Math.max(0.03, base * 4);
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.frequency.value = 1000; g.gain.value = 0.6;
    osc.connect(g).connect(ctx.destination);
    const at = ctx.currentTime + 0.25;
    osc.start(at); osc.stop(at + 0.12);
    const heard = await new Promise((res) => {
      const t0 = performance.now();
      const poll = setInterval(() => {
        if (ctx.currentTime > at && level() > thr) { clearInterval(poll); res(ctx.currentTime - at); }
        else if (performance.now() - t0 > 1500) { clearInterval(poll); res(null); }
      }, 3);
    });
    if (heard != null && heard > 0.01 && heard < 1.2) results.push(heard * 1000);
  }
  src.disconnect(); ctx.close();
  if (results.length < 2) return null;
  results.sort((a, b) => a - b);
  return Math.round(results[Math.floor(results.length / 2)]);
}
