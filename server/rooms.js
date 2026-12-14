import crypto from 'node:crypto';
import {
  TRANSITIONS, DEFAULT_SETTINGS, LIMITS, sanitizeScript, sanitizeSettings, cleanName, uid, clamp, creditsFor,
} from '../shared/scene.js';

export class UserError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.userMessage = true;
    this.status = status;
  }
}

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I or O
const token = (n = 18) => crypto.randomBytes(n).toString('base64url');
const DAY = 24 * 3600 * 1000;

export const keys = {
  room: (c) => `rooms/${c}/room.json`,
  take: (c, id) => `rooms/${c}/takes/${id}.wav`,
  asset: (c, kind, ext) => `rooms/${c}/${kind}.${ext}`,
  finalVideo: (c, ext) => `rooms/${c}/final.${ext}`,
  dub: (c) => `rooms/${c}/dub.wav`,
  prefix: (c) => `rooms/${c}/`,
};

export function safeEq(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

export function createRoomManager({ storage, config, onExpire = () => {} }) {
  const cache = new Map(); // code -> room
  const expiry = new Map(); // code -> expiresAt
  const timers = new Map(); // code -> save timer
  const ttlMs = config.roomTtlHours * 3600 * 1000;

  // ---------- persistence ----------
  async function init() {
    for (const k of await storage.list('rooms/')) {
      const m = /^rooms\/([A-Z]{4})\/room\.json$/.exec(k);
      if (!m) continue;
      const buf = await storage.read(k);
      if (!buf) continue;
      try { expiry.set(m[1], JSON.parse(buf.toString()).expiresAt || 0); } catch { /* skip corrupt */ }
    }
  }

  async function get(code) {
    code = String(code || '').toUpperCase();
    if (!/^[A-Z]{4}$/.test(code)) return null;
    if (cache.has(code)) return cache.get(code);
    const buf = await storage.read(keys.room(code));
    if (!buf) return null;
    const room = JSON.parse(buf.toString());
    if (room.expiresAt && room.expiresAt < Date.now()) { await remove(code); return null; }
    room.players.forEach((p) => { p.connected = false; });
    cache.set(code, room);
    return room;
  }

  async function persist(room) {
    timers.delete(room.code);
    if (!cache.has(room.code)) return;
    await storage.put(keys.room(room.code), JSON.stringify(room), { contentType: 'application/json' });
    expiry.set(room.code, room.expiresAt);
  }

  function save(room) {
    clearTimeout(timers.get(room.code));
    timers.set(room.code, setTimeout(() => persist(room).catch((e) => console.error('save failed', e)), 250));
  }

  async function flush() {
    for (const [code, t] of [...timers]) {
      clearTimeout(t);
      const room = cache.get(code);
      if (room) await persist(room);
    }
  }

  function touch(room) {
    const now = Date.now();
    room.updatedAt = now;
    room.expiresAt = Math.max(room.expiresAt, now + ttlMs);
    expiry.set(room.code, room.expiresAt);
  }

  async function remove(code) {
    clearTimeout(timers.get(code));
    timers.delete(code);
    cache.delete(code);
    expiry.delete(code);
    await storage.delPrefix(keys.prefix(code));
  }

  async function sweep() {
    const now = Date.now();
    for (const [code, exp] of [...expiry]) {
      if (exp && exp < now) {
        await remove(code).catch((e) => console.error('expire failed', e));
        onExpire(code);
      }
    }
    for (const [code, room] of [...cache]) {
      if (now - room.updatedAt > 6 * 3600 * 1000 && !room.players.some((p) => p.connected)) { await persist(room).catch(() => {}); cache.delete(code); }
    }
  }

  // ---------- creation ----------
  async function newCode() {
    for (let i = 0; i < 50; i++) {
      let c = '';
      for (let j = 0; j < 4; j++) c += ALPHABET[crypto.randomInt(ALPHABET.length)];
      if (!cache.has(c) && !expiry.has(c) && !(await storage.head(keys.room(c)))) return c;
    }
    throw new UserError('Could not allocate a room code, try again', 503);
  }

  async function create() {
    const code = await newCode();
    const now = Date.now();
    const room = {
      code, createdAt: now, updatedAt: now, expiresAt: now + ttlMs,
      hostToken: token(), shareKey: token(9),
      phase: 'SETUP', title: 'Untitled scene',
      settings: { ...DEFAULT_SETTINGS },
      video: null, stem: null, subs: null,
      characters: [], lines: [], players: [], takes: [],
      live: { active: false, at: 0 },
      mix: { status: 'idle', progress: 0, stage: '', error: null, version: 0, final: null, credits: [], mixedAt: 0, settings: null },
      mixStale: false,
      premiere: { state: 'idle', pos: 0, at: 0, seq: 0 },
    };
    cache.set(code, room);
    await persist(room);
    return room;
  }

  // ---------- snapshots (what clients may see) ----------
  function snapshot(room, forHost = false) {
    const strip = (a) => (a ? Object.fromEntries(Object.entries(a).filter(([k]) => k !== 'key')) : null);
    return {
      code: room.code, phase: room.phase, title: room.title,
      createdAt: room.createdAt, expiresAt: room.expiresAt, serverTime: Date.now(),
      settings: room.settings,
      video: strip(room.video), stem: strip(room.stem), subs: strip(room.subs),
      characters: room.characters, lines: room.lines,
      players: room.players.map((p) => ({
        id: p.id, name: p.name, connected: p.connected, isHost: !!p.isHost, latencyMs: p.latencyMs || 0,
        ...(forHost ? { token: p.token } : {}),
      })),
      takes: room.takes, live: room.live,
      mix: room.mix, mixStale: !!room.mixStale, premiere: room.premiere,
      ...(forHost ? { shareKey: room.shareKey } : {}),
    };
  }

  const markStale = (room) => { if (room.mix.status === 'done') room.mixStale = true; };
  const getChar = (room, id) => room.characters.find((c) => c.id === id);
  const getPlayer = (room, id) => room.players.find((p) => p.id === id);

  // ---------- state machine ----------
  function setPhase(room, to) {
    const from = room.phase;
    if (from === to) return;
    if (!TRANSITIONS[from]?.includes(to)) throw new UserError(`Can't go from ${from} to ${to}`);
    if (from === 'SETUP' && to === 'SCRIPT' && !room.video?.ready) throw new UserError('Upload a clip first');
    if (to === 'CASTING' && (!room.characters.length || !room.lines.length)) throw new UserError('Add at least one character and one line first');
    if (to === 'MIXING') {
      if (!room.takes.some((t) => !t.muted)) throw new UserError('Record or unmute at least one take first');
      room.mix = { ...room.mix, status: 'running', progress: 0, stage: 'Starting', error: null };
    }
    if (to === 'PREMIERE') {
      if (room.mix.status !== 'done' || room.mixStale) throw new UserError('Mix the dub first');
      room.premiere = { state: 'idle', pos: 0, at: 0, seq: room.premiere.seq + 1 };
    }
    if (from === 'MIXING' && room.mix.status === 'running') room.mix.status = 'idle';
    if (from === 'RECORDING') room.live = { active: false, at: 0 };
    room.phase = to;
  }

  // ---------- settings & script ----------
  function updateSettings(room, patch) {
    room.settings = sanitizeSettings(patch, room.settings);
    markStale(room);
  }

  function setScript(room, input) {
    if (!['SCRIPT', 'CASTING', 'RECORDING', 'REVIEW'].includes(room.phase)) throw new UserError('The script is locked right now');
    const clean = sanitizeScript(input, { durationMs: room.video?.durationMs || 0 });
    const claims = new Map(room.characters.map((c) => [c.id, c.playerId]));
    room.characters = clean.characters.map((c) => ({ ...c, playerId: claims.get(c.id) || null }));
    room.lines = clean.lines;
    if (clean.title) room.title = clean.title;
    const live = new Set(room.lines.map((l) => l.id));
    for (const t of room.takes.filter((t) => !live.has(t.lineId))) storage.del(keys.take(room.code, t.id)).catch(() => {});
    room.takes = room.takes.filter((t) => live.has(t.lineId));
    markStale(room);
  }

  function setVideoMeta(room, { durationMs, hasAudio, peaks }) {
    if (!room.video) throw new UserError('No clip uploaded yet');
    durationMs = Math.round(Number(durationMs));
    if (!(durationMs >= 500 && durationMs <= 3600000)) throw new UserError('Clip length looks wrong');
    room.video.durationMs = durationMs;
    room.video.hasAudio = !!hasAudio;
    room.video.peaks = Array.isArray(peaks) ? peaks.slice(0, 2000).map((n) => clamp(Math.round(Number(n) || 0), 0, 100)) : [];
    room.video.ready = true;
    if (room.phase === 'SETUP') room.phase = 'SCRIPT';
    markStale(room);
  }

  // ---------- players & casting ----------
  function addPlayer(room, { name, isHost = false }) {
    name = cleanName(name);
    if (!name) throw new UserError('Please enter a name');
    if (!isHost && room.players.filter((p) => !p.isHost).length >= LIMITS.maxPlayers) throw new UserError('This room is full (8 players)');
    if (room.players.some((p) => p.name.toLowerCase() === name.toLowerCase())) throw new UserError('That name is already taken in this room');
    const p = { id: uid('p_'), name, token: token(12), connected: false, isHost, latencyMs: 0 };
    room.players.push(p);
    return p;
  }

  function ensureHostPlayer(room) {
    return room.players.find((p) => p.isHost) || addPlayer(room, { name: 'Host', isHost: true });
  }

  function claim(room, playerId, characterId) {
    if (!['CASTING', 'RECORDING'].includes(room.phase)) throw new UserError('Casting is closed right now');
    const c = getChar(room, characterId);
    if (!c) throw new UserError('Character not found');
    if (c.playerId && c.playerId !== playerId) throw new UserError(`${getPlayer(room, c.playerId)?.name || 'Someone'} already has ${c.name}`);
    c.playerId = playerId;
  }

  function release(room, playerId, characterId) {
    const c = getChar(room, characterId);
    if (c && c.playerId === playerId) c.playerId = null;
  }

  function assign(room, characterId, ref) {
    const c = getChar(room, characterId);
    if (!c) throw new UserError('Character not found');
    if (!ref) { c.playerId = null; return; }
    c.playerId = ref === 'host' ? ensureHostPlayer(room).id : (getPlayer(room, ref) || (() => { throw new UserError('Player not found'); })()).id;
  }

  // ---------- takes ----------
  function checkTakeOwner(room, player, lineId) {
    if (!['RECORDING', 'REVIEW'].includes(room.phase)) throw new UserError('Recording is closed right now');
    const line = room.lines.find((l) => l.id === lineId);
    if (!line) throw new UserError('That line no longer exists');
    const ch = getChar(room, line.characterId);
    if (!ch || ch.playerId !== player.id) throw new UserError('That line belongs to someone else');
    return line;
  }

  function registerTake(room, { id, line, player, durationMs, recStartMs, latencyMs, trimStartMs, trimEndMs, nudgeMs, size }) {
    durationMs = clamp(Math.round(Number(durationMs) || 0), 100, 20 * 60 * 1000);
    const prev = room.takes.find((t) => t.lineId === line.id);
    let ts = clamp(Math.round(Number(trimStartMs) || 0), 0, durationMs);
    let te = clamp(Math.round(Number.isFinite(Number(trimEndMs)) && trimEndMs !== '' && trimEndMs != null ? Number(trimEndMs) : durationMs), 0, durationMs);
    if (te - ts < 50) { ts = 0; te = durationMs; }
    const take = {
      id, lineId: line.id, playerId: player.id, version: (prev?.version || 0) + 1,
      durationMs, recStartMs: Math.round(Number(recStartMs) || 0),
      latencyMs: clamp(Math.round(Number(latencyMs) || 0), 0, 1500),
      trimStartMs: ts, trimEndMs: te, nudgeMs: clamp(Math.round(Number(nudgeMs) || 0), -1000, 1000),
      muted: false, redo: false, size: size || 0, createdAt: Date.now(),
    };
    room.takes = room.takes.filter((t) => t.lineId !== line.id);
    room.takes.push(take);
    if (prev) storage.del(keys.take(room.code, prev.id)).catch(() => {});
    markStale(room);
    return take;
  }

  function updateTake(room, takeId, patch, actor) {
    const t = room.takes.find((x) => x.id === takeId);
    if (!t) throw new UserError('Take not found', 404);
    const isHost = actor.role === 'host';
    if (!isHost && t.playerId !== actor.playerId) throw new UserError('Not your take', 403);
    if (!isHost && !['RECORDING', 'REVIEW'].includes(room.phase)) throw new UserError('Recording is closed right now');
    if (room.phase === 'MIXING') throw new UserError('The mix is running');
    let ts = patch.trimStartMs !== undefined ? clamp(Math.round(Number(patch.trimStartMs) || 0), 0, t.durationMs) : t.trimStartMs;
    let te = patch.trimEndMs !== undefined ? clamp(Math.round(Number(patch.trimEndMs) || 0), 0, t.durationMs) : t.trimEndMs;
    if (te - ts >= 50) { t.trimStartMs = ts; t.trimEndMs = te; }
    if (patch.nudgeMs !== undefined) t.nudgeMs = clamp(Math.round(Number(patch.nudgeMs) || 0), -1000, 1000);
    if (isHost) {
      if (patch.muted !== undefined) t.muted = !!patch.muted;
      if (patch.redo !== undefined) t.redo = !!patch.redo;
    }
    markStale(room);
  }

  function deleteTake(room, takeId, actor) {
    const t = room.takes.find((x) => x.id === takeId);
    if (!t) return;
    if (actor.role !== 'host' && t.playerId !== actor.playerId) throw new UserError('Not your take', 403);
    room.takes = room.takes.filter((x) => x.id !== takeId);
    storage.del(keys.take(room.code, takeId)).catch(() => {});
    markStale(room);
  }

  // ---------- live table read ----------
  function startLive(room) {
    if (room.phase !== 'RECORDING') throw new UserError('Table reads happen in the recording phase');
    room.live = { active: true, at: Date.now() + 5000 };
  }
  const stopLive = (room) => { room.live = { active: false, at: 0 }; };

  // ---------- mixing ----------
  function mixProgress(room, { progress, stage }) {
    if (room.phase !== 'MIXING') return;
    room.mix.progress = clamp(Number(progress) || 0, 0, 1);
    room.mix.stage = String(stage || '').slice(0, 80);
  }

  async function mixDone(room, { hasVideo, ext }) {
    if (room.phase !== 'MIXING') throw new UserError('No mix is running');
    ext = ext === 'webm' ? 'webm' : 'mp4';
    if (!(await storage.head(keys.dub(room.code)))) throw new UserError('The mixed audio was not uploaded');
    if (hasVideo && !(await storage.head(keys.finalVideo(room.code, ext)))) throw new UserError('The mixed video was not uploaded');
    room.mix = {
      ...room.mix, status: 'done', progress: 1, stage: 'Done', error: null, version: room.mix.version + 1,
      final: { hasVideo: !!hasVideo, hasAudio: true, ext }, credits: creditsFor(room), mixedAt: Date.now(), settings: { ...room.settings },
    };
    room.mixStale = false;
    room.phase = 'PREMIERE';
    room.premiere = { state: 'idle', pos: 0, at: 0, seq: room.premiere.seq + 1 };
  }

  function mixFail(room, { error }) {
    if (room.phase !== 'MIXING') return;
    room.mix.status = 'error';
    room.mix.error = String(error || 'The mix failed').slice(0, 300);
    room.phase = 'REVIEW';
  }

  // ---------- premiere (synchronised playback) ----------
  function premiereCmd(room, { action, pos }) {
    if (room.phase !== 'PREMIERE') throw new UserError('Not in the premiere');
    const dur = (room.video?.durationMs || 0) / 1000;
    pos = clamp(Number(pos) || 0, 0, dur || 1e6);
    const now = Date.now();
    const cur = room.premiere;
    let next;
    if (action === 'play') next = { state: 'playing', pos, at: now + 2000 };
    else if (action === 'replay') next = { state: 'playing', pos: 0, at: now + 2000 };
    else if (action === 'pause') next = { state: 'paused', pos, at: now };
    else if (action === 'seek') next = cur.state === 'playing' ? { state: 'playing', pos, at: now + 1500 } : { state: 'paused', pos, at: now };
    else throw new UserError('Unknown premiere command');
    room.premiere = { ...next, seq: cur.seq + 1 };
  }

  function extend(room) {
    room.expiresAt = Math.min(room.expiresAt + ttlMs, Date.now() + 30 * DAY);
  }

  return {
    init, get, create, save, flush, touch, remove, sweep, snapshot,
    setPhase, updateSettings, setScript, setVideoMeta,
    addPlayer, ensureHostPlayer, claim, release, assign,
    checkTakeOwner, registerTake, updateTake, deleteTake,
    startLive, stopLive, mixProgress, mixDone, mixFail, premiereCmd, extend,
    markStale,
  };
}
