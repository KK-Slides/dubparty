import { UserError, safeEq } from './rooms.js';
import { cleanName } from '../shared/scene.js';

/**
 * Wire up Socket.IO. Every client joins as:
 *   host   -> socket room "<CODE>:host"  (receives the host snapshot, incl. player tokens)
 *   player -> socket room "<CODE>"
 *   viewer -> socket room "<CODE>"
 * The server owns all state; clients send intents, the server validates, mutates and broadcasts `room:state`.
 */
export function attachSockets(io, { rooms }) {
  const conns = new Map(); // `${code}:${playerId}` -> Set(socket.id)
  const pending = new Map();

  function emitState(code) {
    if (pending.has(code)) return;
    pending.set(code, setTimeout(async () => {
      pending.delete(code);
      const room = await rooms.get(code);
      if (!room) return;
      io.to(`${code}:host`).emit('room:state', rooms.snapshot(room, true));
      io.to(code).emit('room:state', rooms.snapshot(room, false));
    }, 40));
  }

  io.on('connection', (socket) => {
    socket.data = { code: null, role: null, playerId: null };

    socket.on('time:ping', (cb) => typeof cb === 'function' && cb(Date.now()));

    socket.on('room:join', async (p, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      try {
        p = p || {};
        const room = await rooms.get(p.code);
        if (!room) throw new UserError('Room not found. Check the 4-letter code.');
        let role;
        let player = null;
        if (p.role === 'host') {
          if (!safeEq(p.hostToken, room.hostToken)) throw new UserError('That host link is not valid', 403);
          role = 'host';
        } else if (p.role === 'player') {
          role = 'player';
          if (p.asHost) {
            if (!safeEq(p.hostToken, room.hostToken)) throw new UserError('That host link is not valid', 403);
            player = rooms.ensureHostPlayer(room);
          } else if (p.token) {
            player = room.players.find((x) => safeEq(x.token, p.token));
            if (!player) throw new UserError('This personal link is no longer valid. Join again with your name.');
          } else {
            const name = cleanName(p.name);
            if (!name) throw new UserError('Please enter a name');
            const existing = room.players.find((x) => x.name.toLowerCase() === name.toLowerCase());
            if (existing?.isHost) throw new UserError('That name is reserved');
            if (existing) {
              if (existing.connected) throw new UserError('Someone is already using that name right now. If that is you on another device, close it first, or pick a different name.');
              player = existing; // rejoin by name
            } else player = rooms.addPlayer(room, { name });
          }
        } else if (p.role === 'viewer') {
          if (!safeEq(p.shareKey, room.shareKey)) throw new UserError('That link is not valid', 403);
          role = 'viewer';
        } else throw new UserError('Unknown role');

        socket.join(role === 'host' ? `${room.code}:host` : room.code);
        socket.data = { code: room.code, role, playerId: player?.id || null };
        if (player) {
          const k = `${room.code}:${player.id}`;
          if (!conns.has(k)) conns.set(k, new Set());
          conns.get(k).add(socket.id);
          player.connected = true;
        }
        rooms.touch(room);
        rooms.save(room);
        emitState(room.code);
        reply({
          ok: true, role, serverTime: Date.now(),
          you: player ? { id: player.id, name: player.name, token: player.token, isHost: !!player.isHost } : null,
          state: rooms.snapshot(room, role === 'host'),
        });
      } catch (e) {
        if (!e.userMessage) console.error(e);
        reply({ ok: false, error: e.userMessage ? e.message : 'Could not join' });
      }
    });

    /** Register an intent handler that loads the room, checks the role, mutates, saves and broadcasts. */
    function on(event, roles, fn) {
      socket.on(event, async (payload, ack) => {
        if (typeof payload === 'function') { ack = payload; payload = {}; }
        const reply = typeof ack === 'function' ? ack : () => {};
        try {
          const ctx = socket.data;
          if (!ctx.code) throw new UserError('Not in a room');
          if (!roles.includes(ctx.role)) throw new UserError('Not allowed', 403);
          const room = await rooms.get(ctx.code);
          if (!room) throw new UserError('This room has expired');
          const result = (await fn({ room, p: payload || {}, ctx })) || {};
          rooms.touch(room);
          rooms.save(room);
          emitState(room.code);
          reply({ ok: true, ...result });
        } catch (e) {
          if (!e.userMessage) console.error(event, e);
          reply({ ok: false, error: e.userMessage ? e.message : 'Something went wrong' });
        }
      });
    }

    // --- host: structure ---
    on('phase:set', ['host'], ({ room, p }) => rooms.setPhase(room, String(p.phase)));
    on('settings:update', ['host'], ({ room, p }) => rooms.updateSettings(room, p.patch || {}));
    on('script:set', ['host'], ({ room, p }) => rooms.setScript(room, p));
    on('video:meta', ['host'], ({ room, p }) => rooms.setVideoMeta(room, p));
    on('room:extend', ['host'], ({ room }) => rooms.extend(room));

    // --- casting ---
    on('cast:claim', ['player'], ({ room, p, ctx }) => rooms.claim(room, ctx.playerId, String(p.characterId)));
    on('cast:release', ['player'], ({ room, p, ctx }) => rooms.release(room, ctx.playerId, String(p.characterId)));
    on('cast:assign', ['host'], ({ room, p }) => rooms.assign(room, String(p.characterId), p.playerId || null));
    on('player:add', ['host'], ({ room, p }) => {
      const pl = rooms.addPlayer(room, { name: p.name });
      return { player: { id: pl.id, name: pl.name, token: pl.token } };
    });
    on('player:calibrate', ['player'], ({ room, p, ctx }) => {
      const pl = room.players.find((x) => x.id === ctx.playerId);
      if (pl) pl.latencyMs = Math.max(0, Math.min(1500, Math.round(Number(p.latencyMs) || 0)));
    });

    // --- takes ---
    on('take:update', ['host', 'player'], ({ room, p, ctx }) => rooms.updateTake(room, String(p.takeId), p.patch || {}, ctx));
    on('take:delete', ['host', 'player'], ({ room, p, ctx }) => rooms.deleteTake(room, String(p.takeId), ctx));

    // --- live table read ---
    on('live:start', ['host'], ({ room }) => rooms.startLive(room));
    on('live:stop', ['host'], ({ room }) => rooms.stopLive(room));

    // --- mix (the host's browser renders; the server tracks status) ---
    on('mix:progress', ['host'], ({ room, p }) => rooms.mixProgress(room, p));
    on('mix:done', ['host'], ({ room, p }) => rooms.mixDone(room, p));
    on('mix:fail', ['host'], ({ room, p }) => rooms.mixFail(room, p));

    // --- premiere ---
    on('premiere:cmd', ['host'], ({ room, p }) => rooms.premiereCmd(room, p));

    socket.on('disconnect', async () => {
      const { code: c, playerId } = socket.data;
      if (!c || !playerId) return;
      const k = `${c}:${playerId}`;
      const set = conns.get(k);
      set?.delete(socket.id);
      if (set && set.size) return;
      conns.delete(k);
      const room = await rooms.get(c);
      const pl = room?.players.find((x) => x.id === playerId);
      if (pl) { pl.connected = false; emitState(c); }
    });
  });

  return { emitState };
}
