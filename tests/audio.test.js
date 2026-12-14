import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeWav, computePeaks, detectSpeech, autoTrim, SR } from '../public/js/audio.js';

function burstSignal(bursts, totalSec) {
  const d = new Float32Array(Math.round(totalSec * SR));
  for (let i = 0; i < d.length; i++) d[i] = (Math.random() - 0.5) * 0.004; // noise floor
  for (const [a, b] of bursts) for (let i = Math.round(a * SR); i < Math.round(b * SR); i++) d[i] += 0.4 * Math.sin((2 * Math.PI * 220 * i) / SR);
  return d;
}

test('encodeWav writes a valid 16-bit PCM header and clips', async () => {
  const blob = encodeWav([new Float32Array([0, 0.5, -0.5, 2, -2])], 44100);
  const v = new DataView(await blob.arrayBuffer());
  assert.equal(blob.size, 44 + 10);
  assert.equal(String.fromCharCode(v.getUint8(0), v.getUint8(1), v.getUint8(2), v.getUint8(3)), 'RIFF');
  assert.equal(v.getUint32(24, true), 44100);
  assert.equal(v.getUint16(22, true), 1);
  assert.equal(v.getInt16(44 + 6, true), 32767);
  assert.equal(v.getInt16(44 + 8, true), -32768);
  const st = encodeWav([new Float32Array(3), new Float32Array(3)]);
  assert.equal(st.size, 44 + 12);
});

test('computePeaks normalises to 0..100', () => {
  const p = computePeaks(burstSignal([[0.5, 1]], 2), 100);
  assert.equal(p.length, 100);
  assert.equal(Math.max(...p), 100);
  assert.ok(p[5] < 10 && p[35] > 80 && p[70] < 10);
});

test('detectSpeech finds bursts, merges short gaps, ignores blips', () => {
  const sig = burstSignal([[1, 2.2], [2.4, 3], [6, 6.1], [8, 9.5]], 11);
  const segs = detectSpeech(sig);
  assert.equal(segs.length, 2, JSON.stringify(segs));
  assert.ok(Math.abs(segs[0].startMs - 1000) < 150 && Math.abs(segs[0].endMs - 3000) < 150);
  assert.ok(Math.abs(segs[1].startMs - 8000) < 150 && Math.abs(segs[1].endMs - 9500) < 150);
  assert.deepEqual(detectSpeech(new Float32Array(SR * 3)), []);
});

test('autoTrim removes leading and trailing silence', () => {
  const t = autoTrim(burstSignal([[1, 2]], 4));
  assert.ok(t.trimStartMs > 700 && t.trimStartMs < 1000, JSON.stringify(t));
  assert.ok(t.trimEndMs > 2000 && t.trimEndMs < 2300);
  assert.equal(autoTrim(new Float32Array(1000)), null);
});
