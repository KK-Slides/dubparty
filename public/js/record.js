// The recording booth: teleprompter, countdown, capture, preview, trim and nudge. Also the mic test and the live table read.
import { $, esc, toast, store, sleep, once } from './common.js';
import { clamp, fmtTime } from '/shared/scene.js';
import {
  SR, TakeRecorder, blobToSamples, computePeaks, autoTrim, createMeter, measureLatency, explainMicError,
} from './audio.js';
import { getTakeSamples } from './playback.js';
import {
  P, video, preview, me, myLines, send, act, mountClip, getMic, releaseMicSoon, resetMic, submitTake,
} from './play-core.js';

const app = $('#app');
const charOf = (line) => P.S.characters.find((c) => c.id === line.characterId);
const tag = (c) => `<span class="who" style="--c:${esc(c.color)}"><i></i>${esc(c.name)}</span>`;

function micErrorCard(e, retryLabel = 'Try again') {
  const err = explainMicError(e);
  return `<div class="notice err" role="alert"><p>${esc(err.message)}</p><button class="btn" id="micRetry">${retryLabel}</button></div>`;
}

// ================================================================ record one line
export async function showRecord(line, existing = null) {
  P.ui.busy = true;
  const S = P.S;
  const c = charOf(line);
  const rec = (P.rec = { line, stage: 'ready', draft: null, existing, countdown: store.get('dp_countdown', S.settings.countdownSec), stopRequested: false, token: 0 });
  app.innerHTML = `<section class="booth">
    <div class="booth-top"><button class="btn ghost small" id="rBack">Back to my lines</button><div class="onair" id="onair"><i></i><span>ON AIR</span></div></div>
    <div class="clip-slot"></div>
    <div class="tele" style="--c:${esc(c.color)}"><p class="tele-who">${tag(c)} <span class="muted">${fmtTime(line.startMs)}</span></p>
      <p class="tele-text" id="teleText"></p></div>
    <div class="progress" id="recprog" hidden><i id="recbar"></i></div>
    <div id="cd" class="cd" aria-live="assertive"></div>
    <div id="recctl"></div></section>`;
  setTele(line.text);
  mountClip();
  video.muted = true;
  video.currentTime = Math.max(0, line.startMs - S.settings.preRollMs) / 1000;
  $('#rBack').onclick = () => leave(false);
  if (existing) await loadExisting(); else setStage('ready');
}

function setTele(text, said = -1) {
  const words = String(text || '(no text for this line)').split(/(\s+)/);
  let w = 0;
  $('#teleText').innerHTML = words.map((t) => (/^\s+$/.test(t) ? t : `<span class="${w++ <= said ? 'said' : ''}">${esc(t)}</span>`)).join('');
}

export function leave(saved) {
  const rec = P.rec;
  if (!saved && rec?.draft && !rec.existing && rec.draft.dirtyNew !== false && !confirm('Discard this unsaved take?')) return;
  if (rec) { rec.token++; rec.stage = 'left'; rec.ro?.disconnect(); }
  preview.stop();
  video.pause(); video.muted = true;
  releaseMicSoon();
  P.rec = null;
  P.ui.busy = false;
  P.render();
}

