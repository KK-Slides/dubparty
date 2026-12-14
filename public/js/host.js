import {
  $, $$, esc, qs, store, debounce, toast, copyText, api, upload, connectRoom, mediaUrl, mountPrefs, applyPrefs, phaseLabel, fmtBytes,
} from './common.js';
import {
  PHASES, uid, fmtTime, toPack, parsePack, sanitizeScript, srtToVtt, CHARACTER_COLORS, LIMITS,
} from '/shared/scene.js';
import { decodeArrayBuffer, computePeaks, detectSpeech, toMono } from './audio.js';
import { Timeline } from './timeline.js';
import { ClipPreview } from './playback.js';
import { H, screens, send, act, patch, goPhase, joinUrl, fileOf } from './host-core.js';
import { settingsCardHtml, bindSettings } from './host-settings.js';
import './host-run.js';

applyPrefs();
const app = $('#app');
const params = qs();
H.code = (params.get('room') || '').toUpperCase();
H.token = H.code ? store.get(`dp_host_${H.code}`) : null;

let shown = null;

// ---------------------------------------------------------------- top bar
function renderTop() {
  const S = H.S;
  const top = $('#top');
  if (!top.dataset.ready) {
    top.dataset.ready = '1';
    top.innerHTML = `<a class="brand" href="/" aria-label="DubParty home">DubParty</a>
      <button class="roomcode" id="roomcode" title="Copy the join link" hidden></button>
      <ol class="stepper" id="stepper" aria-label="Progress"></ol>
      <span class="grow"></span><span id="conn" class="conn" hidden>Reconnecting…</span><span id="prefs"></span>`;
    mountPrefs($('#prefs'));
    $('#roomcode').onclick = () => copyText(joinUrl(), 'Join link copied');
  }
  if (!S) return;
  const rc = $('#roomcode');
  rc.hidden = false;
  rc.innerHTML = `<small>Room</small> ${esc(S.code)}`;
  const idx = PHASES.indexOf(S.phase);
  $('#stepper').innerHTML = PHASES.map((p, i) => `<li class="${i < idx ? 'done' : i === idx ? 'on' : ''}" ${i === idx ? 'aria-current="step"' : ''}>${phaseLabel(p)}</li>`).join('');
}

function route() {
  const S = H.S;
  renderTop();
  if (shown !== S.phase) {
    if (shown) screens[shown].unmount?.();
    shown = S.phase;
    app.innerHTML = '';
    app.dataset.phase = S.phase;
    screens[S.phase].mount();
  }
  screens[S.phase].update?.();
}

// ---------------------------------------------------------------- start (no room yet)
function uploaderHtml(maxMb) {
  return `<p class="muted">MP4 (H.264), MOV or WebM, up to ${maxMb} MB. Shorter is better: 30 to 90 seconds works well.</p>
    <label class="check"><input type="checkbox" id="rights"> I have the right to use this clip. It is stored privately in this room and deleted after the room expires.</label>
    <div class="row"><input type="file" id="file" accept="video/mp4,video/quicktime,video/webm,.mp4,.m4v,.mov,.webm" aria-label="Video file">
    <button class="btn primary" id="go" disabled>Open room</button></div>
    <div class="progress" id="upprog" hidden><i></i></div>`;
}
function bindUploader(root, onFile) {
  const rights = $('#rights', root);
  const file = $('#file', root);
  const go = $('#go', root);
  const sync = () => { go.disabled = !(rights.checked && file.files.length); };
  rights.onchange = sync; file.onchange = sync;
  go.onclick = act(async () => {
    go.disabled = true;
    const bar = $('#upprog', root);
    bar.hidden = false;
    try { await onFile(fileOf(file), (p) => { bar.firstElementChild.style.width = `${Math.round(p * 100)}%`; }); } finally { go.disabled = false; }
  });
}

