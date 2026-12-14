import {
  $, esc, qs, store, toast, copyText, connectRoom, mediaUrl, mountPrefs, applyPrefs, phaseLabel,
} from './common.js';
import { fmtTime } from '/shared/scene.js';
import { PremierePlayer, addSubtitleTracks, creditsHtml } from './premiere.js';
import {
  P, video, preview, me, myChars, myLines, takeFor, send, act, mountClip, flushPending, resetMic,
} from './play-core.js';
import { showRecord, showMicTest, startLive } from './record.js';

applyPrefs();
const app = $('#app');
const params = qs();
const tag = (c) => (c ? `<span class="who" style="--c:${esc(c.color)}"><i></i>${esc(c.name)}</span>` : '');
const dot = (on) => `<span class="dot ${on ? 'on' : ''}" role="img" aria-label="${on ? 'online' : 'offline'}"></span>`;

// ---------------------------------------------------------------- top bar
function renderTop() {
  const top = $('#top');
  if (!top.dataset.ready) {
    top.dataset.ready = '1';
    top.innerHTML = `<a class="brand" href="/" aria-label="DubParty home">DubParty</a><span class="chip" id="phase"></span>
      <span class="grow"></span><span id="conn" class="conn" hidden>Reconnecting…</span><span id="prefs"></span>`;
    mountPrefs($('#prefs'));
  }
  if (P.S) $('#phase').textContent = `${P.S.code} · ${phaseLabel(P.S.phase)}`;
}

// ---------------------------------------------------------------- entry screens
function renderEnterCode() {
  app.innerHTML = `<section class="card center"><h1 class="marquee">Join a room</h1>
    <label class="field">Room code <input id="code" class="input code" maxlength="4" autocapitalize="characters" autocomplete="off" inputmode="text" aria-label="4-letter room code"></label>
    <button class="btn primary big" id="go">Continue</button></section>`;
  const input = $('#code');
  input.oninput = () => { input.value = input.value.toUpperCase().replace(/[^A-Z]/g, ''); };
  $('#go').onclick = () => { if (input.value.length === 4) location.href = `/play?room=${input.value}`; else toast('Enter the 4 letters on the host screen', 'warn'); };
  input.focus();
}

function renderJoinForm(code, message = '') {
  const last = store.get('dp_lastname', '');
  app.innerHTML = `<section class="card center"><h1 class="marquee">Room ${esc(code)}</h1>
    ${message ? `<p class="err">${esc(message)}</p>` : ''}
    <label class="field">Your name <input id="name" class="input" maxlength="24" autocomplete="nickname" value="${esc(last)}" aria-label="Your name"></label>
    <button class="btn primary big" id="go">Join</button>
    <p class="hint">Came back? Use the same name to get your characters and takes back.</p></section>`;
  const go = act(async () => {
    const name = $('#name').value.trim();
    if (!name) return toast('Please enter a name', 'warn');
    store.set('dp_lastname', name);
    await connect({ role: 'player', code, name });
  });
  $('#go').onclick = go;
  $('#name').onkeydown = (e) => { if (e.key === 'Enter') go(); };
  $('#name').focus();
}

function renderError(title, msg, extra = '') {
  app.innerHTML = `<section class="card center"><h2>${esc(title)}</h2><p class="err">${esc(msg)}</p>${extra}<a class="btn primary" href="/play">Enter another code</a></section>`;
}

// ---------------------------------------------------------------- connect
async function connect(join) {
  try {
    P.ctx = await connectRoom(join, {
      onState: (st) => { P.S = st; if (P.ctx) onState(); },
      onConnection: (ok) => { const c = $('#conn'); if (c) c.hidden = ok; if (ok && P.ctx) flushPending(); },
    });
  } catch (e) {
    if (join.token && !P.asHost && /no longer valid/i.test(e.message)) {
      store.del(`dp_player_${P.code}`);
      return renderJoinForm(P.code, e.message);
    }
    if (join.name) throw e;
    return renderError(`Couldn't open room ${P.code}`, e.message);
  }
  P.S = P.ctx.state;
  P.you = P.ctx.you;
  P.token = P.you.token;
  if (!P.asHost) store.set(`dp_player_${P.code}`, { token: P.token, name: P.you.name });
  P.mic.tested = sessionStorage.getItem('dp_mictested') === '1';
  onState();
  flushPending();
}

