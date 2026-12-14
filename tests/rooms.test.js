import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createLocalStorage } from '../server/storage/local.js';
import { createRoomManager, keys } from '../server/rooms.js';

async function setup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dp-'));
  const storage = createLocalStorage(dir);
  const rooms = createRoomManager({ storage, config: { roomTtlHours: 72 } });
  return { dir, storage, rooms };
}

const script = {
  characters: [{ id: 'c1', name: 'Ann' }, { id: 'c2', name: 'Bob' }],
  lines: [{ id: 'l1', characterId: 'c1', text: 'Hi', startMs: 1000, endMs: 3000 }, { id: 'l2', characterId: 'c2', text: 'Yo', startMs: 4000, endMs: 6000 }],
};

test('storage: put/get/range/list/delete and path traversal guard', async () => {
  const { storage } = await setup();
  await storage.put('rooms/ABCD/a.txt', Readable.from([Buffer.from('hello world')]));
  assert.equal((await storage.head('rooms/ABCD/a.txt')).size, 11);
  const part = await storage.get('rooms/ABCD/a.txt', { start: 6, end: 10 });
  const chunks = []; for await (const c of part.stream) chunks.push(c);
  assert.equal(Buffer.concat(chunks).toString(), 'world');
  assert.deepEqual(await storage.list('rooms/'), ['rooms/ABCD/a.txt']);
  await assert.rejects(() => storage.put('../evil', Buffer.from('x')));
  await storage.delPrefix('rooms/ABCD/');
  assert.equal(await storage.head('rooms/ABCD/a.txt'), null);
});

