// Shared by the Node server (import '../shared/scene.js') and the browser (import '/shared/scene.js').
// Pure functions only: no DOM, no Node APIs.

export const PACK_FORMAT = 'dubparty-scene@1';

export const PHASES = ['SETUP', 'SCRIPT', 'CASTING', 'RECORDING', 'REVIEW', 'MIXING', 'PREMIERE'];

/** Allowed phase transitions (see docs/STATE_MACHINE.md). Preconditions are enforced in server/rooms.js. */
export const TRANSITIONS = {
  SETUP: ['SCRIPT'],
  SCRIPT: ['SETUP', 'CASTING'],
  CASTING: ['SCRIPT', 'RECORDING'],
  RECORDING: ['CASTING', 'REVIEW'],
  REVIEW: ['RECORDING', 'SCRIPT', 'MIXING', 'PREMIERE'],
  MIXING: ['REVIEW', 'PREMIERE'],
  PREMIERE: ['REVIEW'],
};

export const CHARACTER_COLORS = ['#ffb23e', '#5fd0c8', '#ff6f7d', '#a99cff', '#9fdc7a', '#ffe066', '#6fb4ff', '#f29be0'];

export const DEFAULT_SETTINGS = {
  countdownSec: 3,
  preRollMs: 1200,
  postRollMs: 500,
  guideTrack: false,
  guideVolume: 0.25,
  subtitleMode: 'script', // none | script | original | both
  originalAudio: 'mute', // mute | duck | keep
  originalLevel: 0.6,
  duckLevel: 0.12,
  stemLevel: 0.8,
};

export const LIMITS = { maxCharacters: 12, maxLines: 300, maxTextLen: 400, maxPlayers: 8, maxNameLen: 24 };

export const uid = (prefix = '') => prefix + Date.now().toString(36).slice(-4) + Math.random().toString(36).slice(2, 8);
export const clamp = (n, a, b) => Math.min(b, Math.max(a, n));

export function fmtTime(ms) {
  ms = Math.max(0, Math.round(ms));
  const s = ms / 1000;
  const m = Math.floor(s / 60);
  return `${m}:${(s % 60).toFixed(1).padStart(4, '0')}`;
}