async function boot() {
  const code = (params.get('room') || '').toUpperCase();
  renderTop();
  if (!code) return renderEnterCode();
  P.code = code;
  P.asHost = params.get('host') === '1';
  app.innerHTML = '<section class="card center"><div class="spinner" aria-hidden="true"></div><p class="muted">Joining…</p></section>';
  if (P.asHost) {
    const hostToken = store.get(`dp_host_${code}`);
    if (!hostToken) return renderError('This browser is not hosting that room', 'Open this page from the browser you used to create the room.');
    return connect({ role: 'player', code, asHost: true, hostToken });
  }
  const urlToken = params.get('t');
  const saved = store.get(`dp_player_${code}`);
  if (urlToken) return connect({ role: 'player', code, token: urlToken });
  if (saved?.token) return connect({ role: 'player', code, token: saved.token });
  renderJoinForm(code);
}

// ---------------------------------------------------------------- state -> screen
let lastLiveAt = 0;
function onState() {
  const S = P.S;
  if (S.video?.ready && !video.src) video.src = mediaUrl(P.code, 'video', P.token);
  // table read invitation
  if (S.live?.active && S.live.at !== lastLiveAt && S.phase === 'RECORDING' && myLines().length && !P.ui.busy) {
    lastLiveAt = S.live.at;
    startLive(S.live.at);
    return;
  }
  if (!S.live?.active) lastLiveAt = 0;
  render();
}

function render() {
  const S = P.S;
  if (!S) return;
  renderTop();
  if (P.ui.busy) return; // recording / editing / mic test own the screen
  if (S.phase === 'PREMIERE' && P.prem) { P.prem.update(); return; }
  if (S.phase !== 'PREMIERE' && P.prem) { P.prem.dispose(); P.prem = null; }
  if (P.ui.screen === 'mic') { P.ui.screen = null; showMicTest(); return; }
  if (P.ui.screen === 'cast' && ['CASTING', 'RECORDING'].includes(S.phase)) return screens.cast();
  P.ui.screen = null;
  ({ SETUP: screens.lobby, SCRIPT: screens.lobby, CASTING: screens.cast, RECORDING: screens.booth, REVIEW: screens.booth, MIXING: screens.mixing, PREMIERE: screens.premiere }[S.phase] || screens.lobby)();
}
P.render = render;

const playersHtml = () => P.S.players.filter((p) => !p.isHost || p.connected).map((p) => `<li>${dot(p.connected)} ${esc(p.name)}${p.id === P.you.id ? ' <span class="muted">(you)</span>' : ''}</li>`).join('');