async function renderStart() {
  app.innerHTML = `<section class="hero"><h1 class="marquee">Group dubbing night</h1>
    <p class="lede">Pick a scene, share the room code, and let your friends voice the characters. Then watch the result together.</p></section>
    <section class="card"><h2>Start with a sample scene</h2><div class="samples" id="samples"><p class="muted">Loading scenes…</p></div></section>
    <section class="card"><h2>Or bring your own clip</h2><div id="own"></div></section>`;
  let info = { samples: [], maxVideoMb: 200, ttlHours: 72 };
  try { info = await api('/samples'); } catch (e) { toast(e.message, 'err'); }
  $('#samples').innerHTML = info.samples.length
    ? info.samples.map((s) => `<article class="sample"><h3>${esc(s.title)}</h3><p>${esc(s.description)}</p>
        <p class="chars">${s.characters.map((c) => `<span class="who" style="--c:${esc(c.color)}"><i></i>${esc(c.name)}</span>`).join('')}</p>
        <p class="muted">${Math.round(s.durationMs / 1000)} s · ${s.lineCount} lines</p>
        <button class="btn primary" data-sample="${esc(s.id)}">Use this scene</button></article>`).join('')
    : '<p class="muted">No sample scenes found. Run <code>npm run samples</code>, or upload your own clip below.</p>';
  $('#samples').onclick = act(async (e) => {
    const id = e.target.closest('[data-sample]')?.dataset.sample;
    if (!id) return;
    e.target.disabled = true;
    await openRoom({ sample: id });
  });
  $('#own').innerHTML = uploaderHtml(info.maxVideoMb);
  bindUploader($('#own'), (file, onP) => openRoom({ file }, onP));
}

async function openRoom({ sample, file }, onProgress) {
  const r = await api('/rooms', { method: 'POST', json: { sample } });
  store.set(`dp_host_${r.code}`, r.hostToken);
  if (file) {
    await upload(`/api/rooms/${r.code}/asset/video?name=${encodeURIComponent(file.name)}`, file, { token: r.hostToken, contentType: file.type || 'video/mp4', onProgress });
  }
  location.href = `/host?room=${r.code}`;
}

// ---------------------------------------------------------------- SETUP: get the clip ready
let preparing = false;
screens.SETUP = {
  mount() {
    app.innerHTML = '<section class="card center" id="setup"></section>';
  },
  update() {
    const el = $('#setup');
    if (!H.S.video) {
      el.innerHTML = `<h2>Add a clip</h2>${uploaderHtml(200)}`;
      bindUploader(el, async (file, onP) => {
        await upload(`/api/rooms/${H.code}/asset/video?name=${encodeURIComponent(file.name)}`, file, { token: H.token, contentType: file.type || 'video/mp4', onProgress: onP });
      });
    } else if (!H.S.video.ready) {
      el.innerHTML = '<h2>Getting your clip ready</h2><p id="setupmsg" class="muted">Reading the clip and drawing its sound wave…</p><div class="spinner" aria-hidden="true"></div>';
      prepareVideo();
    }
  },
};

async function ensureMono() {
  if (H.L.mono) return H.L.mono;
  const buf = await decodeArrayBuffer(await (await fetch(mediaUrl(H.code, 'video', H.token))).arrayBuffer());
  H.L.mono = toMono(buf);
  return H.L.mono;
}

async function prepareVideo() {
  if (preparing) return;
  preparing = true;
  const msg = (t) => { const m = $('#setupmsg'); if (m) m.textContent = t; };
  try {
    const url = mediaUrl(H.code, 'video', H.token);
    const v = document.createElement('video');
    v.preload = 'metadata'; v.muted = true; v.src = url;
    await new Promise((res, rej) => {
      v.onloadedmetadata = res;
      v.onerror = () => rej(new Error('This browser cannot play that video. Use an MP4 (H.264/AAC) or WebM file.'));
    });
    if (!Number.isFinite(v.duration) || v.duration < 0.5) throw new Error('That clip has no readable length.');
    const durationMs = Math.round(v.duration * 1000);
    let peaks = [];
    let hasAudio = false;
    try {
      msg('Analysing the sound…');
      H.L.mono = toMono(await decodeArrayBuffer(await (await fetch(url)).arrayBuffer()));
      peaks = computePeaks(H.L.mono, 800);
      hasAudio = peaks.some((p) => p > 0);
    } catch (e) { console.warn('No decodable audio track', e); }
    await send('video:meta', { durationMs, hasAudio, peaks });
  } catch (e) {
    const el = $('#setup');
    if (el) el.innerHTML = `<h2>That clip didn't work</h2><p class="err">${esc(e.message)}</p><a class="btn" href="/host">Start over</a>`;
  } finally { preparing = false; }
}

// ---------------------------------------------------------------- SCRIPT
let tl = null;
let clip = null;
let preview = null;
let pushTimer = 0;
const sendScript = async () => {
  clearTimeout(pushTimer); pushTimer = 0;
  const { title, characters, lines } = H.L.script;
  await send('script:set', { title, characters, lines });
};
const pushScript = () => { clearTimeout(pushTimer); pushTimer = setTimeout(() => sendScript().catch((e) => toast(e.message, 'err')), 350); };
const flushScript = () => (pushTimer ? sendScript() : Promise.resolve());

