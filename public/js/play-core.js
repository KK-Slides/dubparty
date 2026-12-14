// State and helpers shared by the player screens (booth, recording, table read).
import { toast, store, upload, retry, idb, emit } from './common.js';
import { SR, encodeWav, openMic } from './audio.js';
import { ClipPreview, primeTakeSamples } from './playback.js';

export const P = {
  ctx: null, S: null, you: null, token: '', code: '', asHost: false,
  ui: { busy: false, screen: null, mode: null },
  mic: { stream: null, timer: 0, tested: false },
  rec: null, prem: null,
  render: () => {},
};

/** One persistent <video>: it is moved between screens so it never reloads. */
export const video = document.createElement('video');
video.playsInline = true;
video.muted = true;
video.preload = 'auto';
video.className = 'clip';
video.disablePictureInPicture = true;
video.setAttribute('aria-label', 'Scene clip');
export const preview = new ClipPreview(video);

export const me = () => P.S.players.find((p) => p.id === P.you.id);
export const myChars = () => P.S.characters.filter((c) => c.playerId === P.you.id);
export const myLines = () => {
  const ids = new Set(myChars().map((c) => c.id));
  return P.S.lines.filter((l) => ids.has(l.characterId));
};
export const takeFor = (lineId) => P.S.takes.find((t) => t.lineId === lineId);
export const send = (event, payload = {}) => emit(P.ctx.socket, event, payload);
export const act = (fn) => async (...a) => {
  try { return await fn(...a); } catch (e) { console.error(e); toast(e.message || 'Something went wrong', 'err', 6000); }
};
export function mountClip() {
  const slot = document.querySelector('.clip-slot');
  if (slot && video.parentNode !== slot) slot.appendChild(video);
}

// ---------------------------------------------------------------- microphone
export async function getMic() {
  clearTimeout(P.mic.timer);
  const live = P.mic.stream && P.mic.stream.getTracks().every((t) => t.readyState === 'live');
  if (live) return P.mic.stream;
  P.mic.stream = await openMic(store.get('dp_micopts', { echoCancellation: true, noiseSuppression: true, autoGainControl: false }));
  return P.mic.stream;
}
export function releaseMicSoon(ms = 90000) {
  clearTimeout(P.mic.timer);
  P.mic.timer = setTimeout(resetMic, ms);
}
export function resetMic() {
  P.mic.stream?.getTracks().forEach((t) => t.stop());
  P.mic.stream = null;
}

// ---------------------------------------------------------------- takes
const pendingKey = (lineId) => `take:${P.code}:${lineId}`;

async function uploadPending(key, q, wav) {
  const res = await retry(() => upload(`/api/rooms/${P.code}/takes?${q}`, wav, { method: 'POST', token: P.token, contentType: 'audio/wav' }));
  await idb.del(key);
  return res;
}

/**
 * Save a take: a copy goes to IndexedDB first (so nothing is lost if the tab dies or the network drops),
 * then it uploads with retries. d = {samples, durationMs, recStartMs, latencyMs, trimStartMs, trimEndMs, nudgeMs}
 */
export async function submitTake(line, d) {
  const wav = encodeWav([d.samples], SR);
  const q = new URLSearchParams({
    lineId: line.id, durationMs: Math.round(d.durationMs), recStartMs: Math.round(d.recStartMs), latencyMs: Math.round(d.latencyMs || 0),
    trimStartMs: Math.round(d.trimStartMs), trimEndMs: Math.round(d.trimEndMs), nudgeMs: Math.round(d.nudgeMs || 0),
  }).toString();
  const key = pendingKey(line.id);
  await idb.set(key, { wav, q, at: Date.now() });
  const res = await uploadPending(key, q, wav);
  primeTakeSamples(res.take.id, d.samples);
  return res.take;
}

/** Re-send takes that were saved locally but never uploaded (offline, reload, closed tab). */
export async function flushPending() {
  for (const key of await idb.keys(`take:${P.code}:`)) {
    const v = await idb.get(key);
    if (!v) continue;
    if (Date.now() - v.at > 72 * 3600e3) { await idb.del(key); continue; }
    try {
      await uploadPending(key, v.q, v.wav);
      toast('Uploaded a take that was waiting on this device', 'ok');
    } catch (e) {
      if (/belongs|no longer|closed|someone else/i.test(e.message)) await idb.del(key);
    }
  }
}