function setStage(stage) {
  const rec = P.rec;
  rec.stage = stage;
  $('#onair').classList.toggle('on', stage === 'recording');
  $('#recprog').hidden = stage !== 'recording';
  $('.tele').classList.toggle('reading', stage === 'recording');
  const ctl = $('#recctl');
  if (stage === 'ready') {
    const guide = P.S.settings.guideTrack;
    ctl.innerHTML = `<div class="row center wrap"><span class="stepper-sm">Countdown
        <button class="btn small ghost" id="cdMinus" aria-label="Shorter countdown">−</button><output id="cdVal">${rec.countdown} s</output><button class="btn small ghost" id="cdPlus" aria-label="Longer countdown">+</button></span></div>
      <button class="btn primary big rec" id="rStart">Record</button>
      <button class="btn ghost" id="rWatch">Watch this moment first</button>
      <p class="hint">Headphones work best. The clip plays silently so you can match the mouths${guide ? ', with a quiet guide of the original line' : ''}.</p>`;
    const cd = (d) => { rec.countdown = clamp(rec.countdown + d, 0, 10); store.set('dp_countdown', rec.countdown); $('#cdVal').textContent = `${rec.countdown} s`; };
    $('#cdMinus').onclick = () => cd(-1);
    $('#cdPlus').onclick = () => cd(1);
    $('#rStart').onclick = act(doRecord);
    $('#rWatch').onclick = act(() => preview.play({ fromMs: Math.max(0, rec.line.startMs - 1500), toMs: rec.line.endMs + 600, original: true }));
  } else if (stage === 'countdown') {
    ctl.innerHTML = '<button class="btn" id="rCancel">Cancel</button>';
    $('#rCancel').onclick = () => { $('#cd').textContent = ''; setStage('ready'); };
  } else if (stage === 'recording') {
    ctl.innerHTML = '<button class="btn danger big" id="rStop">Stop</button>';
    $('#rStop').onclick = () => { rec.stopRequested = true; };
  } else if (stage === 'processing') {
    ctl.innerHTML = '<div class="spinner" aria-label="Processing"></div>';
  } else if (stage === 'draft') {
    mountEditor();
  }
}

async function doRecord() {
  const rec = P.rec;
  const { line } = rec;
  const S = P.S;
  const myToken = ++rec.token;
  const alive = () => P.rec === rec && rec.token === myToken;
  preview.stop();
  let stream;
  try { stream = await getMic(); } catch (e) {
    $('#recctl .notice')?.remove();
    $('#recctl').insertAdjacentHTML('afterbegin', micErrorCard(e));
    $('#micRetry').onclick = act(doRecord);
    return;
  }
  setStage('countdown');
  for (let i = rec.countdown; i > 0; i--) {
    $('#cd').textContent = i;
    await sleep(1000);
    if (!alive() || rec.stage !== 'countdown') return;
  }
  $('#cd').textContent = '';
  const dur = S.video.durationMs;
  const recStart = Math.max(0, line.startMs - S.settings.preRollMs);
  const recEnd = Math.min(dur, line.endMs + S.settings.postRollMs);
  video.currentTime = recStart / 1000;
  await once(video, 'seeked', 1200);
  const guide = S.settings.guideTrack;
  video.muted = !guide;
  try { video.volume = S.settings.guideVolume; } catch { /* iOS ignores volume */ }
  const recorder = new TakeRecorder(stream);
  await recorder.start();
  const tMr = performance.now();
  try { await video.play(); } catch {
    await recorder.stop();
    toast('The clip could not start. Tap Record again.', 'err');
    return alive() && setStage('ready');
  }
  const lead = performance.now() - tMr; // mic started this long before the picture did
  rec.stopRequested = false;
  setStage('recording');
  let lastWord = -2;
  await new Promise((res) => {
    const loop = () => {
      if (!alive() || rec.stopRequested) return res();
      const t = video.currentTime * 1000;
      $('#recbar').style.width = `${clamp((t - recStart) / Math.max(1, recEnd - recStart), 0, 1) * 100}%`;
      if (guide) video.muted = !(t >= line.startMs && t <= line.endMs);
      const words = String(line.text || '').split(/\s+/).filter(Boolean).length;
      const idx = t < line.startMs ? -1 : Math.min(words - 1, Math.floor(((t - line.startMs) / Math.max(1, line.endMs - line.startMs)) * words));
      if (idx !== lastWord) { lastWord = idx; setTele(line.text, idx); }
      if (t >= recEnd || video.ended) return res();
      requestAnimationFrame(loop);
    };
    loop();
  });
  video.pause(); video.muted = true;
  const blob = await recorder.stop();
  if (!alive()) return;
  setStage('processing');
  try {
    const samples = await blobToSamples(blob);
    if (samples.length < SR * 0.3) throw new Error('too short');
    const durationMs = (samples.length / SR) * 1000;
    rec.draft = { samples, durationMs, recStartMs: recStart - lead, latencyMs: me().latencyMs || 0, trimStartMs: 0, trimEndMs: durationMs, nudgeMs: 0, dirtyNew: true };
    setTele(line.text);
    setStage('draft');
  } catch (e) {
    console.error(e);
    toast('That recording could not be read. Please try again.', 'err');
    setStage('ready');
  }
  releaseMicSoon();
}