// ---------------------------------------------------------------- screens
const screens = {
  lobby() {
    app.innerHTML = `<section class="card center"><h1 class="marquee">You're in, ${esc(P.you.name)}</h1>
      <p class="lede">${P.S.phase === 'SETUP' ? 'The host is choosing a clip.' : 'The host is writing the script.'} Hang tight: you'll pick a character next.</p>
      <h3>In the room</h3><ul class="plain">${playersHtml()}</ul>
      <button class="btn small ghost" id="copyMine">Copy my personal link</button>
      <p class="hint">Use it to come back from another device.</p></section>`;
    $('#copyMine').onclick = () => copyText(`${location.origin}/play?room=${P.code}&t=${P.token}`, 'Personal link copied');
  },

  cast() {
    const S = P.S;
    const stubs = S.characters.map((c) => {
      const mine = c.playerId === P.you.id;
      const owner = c.playerId && !mine ? S.players.find((p) => p.id === c.playerId) : null;
      const n = S.lines.filter((l) => l.characterId === c.id).length;
      const first = S.lines.find((l) => l.characterId === c.id)?.text || '';
      return `<button class="stub ${mine ? 'mine' : ''}" style="--c:${esc(c.color)}" data-claim="${esc(c.id)}" ${owner ? 'disabled' : ''}
        aria-pressed="${mine}">
        <span class="stub-main"><strong>${esc(c.name)}</strong><span class="muted">${n} line${n === 1 ? '' : 's'}</span>
        <em>${first ? `“${esc(first.slice(0, 60))}${first.length > 60 ? '…' : ''}”` : ''}</em></span>
        <span class="stub-state">${mine ? 'Yours. Tap to give back' : owner ? `${esc(owner.name)} has this` : 'Tap to claim'}</span></button>`;
    }).join('');
    const mineN = myChars().length;
    app.innerHTML = `<section class="card"><h2>Pick your characters</h2>
      <p class="hint">Claim one or more. First come, first served. The host can also assign them.</p>
      <div class="stubs">${stubs}</div></section>
      <div class="actions">${P.S.phase === 'RECORDING' ? '<button class="btn" id="toBooth">Back to my booth</button>' : ''}
      <button class="btn" id="testMic">Test my microphone</button></div>
      ${mineN ? '' : '<p class="hint center">No character yet. You can still watch along.</p>'}`;
    $('.stubs').onclick = act(async (e) => {
      const b = e.target.closest('[data-claim]');
      if (!b || b.disabled) return;
      const id = b.dataset.claim;
      const c = S.characters.find((x) => x.id === id);
      await send(c.playerId === P.you.id ? 'cast:release' : 'cast:claim', { characterId: id });
    });
    $('#testMic').onclick = () => { P.ui.screen = 'mic'; render(); };
    $('#toBooth')?.addEventListener('click', () => { P.ui.screen = null; render(); });
  },

  booth() {
    const S = P.S;
    const lines = myLines();
    const done = lines.filter((l) => takeFor(l.id)).length;
    const redo = lines.filter((l) => takeFor(l.id)?.redo).length;
    const cards = lines.map((l) => {
      const c = S.characters.find((x) => x.id === l.characterId);
      const t = takeFor(l.id);
      return `<article class="line-card ${t?.redo ? 'redo' : ''}" style="--c:${esc(c.color)}">
        <div class="lc-head">${tag(c)}<span class="muted">${fmtTime(l.startMs)}</span>
          ${t ? (t.redo ? '<span class="chip warn">Host asked for a redo</span>' : '<span class="chip ok">Recorded</span>') : '<span class="chip">Not yet</span>'}</div>
        <p class="lc-text">${esc(l.text) || '<em class="muted">(no text)</em>'}</p>
        <div class="row wrap">
          <button class="btn ${t && !t.redo ? '' : 'primary'}" data-rec="${esc(l.id)}">${t ? 'Record again' : 'Record'}</button>
          ${t ? `<button class="btn ghost" data-adjust="${esc(l.id)}">Listen and adjust</button>` : ''}</div></article>`;
    }).join('');
    app.innerHTML = `<section class="card">
        <div class="row"><h2 class="grow">Your lines</h2><span class="chip">${done} of ${lines.length} recorded</span></div>
        ${S.phase === 'REVIEW' ? '<p class="notice">The host is reviewing. You can still record again if they ask for a redo.</p>' : ''}
        ${redo ? `<p class="notice warn">The host asked for ${redo} redo${redo === 1 ? '' : 's'}. They're marked below.</p>` : ''}
        ${S.live?.active ? '<p class="notice">A table read is running. It will start on your screen automatically.</p>' : ''}
        ${P.mic.tested ? '' : '<div class="notice"><p>Check your microphone before you start so nothing surprises you mid-line.</p><button class="btn" id="testMic">Test my microphone</button></div>'}
        ${lines.length ? `<div class="stack">${cards}</div>` : '<p class="lede">You don\'t have a character yet.</p><button class="btn primary big" id="claim">Choose a character</button>'}
      </section>
      <div class="actions">${lines.length ? '<button class="btn ghost" id="claim2">Change characters</button>' : ''}${P.mic.tested ? '<button class="btn ghost" id="testMic2">Mic check</button>' : ''}</div>
      <p class="hint center">Everything you record is saved on this device first, then uploaded.</p>`;
    const mic = () => { P.ui.screen = 'mic'; render(); };
    $('#testMic')?.addEventListener('click', mic);
    $('#testMic2')?.addEventListener('click', mic);
    const claim = () => { P.ui.screen = 'cast'; render(); };
    $('#claim')?.addEventListener('click', claim);
    $('#claim2')?.addEventListener('click', claim);
    app.querySelectorAll('[data-rec]').forEach((b) => { b.onclick = act(() => showRecord(S.lines.find((l) => l.id === b.dataset.rec))); });
    app.querySelectorAll('[data-adjust]').forEach((b) => { b.onclick = act(() => showRecord(S.lines.find((l) => l.id === b.dataset.adjust), takeFor(b.dataset.adjust))); });
  },

  mixing() {
    const m = P.S.mix;
    app.innerHTML = `<section class="card center mixing"><h2>The host is mixing your dub</h2>
      <div class="progress big"><i style="width:${Math.round(m.progress * 100)}%"></i></div>
      <p><strong>${Math.round(m.progress * 100)}%</strong> <span class="muted">${esc(m.stage)}</span></p>
      <p class="hint">The premiere starts here automatically when it's ready.</p></section>`;
  },

  premiere() { mountPremiere(); },
};