export function cleanName(name, max = LIMITS.maxNameLen) {
  return String(name ?? '').replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function sanitizeSettings(patch = {}, cur = DEFAULT_SETTINGS) {
  const s = { ...cur };
  const num = (k, a, b) => {
    if (patch[k] === undefined) return;
    const v = Number(patch[k]);
    if (Number.isFinite(v)) s[k] = clamp(v, a, b);
  };
  num('countdownSec', 0, 10);
  num('preRollMs', 0, 5000);
  num('postRollMs', 0, 5000);
  num('guideVolume', 0, 1);
  num('originalLevel', 0, 1);
  num('duckLevel', 0, 1);
  num('stemLevel', 0, 1);
  if (patch.guideTrack !== undefined) s.guideTrack = !!patch.guideTrack;
  if (['none', 'script', 'original', 'both'].includes(patch.subtitleMode)) s.subtitleMode = patch.subtitleMode;
  if (['mute', 'duck', 'keep'].includes(patch.originalAudio)) s.originalAudio = patch.originalAudio;
  return s;
}

/** Validate/clean characters + lines coming from a client or an imported pack. */
export function sanitizeScript(input = {}, { durationMs = 0 } = {}) {
  const characters = [];
  const ids = new Set();
  for (const c of (input.characters || []).slice(0, LIMITS.maxCharacters)) {
    const id = String(c.id || uid('c_')).slice(0, 40);
    if (ids.has(id)) continue;
    ids.add(id);
    const name = cleanName(c.name, 30) || `Character ${characters.length + 1}`;
    const color = /^#[0-9a-f]{6}$/i.test(c.color || '') ? c.color : CHARACTER_COLORS[characters.length % CHARACTER_COLORS.length];
    characters.push({ id, name, color });
  }
  const lines = [];
  const lineIds = new Set();
  const max = durationMs > 0 ? durationMs : Infinity;
  for (const l of (input.lines || []).slice(0, LIMITS.maxLines)) {
    if (!ids.has(l.characterId)) continue;
    let s = Math.round(Number(l.startMs));
    let e = Math.round(Number(l.endMs));
    if (!Number.isFinite(s) || !Number.isFinite(e)) continue;
    s = clamp(s, 0, max);
    e = clamp(e, 0, max);
    if (e - s < 100) continue;
    let id = String(l.id || uid('l_')).slice(0, 40);
    if (lineIds.has(id)) id = uid('l_');
    lineIds.add(id);
    lines.push({ id, characterId: l.characterId, text: String(l.text ?? '').slice(0, LIMITS.maxTextLen), startMs: s, endMs: e });
  }
  lines.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  lines.forEach((l, i) => (l.order = i));
  const out = { characters, lines };
  if (input.title !== undefined) out.title = cleanName(input.title, 80) || 'Untitled scene';
  return out;
}

/** Script pack (JSON) export. */
export function toPack(room) {
  return {
    format: PACK_FORMAT,
    title: room.title || 'Untitled scene',
    video: { name: room.video?.name || '', durationMs: room.video?.durationMs || 0 },
    characters: room.characters.map(({ id, name, color }) => ({ id, name, color })),
    lines: room.lines.map(({ id, characterId, text, startMs, endMs }) => ({ id, characterId, text, startMs, endMs })),
  };
}

/** Parse a script pack. Accepts `characterId` or `character` (name or id) on lines. */
export function parsePack(json) {
  const o = typeof json === 'string' ? JSON.parse(json) : json;
  if (!o || o.format !== PACK_FORMAT) throw new Error(`Not a DubParty scene pack (expected format "${PACK_FORMAT}")`);
  const characters = (o.characters || []).map((c, i) => ({ id: String(c.id ?? c.name ?? `c${i}`), name: c.name, color: c.color }));
  const byName = new Map(characters.map((c) => [c.name, c.id]));
  const lines = (o.lines || []).map((l) => ({
    ...l,
    characterId: l.characterId ?? byName.get(l.character) ?? l.character,
  }));
  return { title: o.title, video: o.video || {}, characters, lines };
}

const pad = (n, w = 2) => String(n).padStart(w, '0');
export function vttTime(ms) {
  ms = Math.max(0, Math.round(ms));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(ms % 1000, 3)}`;
}

/** WebVTT subtitles built from the script. */
export function linesToVtt(lines, characters, { speakerLabels = false } = {}) {
  const byId = new Map(characters.map((c) => [c.id, c]));
  let out = 'WEBVTT\n\n';
  [...lines]
    .sort((a, b) => a.startMs - b.startMs)
    .forEach((l, i) => {
      if (!String(l.text).trim()) return;
      const c = byId.get(l.characterId);
      const text = (speakerLabels && c ? `${c.name}: ` : '') + String(l.text).replace(/-->/g, '->').replace(/\n{2,}/g, '\n');
      out += `${i + 1}\n${vttTime(l.startMs)} --> ${vttTime(l.endMs)}\n${text}\n\n`;
    });
  return out;
}

/** Convert SRT text to WebVTT (WebVTT passes through unchanged). */
export function srtToVtt(text) {
  const body = String(text).replace(/^\uFEFF/, '').replace(/\r/g, '').replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  return /^WEBVTT/.test(body) ? body : `WEBVTT\n\n${body}`;
}

/**
 * Where a take lands on the video timeline.
 * take.recStartMs = video time that sample 0 of the recording corresponds to.
 * Returns the video-time `whenMs`, the offset into the take to start from and the duration to play.
 */
export function takePlacement(take) {
  const trimStart = take.trimStartMs || 0;
  const trimEnd = take.trimEndMs ?? take.durationMs;
  let whenMs = take.recStartMs + trimStart + (take.nudgeMs || 0) - (take.latencyMs || 0);
  let offsetMs = trimStart;
  let durMs = trimEnd - trimStart;
  if (whenMs < 0) {
    offsetMs += -whenMs;
    durMs -= -whenMs;
    whenMs = 0;
  }
  return { whenMs, offsetMs, durMs: Math.max(0, durMs) };
}

/** "Player credits": who voiced which character (only characters that actually have audible takes). */
export function creditsFor(room) {
  return room.characters
    .map((c) => {
      const lineIds = new Set(room.lines.filter((l) => l.characterId === c.id).map((l) => l.id));
      const names = [];
      for (const t of room.takes) {
        if (!lineIds.has(t.lineId) || t.muted) continue;
        const p = room.players.find((p) => p.id === t.playerId);
        if (p && !names.includes(p.name)) names.push(p.name);
      }
      return { characterId: c.id, character: c.name, color: c.color, voicedBy: names };
    })
    .filter((c) => c.voicedBy.length);
}