async function loadExisting() {
  const rec = P.rec;
  setStage('processing');
  try {
    const t = rec.existing;
    const samples = await getTakeSamples(P.code, t, P.token);
    rec.draft = { samples, durationMs: t.durationMs, recStartMs: t.recStartMs, latencyMs: t.latencyMs, trimStartMs: t.trimStartMs, trimEndMs: t.trimEndMs, nudgeMs: t.nudgeMs, existingId: t.id, dirtyNew: false };
    setStage('draft');
  } catch (e) {
    toast(e.message, 'err');
    leave(true);
  }
}

// ---------------------------------------------------------------- trim / nudge editor
function mountEditor() {
  const rec = P.rec;
  const d = rec.draft;
  const line = rec.line;
  const isExisting = !!d.existingId;
  $('#recctl').innerHTML = `<div class="editor">
      <canvas id="wf" height="120" aria-label="Your recording. Drag the amber handles to trim."></canvas>
      <p class="hint" id="wfinfo"></p>
      <label class="field">Nudge timing <input type="range" min="-400" max="400" step="10" id="nudge" value="${d.nudgeMs}" aria-describedby="nudgeval"> <output id="nudgeval"></output></label>
      <div class="row wrap center"><button class="btn" id="dPlay">Play with the clip</button><button class="btn ghost" id="dAuto">Trim silence</button><button class="btn ghost" id="dReset">Reset trim</button></div>
      <button class="btn primary big" id="dKeep">${isExisting ? 'Save changes' : 'Keep this take'}</button>
      <div class="row wrap center"><button class="btn" id="dRetry">${isExisting ? 'Record it again' : 'Try again'}</button>${isExisting ? '' : '<button class="btn ghost" id="dDiscard">Discard</button>'}</div></div>`;
  const cv = $('#wf');
  const g = cv.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  let W = 0;
  let peaks = [];
  let drag = null;
  const ro = new ResizeObserver(() => layout());
  rec.ro = ro;
  const layout = () => {
    if (!cv.isConnected) { ro.disconnect(); return; }
    W = Math.max(200, Math.round(cv.clientWidth * dpr));
    cv.width = W; cv.height = Math.round(120 * dpr);
    peaks = computePeaks(d.samples, Math.floor(W / (3 * dpr)));
    draw();
  };
  const x = (ms) => (ms / d.durationMs) * W;
  const labels = () => {
    $('#nudgeval').textContent = `${d.nudgeMs > 0 ? '+' : ''}${d.nudgeMs} ms`;
    $('#wfinfo').textContent = `Keeping ${((d.trimEndMs - d.trimStartMs) / 1000).toFixed(1)} s of ${(d.durationMs / 1000).toFixed(1)} s. The amber band is where this line sits in the scene.`;
  };
  function draw() {
    const H = cv.height;
    g.clearRect(0, 0, W, H);
    g.fillStyle = 'rgba(0,0,0,.35)'; g.fillRect(0, 0, W, H);
    // where the line window falls inside the take, given the nudge and latency
    const a = line.startMs - d.recStartMs - d.nudgeMs + d.latencyMs;
    const b = line.endMs - d.recStartMs - d.nudgeMs + d.latencyMs;
    g.fillStyle = 'rgba(255,178,62,.20)'; g.fillRect(x(a), 0, x(b) - x(a), H);
    const barW = W / peaks.length;
    for (let i = 0; i < peaks.length; i++) {
      const ms = (i / peaks.length) * d.durationMs;
      const inside = ms >= d.trimStartMs && ms <= d.trimEndMs;
      g.fillStyle = inside ? '#6fc8c4' : 'rgba(111,200,196,.25)';
      const h = Math.max(1, (peaks[i] / 100) * (H / 2 - 6));
      g.fillRect(i * barW, H / 2 - h, Math.max(1, barW - 1), h * 2);
    }
    for (const ms of [d.trimStartMs, d.trimEndMs]) {
      g.fillStyle = '#ffb23e';
      g.fillRect(x(ms) - 2 * dpr, 0, 4 * dpr, H);
      g.beginPath(); g.arc(x(ms), H / 2, 9 * dpr, 0, Math.PI * 2); g.fill();
    }
    labels();
  }
  const msAt = (e) => clamp(((e.clientX - cv.getBoundingClientRect().left) / cv.clientWidth) * d.durationMs, 0, d.durationMs);
  cv.addEventListener('pointerdown', (e) => {
    const ms = msAt(e);
    const near = (t) => Math.abs(x(t) / dpr - x(ms) / dpr);
    const which = near(d.trimStartMs) <= near(d.trimEndMs) ? 'trimStartMs' : 'trimEndMs';
    if (near(d[which]) < 28) { drag = which; cv.setPointerCapture(e.pointerId); }
  });
  cv.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const ms = msAt(e);
    if (drag === 'trimStartMs') d.trimStartMs = clamp(ms, 0, d.trimEndMs - 100);
    else d.trimEndMs = clamp(ms, d.trimStartMs + 100, d.durationMs);
    draw();
  });
  cv.addEventListener('pointerup', () => { drag = null; });
  ro.observe(cv);
  layout();

  $('#nudge').oninput = (e) => { d.nudgeMs = Number(e.target.value); draw(); };
  const playBtn = $('#dPlay');
  preview.onStop = () => { playBtn.textContent = 'Play with the clip'; };
  playBtn.onclick = act(async () => {
    if (playBtn.textContent === 'Stop') return preview.stop();
    playBtn.textContent = 'Stop';
    await preview.play({ fromMs: Math.max(0, line.startMs - 1200), toMs: line.endMs + 700, takes: [{ samples: d.samples, take: d }] });
  });
  $('#dAuto').onclick = () => {
    const t = autoTrim(d.samples);
    if (!t) return toast('That take looks silent. Check your microphone.', 'warn');
    Object.assign(d, t); draw();
  };
  $('#dReset').onclick = () => { d.trimStartMs = 0; d.trimEndMs = d.durationMs; draw(); };
  $('#dRetry').onclick = () => {
    preview.stop();
    if (isExisting) { rec.existing = null; }
    rec.draft = null;
    video.currentTime = Math.max(0, line.startMs - P.S.settings.preRollMs) / 1000;
    setStage('ready');
  };
  $('#dDiscard')?.addEventListener('click', () => leave(false));
  $('#dKeep').onclick = act(async () => {
    const btn = $('#dKeep');
    btn.disabled = true;
    preview.stop();
    try {
      if (isExisting) {
        await send('take:update', { takeId: d.existingId, patch: { trimStartMs: Math.round(d.trimStartMs), trimEndMs: Math.round(d.trimEndMs), nudgeMs: Math.round(d.nudgeMs) } });
        toast('Changes saved', 'ok', 2000);
      } else {
        await submitTake(line, d);
        toast('Take saved', 'ok', 2000);
      }
      leave(true);
    } catch (e) {
      btn.disabled = false;
      toast(`${e.message}. Your take is kept on this device and will upload when it can.`, 'warn', 8000);
    }
  });
}