// ---------------------------------------------------------------- premiere
function mountPremiere() {
  const S = P.S;
  const f = S.mix.final;
  app.innerHTML = `<section class="cinema small">
    <div class="marquee-sign"><h1>${esc(S.title)}</h1></div>
    <div class="screen-frame"><video id="pv" playsinline preload="auto" aria-label="The finished dub"></video><audio id="pa" preload="auto"></audio>
      <div class="credits" id="credits" hidden></div>
      <div class="join-premiere" id="joinprem"><p>The premiere is ready.</p>
        <button class="btn primary big" id="withSound">Join with sound</button><button class="btn" id="muted">Join muted</button></div>
      <button class="tap" id="tap" hidden>Tap to start the picture and sound</button></div>
    <div class="controls"><button class="btn ghost" id="pCC" aria-pressed="false">Captions</button>
      <button class="btn ghost" id="pMute" aria-pressed="false">Mute</button></div>
    <p class="muted center" id="pstatus"></p></section>
    <section class="card"><h3>Keep it</h3><div class="row wrap">
      <a class="btn" href="/api/rooms/${esc(P.code)}/download?t=${encodeURIComponent(P.token)}" download>Download${f.hasVideo ? '' : ' (audio only)'}</a>
      <button class="btn ghost" id="share">Copy my room link</button></div></section>`;
  const v = $('#pv');
  const a = $('#pa');
  const ver = `&v=${S.mix.version}`;
  const media = f.hasVideo ? v : a;
  if (f.hasVideo) v.src = mediaUrl(P.code, 'final', P.token, ver);
  else { v.src = mediaUrl(P.code, 'video', P.token); v.muted = true; a.src = mediaUrl(P.code, 'dub', P.token, ver); }
  const caps = addSubtitleTracks(v, { code: P.code, auth: `t=${encodeURIComponent(P.token)}`, mode: S.mix.settings?.subtitleMode || S.settings.subtitleMode, hasOriginal: !!S.subs });
  $('#pCC').setAttribute('aria-pressed', String(caps.isOn()));
  $('#pCC').onclick = () => { const on = !caps.isOn(); caps.setCaptions(on); $('#pCC').setAttribute('aria-pressed', String(on)); };

  const state = { joined: false, lastSeq: -1 };
  const pl = new PremierePlayer({
    video: v, audio: f.hasVideo ? null : a, clock: P.ctx.clock,
    onNeedGesture: () => { $('#tap').hidden = false; },
    onEnded: () => { $('#credits').innerHTML = creditsHtml(P.S.title, P.S.mix.credits); $('#credits').hidden = false; },
  });
  $('#tap').onclick = () => { $('#tap').hidden = true; pl.retry(); };
  const join = async (sound) => {
    media.muted = !sound;
    // Prime playback inside the tap so later scheduled play() calls are allowed (iOS/Safari).
    await Promise.allSettled([v.play(), f.hasVideo ? null : a.play()].filter(Boolean));
    v.pause(); a.pause();
    state.joined = true;
    $('#joinprem').hidden = true;
    $('#pMute').setAttribute('aria-pressed', String(!sound));
    $('#pMute').textContent = sound ? 'Mute' : 'Unmute';
    pl.seq = -1;
    pl.apply(P.S.premiere);
    update();
  };
  $('#withSound').onclick = act(() => join(true));
  $('#muted').onclick = act(() => join(false));
  $('#pMute').onclick = () => { media.muted = !media.muted; $('#pMute').setAttribute('aria-pressed', String(media.muted)); $('#pMute').textContent = media.muted ? 'Unmute' : 'Mute'; };
  $('#share').onclick = () => copyText(`${location.origin}/play?room=${P.code}`, 'Room link copied');

  function update() {
    const pr = P.S.premiere;
    if (state.joined && pr.seq !== state.lastSeq) {
      state.lastSeq = pr.seq;
      if (pr.state === 'playing') $('#credits').hidden = true;
      pl.apply(pr);
    }
    $('#pstatus').textContent = !state.joined ? '' : pr.state === 'playing' ? 'Now playing, together.' : pr.state === 'paused' ? 'Paused by the host.' : 'Waiting for the host to press play…';
  }
  P.prem = { update, dispose: () => pl.dispose() };
  update();
}

boot();
window.addEventListener('pagehide', () => resetMic());