test('room lifecycle: setup -> script -> casting -> recording -> review -> mixing -> premiere', async () => {
  const { storage, rooms } = await setup();
  const room = await rooms.create();
  assert.match(room.code, /^[A-HJ-NP-Z]{4}$/);
  assert.ok(room.expiresAt - Date.now() >= 72 * 3600e3 - 5000, 'rooms last at least 72h');

  assert.throws(() => rooms.setPhase(room, 'SCRIPT'), /clip/);
  room.video = { name: 'v.mp4', key: keys.asset(room.code, 'video', 'mp4'), ext: 'mp4', size: 1, durationMs: 0, peaks: [], ready: false };
  rooms.setVideoMeta(room, { durationMs: 10000, hasAudio: true, peaks: [1, 50, 200] });
  assert.equal(room.phase, 'SCRIPT');
  assert.deepEqual(room.video.peaks, [1, 50, 100]);

  assert.throws(() => rooms.setPhase(room, 'CASTING'), /character/);
  rooms.setScript(room, script);
  rooms.setPhase(room, 'CASTING');
  assert.throws(() => rooms.setPhase(room, 'MIXING'), /Can't go/);

  const ann = rooms.addPlayer(room, { name: 'Sam' });
  assert.throws(() => rooms.addPlayer(room, { name: 'sam' }), /taken/);
  rooms.claim(room, ann.id, 'c1');
  const bob = rooms.addPlayer(room, { name: 'Kim' });
  assert.throws(() => rooms.claim(room, bob.id, 'c1'), /already has/);
  rooms.assign(room, 'c2', 'host');
  assert.ok(room.players.find((p) => p.isHost));

  rooms.setPhase(room, 'RECORDING');
  assert.throws(() => rooms.checkTakeOwner(room, bob, 'l1'), /someone else/);
  const line = rooms.checkTakeOwner(room, ann, 'l1');
  await storage.put(keys.take(room.code, 't1'), Buffer.from('RIFF'));
  const t1 = rooms.registerTake(room, { id: 't1', line, player: ann, durationMs: 4000, recStartMs: 0, latencyMs: 0, size: 4 });
  assert.equal(t1.version, 1);
  await storage.put(keys.take(room.code, 't2'), Buffer.from('RIFF'));
  const t2 = rooms.registerTake(room, { id: 't2', line, player: ann, durationMs: 4000, recStartMs: 0, size: 4 });
  assert.equal(t2.version, 2);
  assert.equal(room.takes.length, 1, 're-recording replaces the previous take');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(await storage.head(keys.take(room.code, 't1')), null, 'old take file removed');

  rooms.updateTake(room, 't2', { nudgeMs: 120, trimStartMs: 200, muted: true }, { role: 'player', playerId: ann.id });
  assert.equal(room.takes[0].nudgeMs, 120);
  assert.equal(room.takes[0].muted, false, 'players cannot mute');
  assert.throws(() => rooms.updateTake(room, 't2', { nudgeMs: 1 }, { role: 'player', playerId: bob.id }), /Not your/);
  rooms.updateTake(room, 't2', { redo: true }, { role: 'host' });
  assert.equal(room.takes[0].redo, true);

  rooms.setPhase(room, 'REVIEW');
  rooms.setPhase(room, 'MIXING');
  assert.equal(room.mix.status, 'running');
  await assert.rejects(() => rooms.mixDone(room, { hasVideo: false }), /not uploaded/);
  await storage.put(keys.dub(room.code), Buffer.from('RIFF'));
  await rooms.mixDone(room, { hasVideo: false });
  assert.equal(room.phase, 'PREMIERE');
  assert.equal(room.mix.credits[0].voicedBy[0], 'Sam');

  rooms.premiereCmd(room, { action: 'play', pos: 1.5 });
  assert.equal(room.premiere.state, 'playing');
  assert.ok(room.premiere.at > Date.now());
  rooms.premiereCmd(room, { action: 'pause', pos: 3 });
  assert.equal(room.premiere.seq, 3);

  rooms.setPhase(room, 'REVIEW');
  rooms.updateTake(room, 't2', { nudgeMs: 0 }, { role: 'host' });
  assert.equal(room.mixStale, true);
  assert.throws(() => rooms.setPhase(room, 'PREMIERE'), /Mix the dub first/);
});

test('removing a line deletes its take; claims survive script edits', async () => {
  const { rooms } = await setup();
  const room = await rooms.create();
  room.video = { ready: true, durationMs: 10000, key: 'x', ext: 'mp4' };
  room.phase = 'SCRIPT';
  rooms.setScript(room, script);
  const p = rooms.addPlayer(room, { name: 'Sam' });
  room.phase = 'CASTING';
  rooms.claim(room, p.id, 'c1');
  room.phase = 'RECORDING';
  const line = rooms.checkTakeOwner(room, p, 'l1');
  rooms.registerTake(room, { id: 't9', line, player: p, durationMs: 1000, recStartMs: 0, size: 1 });
  rooms.setScript(room, { characters: script.characters, lines: [script.lines[1]] });
  assert.equal(room.takes.length, 0);
  assert.equal(room.characters.find((c) => c.id === 'c1').playerId, p.id);
});

test('persistence: rooms reload from storage and expired rooms are swept', async () => {
  const { storage, rooms } = await setup();
  const room = await rooms.create();
  room.title = 'Persist me';
  rooms.save(room);
  await rooms.flush();
  const rooms2 = createRoomManager({ storage, config: { roomTtlHours: 72 } });
  await rooms2.init();
  assert.equal((await rooms2.get(room.code)).title, 'Persist me');
  // simulate a room whose 72h window passed while the server was down
  const raw = JSON.parse((await storage.read(keys.room(room.code))).toString());
  raw.expiresAt = Date.now() - 1000;
  await storage.put(keys.room(room.code), JSON.stringify(raw));
  const expired = [];
  const rooms3 = createRoomManager({ storage, config: { roomTtlHours: 72 }, onExpire: (c) => expired.push(c) });
  await rooms3.init();
  await rooms3.sweep();
  assert.deepEqual(expired, [room.code]);
  assert.equal(await rooms3.get(room.code), null);
  assert.deepEqual(await storage.list(keys.prefix(room.code)), []);
});

test('snapshots never leak tokens to non-hosts', async () => {
  const { rooms } = await setup();
  const room = await rooms.create();
  rooms.addPlayer(room, { name: 'Sam' });
  const pub = JSON.stringify(rooms.snapshot(room, false));
  assert.ok(!pub.includes(room.hostToken) && !pub.includes(room.shareKey) && !pub.includes(room.players[0].token));
  const host = rooms.snapshot(room, true);
  assert.ok(host.shareKey && host.players[0].token);
  assert.ok(!JSON.stringify(host).includes(room.hostToken));
});