// ================================================================ mic test
export async function showMicTest() {
  P.ui.busy = true;
  const opts = store.get('dp_micopts', { echoCancellation: true, noiseSuppression: true, autoGainControl: false });
  app.innerHTML = `<section class="card"><h2>Microphone check</h2>
    <p>Say something. The bar should move, and stay out of the red.</p>
    <div id="micbody"><div class="spinner" aria-label="Opening the microphone"></div></div></section>`;
  let meter = null;
  const done = () => { meter?.stop(); releaseMicSoon(); P.mic.tested = true; sessionStorage.setItem('dp_mictested', '1'); P.ui.busy = false; P.ui.screen = null; P.render(); };
  async function open() {
    meter?.stop();
    let stream;
    try { stream = await getMic(); } catch (e) {
      $('#micbody').innerHTML = `${micErrorCard(e)}<button class="btn ghost" id="micSkip">Back</button>`;
      $('#micRetry').onclick = act(open);
      $('#micSkip').onclick = done;
      return;
    }
    $('#micbody').innerHTML = `<div class="meter" aria-hidden="true"><i id="meterbar"></i></div>
      <label class="check"><input type="checkbox" id="echo" ${opts.echoCancellation ? 'checked' : ''}> Reduce echo and background noise <small class="muted">(turn this off with headphones for the cleanest sound)</small></label>
      <div class="row wrap"><button class="btn" id="rec3">Record 3 seconds and play it back</button>
        <button class="btn ghost" id="calib">Measure delay (speakers on)</button></div>
      <p id="micmsg" class="hint" aria-live="polite"></p>
      <label class="field">Timing offset for this device <input type="range" min="0" max="600" step="10" id="lat" value="${me().latencyMs || 0}"> <output id="latval"></output></label>
      <p class="hint">If your voice always lands late in the final dub, raise this. Most devices need 0 to 150 ms. You can also nudge each take.</p>
      <button class="btn primary big" id="micDone">Done</button>`;
    meter = createMeter(stream, (v) => { const b = $('#meterbar'); if (b) { b.style.width = `${Math.round(v * 100)}%`; b.classList.toggle('hot', v > 0.9); } });
    const lat = $('#lat');
    const showLat = () => { $('#latval').textContent = `${lat.value} ms`; };
    showLat();
    lat.oninput = showLat;
    lat.onchange = act(() => send('player:calibrate', { latencyMs: Number(lat.value) }));
    $('#echo').onchange = (e) => { opts.echoCancellation = e.target.checked; opts.noiseSuppression = e.target.checked; store.set('dp_micopts', opts); resetMic(); open(); };
    $('#rec3').onclick = act(async () => {
      const msg = $('#micmsg');
      msg.textContent = 'Recording… say something!';
      const r = new TakeRecorder(stream);
      await r.start();
      await sleep(3000);
      const samples = await blobToSamples(await r.stop());
      msg.textContent = 'Playing it back…';
      const AC = window.AudioContext || window.webkitAudioContext;
      const ac = new AC();
      const buf = ac.createBuffer(1, samples.length, SR);
      buf.copyToChannel(samples, 0);
      const src = ac.createBufferSource();
      src.buffer = buf; src.connect(ac.destination); src.start();
      src.onended = () => { msg.textContent = 'How did that sound? If it was too quiet or too loud, adjust your device volume or move the mic.'; ac.close(); };
    });
    $('#calib').onclick = act(async () => {
      const msg = $('#micmsg');
      msg.textContent = 'Listening for a beep… keep the room quiet and the volume up.';
      const ms = await measureLatency(stream, (p) => { msg.textContent = `Listening for a beep… ${Math.round(p * 100)}%`; });
      if (ms == null) { msg.textContent = 'The beep was not heard. This only works through speakers; with headphones, leave the offset at 0 or drag the slider.'; return; }
      lat.value = clamp(ms, 0, 600); showLat();
      await send('player:calibrate', { latencyMs: Number(lat.value) });
      msg.textContent = `Measured about ${ms} ms and saved it.`;
    });
    $('#micDone').onclick = done;
  }
  await open();
}

