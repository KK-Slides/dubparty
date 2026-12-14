import express from 'express';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { UserError, keys, safeEq } from './rooms.js';
import { sanitizeScript, linesToVtt, uid } from '../shared/scene.js';

const MB = 1024 * 1024;

export function createApi({ rooms, storage, config, emitState }) {
  const r = express.Router();
  const samplesDir = path.join(config.root, 'samples');

  const wrap = (fn) => (req, res) =>
    Promise.resolve(fn(req, res)).catch((e) => {
      if (e.userMessage) return res.status(e.status || 400).json({ ok: false, error: e.message });
      console.error(e);
      res.status(500).json({ ok: false, error: 'Server error' });
    });

  /** Token rules: host token => host, player token => player, share key => viewer. */
  async function authed(req, allowed) {
    const room = await rooms.get(req.params.code);
    if (!room) throw new UserError('Room not found', 404);
    const tok = req.get('x-token') || req.query.t || '';
    let role = null;
    let player = null;
    if (tok && safeEq(tok, room.hostToken)) role = 'host';
    else if (tok) {
      player = room.players.find((p) => safeEq(p.token, tok)) || null;
      if (player) role = 'player';
    }
    if (!role && req.query.k && safeEq(req.query.k, room.shareKey)) role = 'viewer';
    if (!role || !allowed.includes(role)) throw new UserError('Not allowed', 403);
    return { room, role, player };
  }

  /** Stream a request body into storage with a size cap. */
  async function storeUpload(req, key, { maxBytes, contentType }) {
    let n = 0;
    const limiter = new Transform({
      transform(chunk, _enc, cb) {
        n += chunk.length;
        if (n > maxBytes) return cb(new UserError(`File too large (max ${Math.round(maxBytes / MB)} MB)`, 413));
        cb(null, chunk);
      },
    });
    req.on('aborted', () => limiter.destroy(new Error('Upload aborted')));
    req.on('error', (e) => limiter.destroy(e));
    return storage.put(key, req.pipe(limiter), { contentType });
  }

  /** Serve a stored object, with HTTP Range support (needed for <video> seeking). */
  async function serve(req, res, key, { filename, cache = 'private, max-age=3600' } = {}) {
    const head = await storage.head(key);
    if (!head) throw new UserError('Not found', 404);
    const size = head.size;
    let range = null;
    let status = 200;
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2])) {
      const start = m[1] === '' ? Math.max(0, size - Number(m[2])) : Number(m[1]);
      const end = m[1] === '' || m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
      if (start >= size || end < start) { res.status(416).set('Content-Range', `bytes */${size}`).end(); return; }
      range = { start, end };
      status = 206;
    }
    const obj = await storage.get(key, range);
    if (!obj) throw new UserError('Not found', 404);
    res.status(status).set({
      'Content-Type': head.contentType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': cache,
      'Content-Length': range ? range.end - range.start + 1 : size,
    });
    if (range) res.set('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
    if (filename) res.set('Content-Disposition', `attachment; filename="${filename.replace(/[^\w.\- ]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
    obj.stream.on('error', () => res.destroy());
    res.on('close', () => obj.stream.destroy?.());
    obj.stream.pipe(res);
  }

  // ---------- samples ----------
  async function listSamples() {
    let dirs = [];
    try { dirs = (await fsp.readdir(samplesDir, { withFileTypes: true })).filter((d) => d.isDirectory()); } catch { return []; }
    const out = [];
    for (const d of dirs) {
      try {
        const pack = JSON.parse(await fsp.readFile(path.join(samplesDir, d.name, 'scene.json'), 'utf8'));
        await fsp.access(path.join(samplesDir, d.name, pack.video?.file || 'video.mp4'));
        out.push({
          id: d.name, title: pack.title, description: pack.description || '', durationMs: pack.video?.durationMs || 0,
          characters: (pack.characters || []).map((c) => ({ name: c.name, color: c.color })), lineCount: (pack.lines || []).length,
          credit: pack.credit || '',
        });
      } catch { /* not a scene folder */ }
    }
    return out.sort((a, b) => a.title.localeCompare(b.title));
  }

  r.get('/samples', wrap(async (_req, res) => res.json({ ok: true, samples: await listSamples(), maxVideoMb: config.maxVideoMb, ttlHours: config.roomTtlHours })));

  // ---------- create room ----------
  const hits = new Map();
  function rateLimited(ip) {
    const now = Date.now();
    const recent = (hits.get(ip) || []).filter((t) => now - t < 3600e3);
    recent.push(now);
    hits.set(ip, recent);
    return recent.length > 30;
  }

  r.post('/rooms', express.json({ limit: '10kb' }), wrap(async (req, res) => {
    if (rateLimited(req.ip)) throw new UserError('Too many rooms created from this address. Try again later.', 429);
    const room = await rooms.create();
    const sampleId = req.body?.sample ? String(req.body.sample).replace(/[^\w-]/g, '') : '';
    if (sampleId) {
      const dir = path.join(samplesDir, sampleId);
      let pack;
      try { pack = JSON.parse(await fsp.readFile(path.join(dir, 'scene.json'), 'utf8')); } catch { throw new UserError('Sample scene not found', 404); }
      const file = pack.video?.file || 'video.mp4';
      const ext = path.extname(file).slice(1).toLowerCase() || 'mp4';
      const key = keys.asset(room.code, 'video', ext);
      const { size } = await storage.put(key, fs.createReadStream(path.join(dir, file)));
      room.video = { name: file, key, ext, size, durationMs: pack.video?.durationMs || 0, hasAudio: true, peaks: [], ready: false, sample: sampleId };
      const clean = sanitizeScript(pack, { durationMs: pack.video?.durationMs || 0 });
      room.characters = clean.characters.map((c) => ({ ...c, playerId: null }));
      room.lines = clean.lines;
      room.title = pack.title || room.title;
    }
    rooms.touch(room);
    await rooms.flush();
    res.json({ ok: true, code: room.code, hostToken: room.hostToken, shareKey: room.shareKey });
  }));

  // ---------- host asset uploads: video / stem (music+sfx) / original subtitles ----------
  r.put('/rooms/:code/asset/:kind', wrap(async (req, res) => {
    const { room } = await authed(req, ['host']);
    const kind = req.params.kind;
    const allowed = { video: ['mp4', 'm4v', 'mov', 'webm'], stem: ['mp3', 'm4a', 'wav', 'ogg', 'aac', 'webm'], subs: ['vtt'] }[kind];
    if (!allowed) throw new UserError('Unknown asset type');
    const name = String(req.query.name || kind).slice(0, 120);
    const ext = path.extname(name).slice(1).toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!allowed.includes(ext)) throw new UserError(`Unsupported file type ".${ext || '?'}". Use: ${allowed.join(', ')}`);
    const maxBytes = (kind === 'video' ? config.maxVideoMb : kind === 'stem' ? 60 : 2) * MB;
    const key = keys.asset(room.code, kind, ext);
    const old = room[kind];
    if (old && old.key !== key) await storage.del(old.key).catch(() => {});
    const { size } = await storeUpload(req, key, { maxBytes });
    room[kind] = kind === 'video'
      ? { name, key, ext, size, durationMs: 0, hasAudio: true, peaks: [], ready: false }
      : { name, key, ext, size };
    rooms.markStale(room);
    rooms.touch(room);
    rooms.save(room);
    emitState(room.code);
    res.json({ ok: true });
  }));

  r.delete('/rooms/:code/asset/:kind', wrap(async (req, res) => {
    const { room } = await authed(req, ['host']);
    const kind = req.params.kind;
    if (!['stem', 'subs'].includes(kind)) throw new UserError('Only music/effects and subtitles can be removed');
    if (room[kind]) await storage.del(room[kind].key).catch(() => {});
    room[kind] = null;
    rooms.markStale(room);
    rooms.save(room);
    emitState(room.code);
    res.json({ ok: true });
  }));

  // ---------- takes ----------
  r.post('/rooms/:code/takes', wrap(async (req, res) => {
    const { room, player } = await authed(req, ['player']);
    const q = req.query;
    const line = rooms.checkTakeOwner(room, player, String(q.lineId || ''));
    const id = uid('t_');
    const { size } = await storeUpload(req, keys.take(room.code, id), { maxBytes: 25 * MB, contentType: 'audio/wav' });
    const take = rooms.registerTake(room, {
      id, line, player, size,
      durationMs: q.durationMs, recStartMs: q.recStartMs, latencyMs: q.latencyMs,
      trimStartMs: q.trimStartMs, trimEndMs: q.trimEndMs, nudgeMs: q.nudgeMs,
    });
    rooms.touch(room);
    rooms.save(room);
    emitState(room.code);
    res.json({ ok: true, take });
  }));

  r.get('/rooms/:code/takes/:takeId', wrap(async (req, res) => {
    const { room } = await authed(req, ['host', 'player']);
    const take = room.takes.find((t) => t.id === req.params.takeId);
    if (!take) throw new UserError('Take not found', 404);
    await serve(req, res, keys.take(room.code, take.id), { cache: 'private, max-age=86400, immutable' });
  }));

  // ---------- final mix (uploaded by the host's browser after mixing) ----------
  r.put('/rooms/:code/final/:kind', wrap(async (req, res) => {
    const { room } = await authed(req, ['host']);
    if (room.phase !== 'MIXING') throw new UserError('No mix is running');
    if (req.params.kind === 'audio') {
      await storeUpload(req, keys.dub(room.code), { maxBytes: 300 * MB, contentType: 'audio/wav' });
    } else if (req.params.kind === 'video') {
      const ext = req.query.ext === 'webm' ? 'webm' : 'mp4';
      for (const other of ['mp4', 'webm']) if (other !== ext) await storage.del(keys.finalVideo(room.code, other)).catch(() => {});
      await storeUpload(req, keys.finalVideo(room.code, ext), { maxBytes: (config.maxVideoMb + 100) * MB });
    } else throw new UserError('Unknown final kind');
    res.json({ ok: true });
  }));

  // ---------- media (tokens in the query string so <video>/<audio> can load them) ----------
  r.get('/rooms/:code/media/:kind', wrap(async (req, res) => {
    const kind = req.params.kind;
    const { room, role } = await authed(req, ['host', 'player', 'viewer']);
    // Rewatch viewers get the finished dub only. Exception: when the video engine was unavailable the dub is
    // "original clip + dub audio", so they need the clip too.
    if (role === 'viewer') {
      const ok = ['final', 'dub', 'subs'].includes(kind) || (kind === 'video' && room.mix.final && !room.mix.final.hasVideo);
      if (!ok) throw new UserError('Not allowed', 403);
    }
    let key = null;
    if (kind === 'video') key = room.video?.key;
    else if (kind === 'stem') key = room.stem?.key;
    else if (kind === 'subs') key = room.subs?.key;
    else if (kind === 'final') key = room.mix.final?.hasVideo ? keys.finalVideo(room.code, room.mix.final.ext) : null;
    else if (kind === 'dub') key = room.mix.final?.hasAudio ? keys.dub(room.code) : null;
    if (!key) throw new UserError('Not found', 404);
    await serve(req, res, key);
  }));

  /** Subtitles as WebVTT. mode=script (generated from the script) or mode=original (uploaded file). */
  r.get('/rooms/:code/subs.vtt', wrap(async (req, res) => {
    const { room } = await authed(req, ['host', 'player', 'viewer']);
    if (req.query.mode === 'original') {
      if (!room.subs) throw new UserError('No subtitles', 404);
      return serve(req, res, room.subs.key, { cache: 'private, max-age=60' });
    }
    res.type('text/vtt').set('Cache-Control', 'private, no-cache').send(linesToVtt(room.lines, room.characters, { speakerLabels: req.query.labels === '1' }));
  }));

  /** Everything the rewatch page needs. */
  r.get('/rooms/:code/watch', wrap(async (req, res) => {
    const { room } = await authed(req, ['host', 'player', 'viewer']);
    if (room.mix.status !== 'done') throw new UserError('This dub has not been mixed yet', 404);
    res.json({
      ok: true, title: room.title, credits: room.mix.credits, final: room.mix.final, version: room.mix.version,
      subtitleMode: room.mix.settings?.subtitleMode || 'none', hasOriginalSubs: !!room.subs,
      durationMs: room.video?.durationMs || 0, expiresAt: room.expiresAt,
    });
  }));

  r.get('/rooms/:code/download', wrap(async (req, res) => {
    const { room } = await authed(req, ['host', 'player', 'viewer']);
    const f = room.mix.final;
    if (!f) throw new UserError('Nothing to download yet', 404);
    const base = (room.title || 'dub').replace(/[^\w\- ]+/g, '').trim() || 'dub';
    if (f.hasVideo) await serve(req, res, keys.finalVideo(room.code, f.ext), { filename: `${base} (dub).${f.ext}`, cache: 'private, no-cache' });
    else await serve(req, res, keys.dub(room.code), { filename: `${base} (dub audio).wav`, cache: 'private, no-cache' });
  }));

  r.use((_req, res) => res.status(404).json({ ok: false, error: 'Not found' }));
  return r;
}
