// The mix runs in the HOST's browser:
//   1. Web Audio OfflineAudioContext renders the dub (takes placed on the timeline, loudness-matched, original ducked/muted).
//   2. ffmpeg.wasm muxes that audio with the original video stream (stream copy where possible) + soft subtitles.
//   3. If ffmpeg.wasm can't run (old device, blocked wasm), the premiere falls back to video + dub audio played in sync.
import { decodeArrayBuffer, encodeWav, SR } from './audio.js';
import { takePlacement, linesToVtt, clamp } from '/shared/scene.js';
import { takeUrl, mediaUrl } from './common.js';

async function fetchAB(url, what) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Could not load ${what} (${r.status})`);
  return r.arrayBuffer();
}

function rmsOf(buf, offMs, durMs) {
  const d = buf.getChannelData(0);
  const s = Math.floor((offMs / 1000) * SR);
  const e = Math.min(d.length, s + Math.floor((durMs / 1000) * SR));
  let sum = 0;
  let n = 0;
  for (let i = s; i < e; i += 2) { sum += d[i] * d[i]; n++; }
  return n ? Math.sqrt(sum / n) : 0;
}

const COMP_DELAY = 0.0069;

/** Build the audio graph and render it. Pure Web Audio: no ffmpeg involved. */
export async function renderOffline({ room, orig, stem, items, durSec }) {
  const s = room.settings;
  const Off = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const ctx = new Off(2, Math.ceil((durSec + 0.3) * SR), SR);
  const master = ctx.createGain();
  master.connect(ctx.destination);

  // Dub bus: a gentle limiter so overlapping voices never clip.
  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = -10; comp.knee.value = 8; comp.ratio.value = 6; comp.attack.value = 0.003; comp.release.value = 0.2;
  comp.connect(master);

  const spans = [];
  for (const { take, buf } of items) {
    const pl = takePlacement(take);
    if (pl.durMs < 30) continue;
    // The compressor on the voice bus has a fixed 6.9 ms lookahead delay: start voices that much earlier so they land on time.
    const when = Math.max(0, pl.whenMs / 1000 - COMP_DELAY);
    const dur = pl.durMs / 1000;
    const rms = rmsOf(buf, pl.offsetMs, pl.durMs);
    const level = rms > 0.002 ? clamp(0.1 / rms, 0.5, 5) : 1; // aim for ~-20 dBFS RMS per take
    const g = ctx.createGain();
    const fade = Math.min(0.012, dur / 4);
    g.gain.setValueAtTime(0, when);
    g.gain.linearRampToValueAtTime(level, when + fade);
    g.gain.setValueAtTime(level, Math.max(when + fade, when + dur - fade));
    g.gain.linearRampToValueAtTime(0, when + dur);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(g).connect(comp);
    src.start(when, pl.offsetMs / 1000, dur);
    spans.push([when, when + dur]);
  }

  if (orig && s.originalAudio !== 'mute') {
    const g = ctx.createGain();
    const base = s.originalLevel;
    g.gain.setValueAtTime(base, 0);
    if (s.originalAudio === 'duck') {
      spans.sort((a, b) => a[0] - b[0]);
      const merged = [];
      for (const sp of spans) {
        const last = merged[merged.length - 1];
        if (last && sp[0] - last[1] < 0.5) last[1] = Math.max(last[1], sp[1]); else merged.push([...sp]);
      }
      for (const [a, b] of merged) {
        g.gain.setValueAtTime(base, Math.max(0, a - 0.14));
        g.gain.linearRampToValueAtTime(s.duckLevel, a);
        g.gain.setValueAtTime(s.duckLevel, b);
        g.gain.linearRampToValueAtTime(base, b + 0.3);
      }
    }
    const src = ctx.createBufferSource();
    src.buffer = orig;
    src.connect(g).connect(master);
    src.start(0);
  }

  if (stem) {
    const g = ctx.createGain();
    g.gain.value = s.stemLevel;
    const src = ctx.createBufferSource();
    src.buffer = stem;
    src.connect(g).connect(master);
    src.start(0);
  }
  return ctx.startRendering();
}

// ---------- ffmpeg.wasm ----------
function loadScript(src) {
  if (document.querySelector(`script[data-src="${src}"]`)) return Promise.resolve();
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src; s.dataset.src = src;
    s.onload = res;
    s.onerror = () => rej(new Error(`Could not load ${src}`));
    document.head.appendChild(s);
  });
}
let ffPromise = null;
export function loadFFmpeg() {
  ffPromise ||= (async () => {
    await loadScript('/vendor/ffmpeg/ffmpeg.js');
    const ff = new window.FFmpegWASM.FFmpeg();
    await ff.load({ coreURL: '/vendor/ffmpeg-core/ffmpeg-core.js', wasmURL: '/vendor/ffmpeg-core/ffmpeg-core.wasm' });
    return ff;
  })();
  ffPromise.catch(() => { ffPromise = null; });
  return ffPromise;
}

function ffArgs({ ext, copyVideo, subs }) {
  const out = `out.${ext}`;
  const a = ['-y', '-i', `in.${ext}`, '-i', 'dub.wav'];
  for (const s of subs) a.push('-i', s.file);
  a.push('-map', '0:v:0', '-map', '1:a:0');
  subs.forEach((_s, i) => a.push('-map', `${i + 2}:0`));
  if (copyVideo) a.push('-c:v', 'copy');
  else if (ext === 'webm') a.push('-c:v', 'libvpx', '-b:v', '1M', '-deadline', 'realtime', '-cpu-used', '8');
  else a.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28', '-pix_fmt', 'yuv420p');
  if (ext === 'webm') a.push('-c:a', 'libopus', '-b:a', '128k'); else a.push('-c:a', 'aac', '-b:a', '192k');
  if (subs.length) {
    a.push('-c:s', ext === 'webm' ? 'webvtt' : 'mov_text');
    subs.forEach((s, i) => a.push(`-metadata:s:s:${i}`, `title=${s.label}`, `-metadata:s:s:${i}`, 'language=eng'));
  }
  a.push('-shortest');
  if (ext === 'mp4') a.push('-movflags', '+faststart');
  a.push(out);
  return { args: a, out };
}

async function muxFinal({ room, videoAB, videoName, wav, origVtt, onProgress }) {
  onProgress(0.02, 'Loading the video engine (first time ~30 MB)');
  const ff = await loadFFmpeg();
  const ext = /\.webm$/i.test(videoName) ? 'webm' : 'mp4';
  const enc = new TextEncoder();
  const written = [`in.${ext}`, 'dub.wav'];
  await ff.writeFile(`in.${ext}`, new Uint8Array(videoAB));
  await ff.writeFile('dub.wav', new Uint8Array(await wav.arrayBuffer()));
  const subs = [];
  const mode = room.settings.subtitleMode;
  if ((mode === 'script' || mode === 'both') && room.lines.some((l) => l.text.trim())) {
    await ff.writeFile('subs_script.vtt', enc.encode(linesToVtt(room.lines, room.characters)));
    written.push('subs_script.vtt');
    subs.push({ file: 'subs_script.vtt', label: 'Dub script' });
  }
  if ((mode === 'original' || mode === 'both') && origVtt) {
    await ff.writeFile('subs_orig.vtt', enc.encode(origVtt));
    written.push('subs_orig.vtt');
    subs.push({ file: 'subs_orig.vtt', label: 'Original' });
  }
  const attempts = [{ copyVideo: true, subs }];
  if (subs.length) attempts.push({ copyVideo: true, subs: [] });
  attempts.push({ copyVideo: false, subs: [] });

  const logs = [];
  const onLog = ({ message }) => { logs.push(message); if (logs.length > 30) logs.shift(); };
  ff.on('log', onLog);
  let result = null;
  for (let i = 0; i < attempts.length && !result; i++) {
    const { args, out } = ffArgs({ ext, ...attempts[i] });
    const onProg = ({ progress }) => onProgress(0.2 + 0.78 * clamp(progress, 0, 1), attempts[i].copyVideo ? 'Joining picture and voices' : 'Re-encoding the picture (slow)');
    ff.on('progress', onProg);
    try {
      onProgress(0.2, attempts[i].copyVideo ? 'Joining picture and voices' : 'Re-encoding the picture (slow)');
      const code = await ff.exec(args);
      if (code === 0) {
        const data = await ff.readFile(out);
        if (data.length > 1000) result = { blob: new Blob([data], { type: ext === 'webm' ? 'video/webm' : 'video/mp4' }), ext };
        await ff.deleteFile(out).catch(() => {});
      }
    } finally { ff.off('progress', onProg); }
  }
  ff.off('log', onLog);
  for (const f of written) await ff.deleteFile(f).catch(() => {});
  if (!result) throw new Error(`ffmpeg could not build the video. ${logs.slice(-3).join(' | ')}`);
  return result;
}

/**
 * Full mix. `upload(kind, blob, ext, onProgress)` sends results to the server.
 * Returns {hasVideo, ext}; hasVideo=false means audio-only fallback.
 */
export async function runMix({ room, code, token, upload, onProgress = () => {} }) {
  const s = room.settings;
  const durSec = room.video.durationMs / 1000;

  onProgress(0.02, 'Downloading the clip');
  const videoAB = await fetchAB(mediaUrl(code, 'video', token), 'the clip');

  let orig = null;
  if (s.originalAudio !== 'mute' && room.video.hasAudio) {
    onProgress(0.1, 'Reading the original soundtrack');
    try { orig = await decodeArrayBuffer(videoAB.slice(0)); } catch (e) { console.warn('original audio unreadable', e); }
  }
  let stem = null;
  if (room.stem) {
    try { stem = await decodeArrayBuffer(await fetchAB(mediaUrl(code, 'stem', token), 'the music track')); } catch (e) { console.warn('stem unreadable', e); }
  }

  const audible = room.takes.filter((t) => !t.muted);
  const items = [];
  for (let i = 0; i < audible.length; i++) {
    onProgress(0.16 + 0.2 * (i / audible.length), `Loading takes (${i + 1} of ${audible.length})`);
    items.push({ take: audible[i], buf: await decodeArrayBuffer(await fetchAB(takeUrl(code, audible[i].id, token), 'a take')) });
  }

  onProgress(0.38, 'Mixing the dub');
  const rendered = await renderOffline({ room, orig, stem, items, durSec });
  onProgress(0.55, 'Encoding audio');
  const wav = encodeWav([rendered.getChannelData(0), rendered.getChannelData(1)], SR);
  await upload('audio', wav, 'wav', (p) => onProgress(0.56 + 0.05 * p, 'Saving the dub audio'));

  let origVtt = null;
  if (room.subs && ['original', 'both'].includes(s.subtitleMode)) {
    try { origVtt = await (await fetch(mediaUrl(code, 'subs', token))).text(); } catch { /* optional */ }
  }

  let final = null;
  try {
    final = await muxFinal({ room, videoAB, videoName: room.video.name, wav, origVtt, onProgress: (p, st) => onProgress(0.62 + 0.28 * p, st) });
  } catch (e) {
    console.warn('Video render failed, falling back to audio-only premiere:', e);
    onProgress(0.9, 'Video engine unavailable. Using the audio-only premiere');
  }
  if (final) await upload('video', final.blob, final.ext, (p) => onProgress(0.9 + 0.09 * p, 'Saving the finished video'));
  onProgress(1, 'Done');
  return { hasVideo: !!final, ext: final?.ext || 'mp4' };
}