// ================================================================ live table read
export async function startLive(at) {
  const mine = myLines();
  if (!mine.length) return;
  const S = P.S;
  P.ui.busy = true;
  P.ui.mode = 'live';
  app.innerHTML = `<section class="booth live">
    <div class="booth-top"><span class="chip">Table read</span><div class="onair" id="onair"><i></i><span>ON AIR</span></div></div>
    <div class="clip-slot"></div>
    <div class="tele"><p class="tele-who" id="liveWho"></p><p class="tele-text" id="teleText"></p></div>
    <p class="hint" id="livemsg" aria-live="polite">Get ready…</p>
    <button class="btn" id="liveQuit">Leave the table read</button></section>`;
  mountClip();
  let finished = false;
  let recorder;
  let lead = 0;
  const end = async (save) => {
    if (finished) return;
    finished = true;
    preview.stop();
    video.pause(); video.muted = true;
    P.ui.mode = null;
    let saved = 0;
    if (save && recorder) {
      $('#livemsg').textContent = 'Saving your takes…';
      try {
        const samples = await blobToSamples(await recorder.stop());
        for (const l of mine) {
          const wStart = Math.max(0, l.startMs - S.settings.preRollMs);
          const wEnd = Math.min(S.video.durationMs, l.endMs + S.settings.postRollMs);
          const a = Math.round(((wStart + lead) / 1000) * SR);
          const b = Math.round(((wEnd + lead) / 1000) * SR);
          if (b > samples.length + SR * 0.3) continue; // that part of the scene never played
          const slice = samples.slice(a, Math.min(b, samples.length));
          if (slice.length < SR * 0.3) continue;
          const durationMs = (slice.length / SR) * 1000;
          await submitTake(l, { samples: slice, durationMs, recStartMs: wStart, latencyMs: me().latencyMs || 0, trimStartMs: 0, trimEndMs: durationMs, nudgeMs: 0 });
          saved++;
        }
      } catch (e) { console.error(e); toast(`Some takes could not be saved: ${e.message}`, 'err', 8000); }
    } else if (recorder) { try { await recorder.stop(); } catch { /* ignore */ } }
    releaseMicSoon();
    P.ui.busy = false;
    if (saved) toast(`${saved} take${saved === 1 ? '' : 's'} saved. Check them in your booth.`, 'ok', 7000);
    P.render();
  };
  $('#liveQuit').onclick = () => end(false);
  try {
    const stream = await getMic();
    if (at - P.ctx.clock.now() < -400) { toast('The table read had already started. Join the next one!', 'warn', 6000); return end(false); }
    video.pause(); video.currentTime = 0; video.muted = true;
    recorder = new TakeRecorder(stream);
    await recorder.start();
    const tMr = performance.now();
    await sleep(Math.max(0, at - P.ctx.clock.now()));
    await video.play();
    lead = performance.now() - tMr;
    $('#onair').classList.add('on');
    $('#livemsg').textContent = 'Speak when your line comes up.';
    video.onended = () => end(true);
    const loop = () => {
      if (finished) return;
      if (!P.S.live.active) { end(true); return; }
      const t = video.currentTime * 1000;
      const cur = mine.find((l) => t >= l.startMs - 800 && t <= l.endMs) || mine.find((l) => l.startMs > t);
      if (cur && cur.id !== loop.last) {
        loop.last = cur.id;
        $('#liveWho').innerHTML = tag(charOf(cur));
        setTele(cur.text);
      }
      requestAnimationFrame(loop);
    };
    loop();
  } catch (e) {
    $('#livemsg').innerHTML = micErrorCard(e, 'Back');
    $('#micRetry').onclick = () => end(false);
  }
}