const sortedLines = () => [...H.L.script.lines].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
const secs = (ms) => (ms / 1000).toFixed(2);


function charsHtml() {
  const sc = H.L.script;
  return sc.characters.map((c) => `<div class="char-row" data-id="${esc(c.id)}">
    <input type="radio" name="activechar" ${c.id === H.L.activeChar ? 'checked' : ''} aria-label="New lines go to ${esc(c.name)}" title="New lines go to this character">
    <input type="color" value="${esc(c.color)}" data-cf="color" aria-label="Colour for ${esc(c.name)}">
    <input class="input grow" value="${esc(c.name)}" data-cf="name" maxlength="30" aria-label="Character name">
    <button class="btn small ghost" data-cact="del" aria-label="Delete ${esc(c.name)}">Delete</button></div>`).join('')
    || '<p class="muted">No characters yet. Add one to start marking lines.</p>';
}

function linesHtml() {
  const sc = H.L.script;
  const opts = (cur) => sc.characters.map((c) => `<option value="${esc(c.id)}" ${c.id === cur ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
  const rows = sortedLines().map((l) => {
    const c = sc.characters.find((x) => x.id === l.characterId);
    return `<div class="line-row ${l.id === H.L.selectedLine ? 'sel' : ''} ${l.text.trim() ? '' : 'warn'}" data-id="${esc(l.id)}" style="--c:${esc(c?.color || '#ffb23e')}">
      <div class="line-top">
        <select class="select" data-f="characterId" aria-label="Character">${opts(l.characterId)}</select>
        <label>Start <input class="input narrow" type="number" step="0.05" min="0" value="${secs(l.startMs)}" data-f="startMs"> s</label>
        <button class="btn small ghost" data-lact="setStart" title="Set start to the playhead">Use playhead</button>
        <label>End <input class="input narrow" type="number" step="0.05" min="0" value="${secs(l.endMs)}" data-f="endMs"> s</label>
        <button class="btn small ghost" data-lact="setEnd" title="Set end to the playhead">Use playhead</button>
        <button class="btn small" data-lact="preview">Play window</button>
        <button class="btn small ghost" data-lact="del">Delete</button></div>
      <textarea class="input" rows="2" data-f="text" maxlength="${LIMITS.maxTextLen}" placeholder="What does this character say?" aria-label="Line text">${esc(l.text)}</textarea></div>`;
  }).join('');
  return rows || '<p class="muted">No lines yet. Drag across the timeline where someone speaks, or use "Suggest line windows".</p>';
}

function syncRow(id) {
  const l = H.L.script.lines.find((x) => x.id === id);
  const row = $(`.line-row[data-id="${CSS.escape(id)}"]`);
  if (!l || !row) return;
  $('[data-f=startMs]', row).value = secs(l.startMs);
  $('[data-f=endMs]', row).value = secs(l.endMs);
}

function refreshTimeline() {
  tl.setData({ lines: H.L.script.lines, characters: H.L.script.characters });
}

function selectLine(id, { scroll = true } = {}) {
  H.L.selectedLine = id;
  tl.setSelected(id);
  $$('.line-row').forEach((r) => r.classList.toggle('sel', r.dataset.id === id));
  if (scroll) $(`.line-row[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function addLine(startMs, endMs, characterId = H.L.activeChar, text = '') {
  const sc = H.L.script;
  if (!sc.characters.length) { toast('Add a character first', 'warn'); return null; }
  if (sc.lines.length >= LIMITS.maxLines) { toast('That is the maximum number of lines', 'warn'); return null; }
  const l = { id: uid('l_'), characterId: characterId || sc.characters[0].id, text, startMs: Math.round(startMs), endMs: Math.round(endMs) };
  sc.lines.push(l);
  return l;
}

function suggestionsHtml() {
  const sg = H.L.suggestions;
  if (!sg) return '';
  if (!sg.length) return '<p class="muted">No separate speech found. Mark lines by dragging on the timeline.</p>';
  const covered = (s) => H.L.script.lines.some((l) => Math.min(l.endMs, s.endMs) - Math.max(l.startMs, s.startMs) > (s.endMs - s.startMs) * 0.5);
  return `<div class="row wrap"><strong>${sg.length} windows found</strong>
    <label class="check"><input type="checkbox" id="alt" ${H.L.alternate ? 'checked' : ''}> Alternate characters</label>
    <button class="btn small primary" data-sg="all">Add all new</button></div>
    <div class="chips">${sg.map((s, i) => `<button class="chip ${covered(s) ? 'ok' : ''}" data-sg="${i}" title="Add as a line">${fmtTime(s.startMs)} to ${fmtTime(s.endMs)}${covered(s) ? ' (added)' : ''}</button>`).join('')}</div>`;
}

screens.SCRIPT = {
  mount() {
    const S = H.S;
    H.L.script = {
      title: S.title,
      characters: S.characters.map(({ id, name, color }) => ({ id, name, color })),
      lines: S.lines.map((l) => ({ ...l })),
    };
    H.L.activeChar = H.L.script.characters[0]?.id || null;
    H.L.selectedLine = null;
    H.L.suggestions = null;
    app.innerHTML = `<div class="script-grid">
      <section class="card">
        <div class="clipwrap"><video id="clip" controls playsinline preload="auto" aria-label="Your clip"></video></div>
        <div class="row wrap tl-bar">
          <label class="check">Zoom <input id="zoom" type="range" min="1" max="8" step="0.5" value="1" aria-label="Timeline zoom"></label>
          <span class="grow"></span>
          <button class="btn small" id="addHere">Add line at playhead</button>
          <button class="btn small primary" id="suggest">Suggest line windows</button>
        </div>
        <div class="tl-scroll"><canvas id="tl" aria-label="Timeline: drag to mark a line"></canvas></div>
        <p class="hint">Drag across the timeline to mark a line. Drag a block to move it or its edges to resize. Click to move the playhead.</p>
        <div id="suggestions"></div>
      </section>
      <aside class="stack">
        <section class="card"><label class="field">Scene title <input id="title" class="input" maxlength="80"></label>
          <h3>Characters</h3><p class="hint">The selected circle is who new lines go to.</p>
          <div id="chars"></div><button class="btn small" id="addChar">Add character</button></section>
        <section class="card" id="settings"></section>
      </aside></div>
      <section class="card"><div class="row wrap"><h2 class="grow">Lines</h2>
        <button class="btn small ghost" id="importPack">Import script pack</button>
        <button class="btn small ghost" id="exportPack">Export script pack</button>
        <input type="file" id="packFile" accept=".json,application/json" hidden></div>
        <div id="lines"></div></section>
      <div class="actions"><button class="btn primary big" id="next">Next: casting</button></div>`;

    clip = $('#clip');
    clip.src = mediaUrl(H.code, 'video', H.token);
    preview = new ClipPreview(clip);
    tl = new Timeline($('#tl'), {
      onSeek: (ms) => { clip.currentTime = ms / 1000; },
      onCreate: ({ startMs, endMs }) => {
        const l = addLine(startMs, endMs);
        if (!l) return;
        refreshTimeline(); $('#lines').innerHTML = linesHtml(); selectLine(l.id); pushScript();
        $(`.line-row[data-id="${CSS.escape(l.id)}"] textarea`)?.focus();
      },
      onChange: (id, p) => {
        const l = H.L.script.lines.find((x) => x.id === id);
        if (l) Object.assign(l, p);
        refreshTimeline(); syncRow(id); pushScript();
      },
      onCommit: () => { $('#lines').innerHTML = linesHtml(); selectLine(H.L.selectedLine, { scroll: false }); },
      onSelect: (id) => selectLine(id),
    });
    tl.setData({ peaks: H.S.video.peaks, durationMs: H.S.video.durationMs, lines: H.L.script.lines, characters: H.L.script.characters });
    clip.addEventListener('timeupdate', () => tl.setPlayhead(clip.currentTime * 1000));
    clip.addEventListener('seeked', () => tl.setPlayhead(clip.currentTime * 1000));

    $('#title').value = H.L.script.title;
    $('#title').oninput = (e) => { H.L.script.title = e.target.value; pushScript(); };
    $('#zoom').oninput = (e) => tl.setZoom(Number(e.target.value));
    $('#chars').innerHTML = charsHtml();
    $('#lines').innerHTML = linesHtml();
    $('#settings').innerHTML = settingsCardHtml(H.S);
    bindSettings($('#settings'));

    $('#addHere').onclick = () => {
      const t = clip.currentTime * 1000;
      const l = addLine(t, Math.min(H.S.video.durationMs, t + 2500));
      if (!l) return;
      refreshTimeline(); $('#lines').innerHTML = linesHtml(); selectLine(l.id); pushScript();
    };
    $('#addChar').onclick = () => {
      const sc = H.L.script;
      if (sc.characters.length >= LIMITS.maxCharacters) return toast('That is the maximum number of characters', 'warn');
      const c = { id: uid('c_'), name: `Character ${sc.characters.length + 1}`, color: CHARACTER_COLORS[sc.characters.length % CHARACTER_COLORS.length] };
      sc.characters.push(c);
      H.L.activeChar ||= c.id;
      $('#chars').innerHTML = charsHtml(); $('#lines').innerHTML = linesHtml(); refreshTimeline(); pushScript();
    };

    $('#chars').addEventListener('input', (e) => {
      const id = e.target.closest('.char-row')?.dataset.id;
      const c = H.L.script.characters.find((x) => x.id === id);
      if (!c || !e.target.dataset.cf) return;
      c[e.target.dataset.cf] = e.target.value;
      refreshTimeline(); pushScript();
    });
    $('#chars').addEventListener('change', (e) => {
      if (e.target.name === 'activechar') H.L.activeChar = e.target.closest('.char-row').dataset.id;
      if (e.target.dataset.cf === 'name') $('#lines').innerHTML = linesHtml();
    });
    $('#chars').addEventListener('click', (e) => {
      if (e.target.dataset.cact !== 'del') return;
      const id = e.target.closest('.char-row').dataset.id;
      const sc = H.L.script;
      const n = sc.lines.filter((l) => l.characterId === id).length;
      if (n && !confirm(`Delete this character and its ${n} line${n === 1 ? '' : 's'}?`)) return;
      sc.characters = sc.characters.filter((c) => c.id !== id);
      sc.lines = sc.lines.filter((l) => l.characterId !== id);
      if (H.L.activeChar === id) H.L.activeChar = sc.characters[0]?.id || null;
      $('#chars').innerHTML = charsHtml(); $('#lines').innerHTML = linesHtml(); refreshTimeline(); pushScript();
    });

    const lines = $('#lines');
    lines.addEventListener('focusin', (e) => { const id = e.target.closest('.line-row')?.dataset.id; if (id && id !== H.L.selectedLine) selectLine(id, { scroll: false }); });
    lines.addEventListener('input', (e) => {
      const f = e.target.dataset.f;
      const id = e.target.closest('.line-row')?.dataset.id;
      const l = H.L.script.lines.find((x) => x.id === id);
      if (!f || !l) return;
      if (f === 'text') { l.text = e.target.value; e.target.closest('.line-row').classList.toggle('warn', !l.text.trim()); }
      else if (f === 'characterId') { l.characterId = e.target.value; e.target.closest('.line-row').style.setProperty('--c', H.L.script.characters.find((c) => c.id === l.characterId)?.color); }
      else { const v = Math.round(Number(e.target.value) * 1000); if (Number.isFinite(v)) l[f] = Math.max(0, Math.min(H.S.video.durationMs, v)); }
      refreshTimeline(); pushScript();
    });
    lines.addEventListener('click', (e) => {
      const act_ = e.target.dataset.lact;
      const id = e.target.closest('.line-row')?.dataset.id;
      const l = H.L.script.lines.find((x) => x.id === id);
      if (!act_ || !l) return;
      const t = Math.round(clip.currentTime * 1000);
      if (act_ === 'setStart') l.startMs = Math.min(t, l.endMs - 150);
      else if (act_ === 'setEnd') l.endMs = Math.max(t, l.startMs + 150);
      else if (act_ === 'preview') { preview.play({ fromMs: l.startMs - 300, toMs: l.endMs + 300, original: true, onTick: (ms) => tl.setPlayhead(ms) }); return; }
      else if (act_ === 'del') { H.L.script.lines = H.L.script.lines.filter((x) => x.id !== id); $('#lines').innerHTML = linesHtml(); }
      syncRow(id); refreshTimeline(); pushScript();
    });

    $('#suggest').onclick = act(async () => {
      const btn = $('#suggest');
      btn.disabled = true; btn.textContent = 'Listening…';
      try {
        const mono = await ensureMono().catch(() => null);
        H.L.suggestions = mono ? detectSpeech(mono) : [];
        if (!mono) toast('This clip has no readable audio to analyse', 'warn');
        $('#suggestions').innerHTML = suggestionsHtml();
      } finally { btn.disabled = false; btn.textContent = 'Suggest line windows'; }
    });
    $('#suggestions').addEventListener('click', (e) => {
      const which = e.target.closest('[data-sg]')?.dataset.sg;
      if (which == null) return;
      const sc = H.L.script;
      if (!sc.characters.length) return toast('Add a character first', 'warn');
      const alt = $('#alt')?.checked;
      H.L.alternate = !!alt;
      const covered = (s) => sc.lines.some((l) => Math.min(l.endMs, s.endMs) - Math.max(l.startMs, s.startMs) > (s.endMs - s.startMs) * 0.5);
      const list = which === 'all' ? H.L.suggestions.filter((s) => !covered(s)) : [H.L.suggestions[Number(which)]];
      let ci = Math.max(0, sc.characters.findIndex((c) => c.id === H.L.activeChar));
      for (const s of list) {
        addLine(s.startMs, s.endMs, sc.characters[ci % sc.characters.length].id);
        if (alt) ci++;
      }
      $('#lines').innerHTML = linesHtml(); $('#suggestions').innerHTML = suggestionsHtml(); refreshTimeline(); pushScript();
    });

    $('#exportPack').onclick = () => {
      const pack = toPack({ title: H.L.script.title, video: H.S.video, characters: H.L.script.characters, lines: H.L.script.lines });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([JSON.stringify(pack, null, 2)], { type: 'application/json' }));
      a.download = `${(pack.title || 'scene').replace(/[^\w\- ]+/g, '').trim() || 'scene'}.dubscene.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    };
    $('#importPack').onclick = () => $('#packFile').click();
    $('#packFile').onchange = act(async (e) => {
      const f = fileOf(e.target);
      if (!f) return;
      const pack = parsePack(await f.text());
      if (H.L.script.lines.length && !confirm('Replace the current characters and lines with this script pack?')) return;
      const clean = sanitizeScript(pack, { durationMs: H.S.video.durationMs });
      if (pack.video?.durationMs && Math.abs(pack.video.durationMs - H.S.video.durationMs) > 1500) toast('This pack was made for a clip of a different length. Check the timings.', 'warn', 7000);
      Object.assign(H.L.script, { characters: clean.characters, lines: clean.lines });
      if (pack.title) { H.L.script.title = pack.title; $('#title').value = pack.title; }
      H.L.activeChar = clean.characters[0]?.id || null;
      $('#chars').innerHTML = charsHtml(); $('#lines').innerHTML = linesHtml(); refreshTimeline(); pushScript();
      toast(`Imported ${clean.lines.length} lines`, 'ok');
      e.target.value = '';
    });

    $('#next').onclick = act(async () => {
      const sc = H.L.script;
      if (!sc.characters.length || !sc.lines.length) return toast('Add at least one character and one line first', 'warn');
      const empty = sc.lines.filter((l) => !l.text.trim()).length;
      if (empty && !confirm(`${empty} line${empty === 1 ? ' has' : 's have'} no text, so players will see a blank teleprompter. Continue anyway?`)) return;
      preview.stop();
      await sendScript();
      await goPhase('CASTING');
    });
  },
  update() {
    // Settings/assets may change (uploads); the script itself is edited locally in this phase.
    patch($('#settings'), settingsCardHtml(H.S));
  },
  unmount() { preview?.stop(); tl = null; clip = null; clearTimeout(pushTimer); },
};
screens.SCRIPT.flush = flushScript;

// ---------------------------------------------------------------- boot
async function boot() {
  if (!H.code) { renderTop(); return renderStart(); }
  if (!H.token) {
    renderTop();
    app.innerHTML = `<section class="card center"><h2>This browser isn't hosting room ${esc(H.code)}</h2>
      <p class="muted">Only the browser that opened the room has the host key. You can join as a player instead.</p>
      <a class="btn primary" href="/play?room=${esc(H.code)}">Join as a player</a> <a class="btn" href="/host">Host a new room</a></section>`;
    return;
  }
  app.innerHTML = '<section class="card center"><div class="spinner" aria-hidden="true"></div><p class="muted">Connecting…</p></section>';
  try {
    H.ctx = await connectRoom({ role: 'host', code: H.code, hostToken: H.token }, {
      onState: (st) => { H.S = st; if (H.ctx) route(); },
      onConnection: (ok) => { const c = $('#conn'); if (c) c.hidden = ok; },
    });
    H.S = H.ctx.state;
    route();
  } catch (e) {
    renderTop();
    app.innerHTML = `<section class="card center"><h2>Couldn't open room ${esc(H.code)}</h2><p class="err">${esc(e.message)}</p>
      <p class="muted">Rooms are deleted after ${72} hours of inactivity.</p><a class="btn primary" href="/host">Host a new room</a></section>`;
  }
}
boot();
