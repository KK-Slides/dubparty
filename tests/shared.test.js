import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeScript, sanitizeSettings, toPack, parsePack, linesToVtt, srtToVtt, vttTime, takePlacement, creditsFor, TRANSITIONS, PHASES,
} from '../shared/scene.js';

test('sanitizeScript drops bad lines, clamps and sorts', () => {
  const out = sanitizeScript({
    characters: [{ id: 'a', name: ' Ann ' }, { id: 'a', name: 'dup' }, { id: 'b', name: 'Bob', color: 'nope' }],
    lines: [
      { id: 'l2', characterId: 'b', text: 'second', startMs: 3000, endMs: 4000 },
      { id: 'l1', characterId: 'a', text: 'first', startMs: -50, endMs: 1000 },
      { id: 'x', characterId: 'zzz', text: 'orphan', startMs: 0, endMs: 900 },
      { id: 'tiny', characterId: 'a', text: 'tiny', startMs: 10, endMs: 20 },
      { id: 'far', characterId: 'a', text: 'past end', startMs: 9000, endMs: 12000 },
    ],
  }, { durationMs: 10000 });
  assert.equal(out.characters.length, 2);
  assert.equal(out.characters[0].name, 'Ann');
  assert.match(out.characters[1].color, /^#[0-9a-f]{6}$/i);
  assert.deepEqual(out.lines.map((l) => l.id), ['l1', 'l2', 'far']);
  assert.equal(out.lines[0].startMs, 0);
  assert.equal(out.lines[2].endMs, 10000);
  assert.deepEqual(out.lines.map((l) => l.order), [0, 1, 2]);
});

test('settings are clamped and validated', () => {
  const s = sanitizeSettings({ countdownSec: 99, originalAudio: 'bogus', subtitleMode: 'both', guideTrack: 1 });
  assert.equal(s.countdownSec, 10);
  assert.equal(s.originalAudio, 'mute');
  assert.equal(s.subtitleMode, 'both');
  assert.equal(s.guideTrack, true);
});

test('script pack round-trips and accepts character names', () => {
  const room = { title: 'T', video: { name: 'v.mp4', durationMs: 5000 }, characters: [{ id: 'c1', name: 'Ann', color: '#ffffff', playerId: 'p' }], lines: [{ id: 'l1', characterId: 'c1', text: 'hi', startMs: 0, endMs: 1000, order: 0 }] };
  const pack = toPack(room);
  assert.equal(pack.format, 'dubparty-scene@1');
  assert.equal(pack.characters[0].playerId, undefined);
  const back = parsePack(JSON.stringify(pack));
  assert.equal(back.lines[0].characterId, 'c1');
  const byName = parsePack({ format: 'dubparty-scene@1', characters: [{ name: 'Zed' }], lines: [{ character: 'Zed', text: 'yo', startMs: 0, endMs: 500 }] });
  assert.equal(byName.lines[0].characterId, 'Zed');
  assert.throws(() => parsePack({ format: 'nope' }));
});

test('VTT generation and SRT conversion', () => {
  assert.equal(vttTime(3723456), '01:02:03.456');
  const vtt = linesToVtt([{ characterId: 'a', text: 'Hello', startMs: 1000, endMs: 2500 }, { characterId: 'a', text: '  ', startMs: 3000, endMs: 4000 }], [{ id: 'a', name: 'Ann' }], { speakerLabels: true });
  assert.match(vtt, /^WEBVTT/);
  assert.match(vtt, /00:00:01.000 --> 00:00:02.500\nAnn: Hello/);
  assert.equal((vtt.match(/-->/g) || []).length, 1);
  assert.match(srtToVtt('1\r\n00:00:01,000 --> 00:00:02,000\r\nHi'), /00:00:01.000 --> 00:00:02.000/);
});

test('takePlacement applies trim, nudge and latency, and clamps at zero', () => {
  const t = { recStartMs: 2000, durationMs: 4000, trimStartMs: 500, trimEndMs: 3500, nudgeMs: 100, latencyMs: 40 };
  assert.deepEqual(takePlacement(t), { whenMs: 2560, offsetMs: 500, durMs: 3000 });
  const early = takePlacement({ recStartMs: -300, durationMs: 2000, trimStartMs: 0, trimEndMs: 2000, nudgeMs: 0, latencyMs: 0 });
  assert.deepEqual(early, { whenMs: 0, offsetMs: 300, durMs: 1700 });
});

test('credits list only audible takes', () => {
  const room = {
    characters: [{ id: 'a', name: 'Ann', color: '#fff' }, { id: 'b', name: 'Bob', color: '#000' }, { id: 'c', name: 'Cy', color: '#111' }],
    lines: [{ id: 'l1', characterId: 'a' }, { id: 'l2', characterId: 'b' }, { id: 'l3', characterId: 'c' }],
    players: [{ id: 'p1', name: 'Sam' }, { id: 'p2', name: 'Kim' }],
    takes: [{ lineId: 'l1', playerId: 'p1', muted: false }, { lineId: 'l2', playerId: 'p2', muted: true }],
  };
  assert.deepEqual(creditsFor(room).map((c) => [c.character, c.voicedBy]), [['Ann', ['Sam']]]);
});

test('every phase has a transition entry and targets exist', () => {
  for (const p of PHASES) {
    assert.ok(TRANSITIONS[p], p);
    for (const t of TRANSITIONS[p]) assert.ok(PHASES.includes(t));
  }
});
