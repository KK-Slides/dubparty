// Host screens for the live part of the game: casting, recording, review, mixing and the premiere.
import { $, $$, esc, toast, copyText, api, upload, mediaUrl, sleep } from './common.js';
import { fmtTime } from '/shared/scene.js';
import { H, screens, send, act, patch, goPhase, char, player, takeFor, joinUrl, watchUrl, charTag, dot } from './host-core.js';
import { settingsCardHtml, bindSettings } from './host-settings.js';
import { ClipPreview, getTakeSamples } from './playback.js';
import { PremierePlayer, addSubtitleTracks, creditsHtml } from './premiere.js';
import { runMix } from './mixer.js';

const app = $('#app');
const personalLink = (token) => `${location.origin}/play?room=${H.code}&t=${token}`;
const fmtDate = (ms) => new Date(ms).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });

// ---------------------------------------------------------------- shared pieces
function playersHtml() {
  const list = H.S.players;
  if (!list.length) return '<p class="muted">Nobody has joined yet.</p>';
  return list.map((p) => {
    const n = H.S.characters.filter((c) => c.playerId === p.id).length;
    return `<div class="player-row">${dot(p.connected)}<strong class="grow">${esc(p.name)}${p.isHost ? ' (you)' : ''}</strong>
      <span class="muted">${n} character${n === 1 ? '' : 's'}</span>
      ${p.isHost ? '' : `<button class="btn small ghost" data-link="${esc(p.token)}" title="Personal link for recording on their own time">Copy link</button>`}</div>`;
  }).join('');
}

function bindLinkCopy(root) {
  root.addEventListener('click', (e) => {
    const t = e.target.closest('[data-link]')?.dataset.link;
    if (t) copyText(personalLink(t), 'Personal link copied');
  });
}

function boardHtml(review) {
  const S = H.S;
  if (!S.lines.length) return '<p class="muted">No lines.</p>';
  return S.lines.map((l, i) => {
    const c = char(l.characterId);
    const owner = c?.playerId ? player(c.playerId) : null;
    const t = takeFor(l.id);
    const status = t
      ? (t.redo ? '<span class="chip warn">Redo requested</span>' : t.muted ? '<span class="chip">Muted</span>' : `<span class="chip ok">Recorded ${(t.durationMs / 1000).toFixed(1)}s</span>`)
      : '<span class="chip">Waiting</span>';
    const acts = review && t ? `<div class="acts">
        <button class="btn small" data-a="play" data-id="${esc(l.id)}">Play</button>
        <button class="btn small ghost" data-a="mute" data-id="${esc(t.id)}">${t.muted ? 'Unmute' : 'Mute'}</button>
        <button class="btn small ghost" data-a="redo" data-id="${esc(t.id)}">${t.redo ? 'Cancel redo' : 'Ask for a redo'}</button>
        <label class="nudge">Nudge <input class="input narrow" type="number" step="10" min="-1000" max="1000" value="${t.nudgeMs}" data-a="nudge" data-id="${esc(t.id)}" aria-label="Timing nudge in milliseconds"> ms</label></div>` : '';
    return `<div class="board-row ${t?.redo ? 'redo' : ''}" style="--c:${esc(c?.color || '#999')}">
      <div class="b-head">${charTag(c)}<span class="muted">${fmtTime(l.startMs)}</span>
        <span class="muted">${owner ? `${dot(owner.connected)} ${esc(owner.name)}` : 'unassigned'}</span>${status}</div>
      <p class="b-text">${esc(l.text) || '<em class="muted">(no text)</em>'}</p>${acts}</div>`;
  }).join('');
}

// ---------------------------------------------------------------- CASTING
screens.CASTING = {
  mount() {
    app.innerHTML = `<div class="two-col">
      <section class="card invite">
        <h2>Invite your friends</h2>
        <button class="bigcode" id="bigcode" title="Copy the join link" aria-label="Room code ${esc(H.code)}. Press to copy the join link.">${esc(H.code)}</button>
        <p>Everyone opens <strong>${esc(location.host)}/play</strong> on their phone or laptop and types the code. Or send them the link.</p>
        <button class="btn" id="copyJoin">Copy join link</button>
        <h3>Players</h3><div id="players"></div>
        <h3>Invite someone for later</h3>
        <p class="hint">Create a personal link for a friend who will record on their own time. It works any time while the room is open.</p>
        <div class="row"><input id="newPlayer" class="input grow" placeholder="Their name" maxlength="24" aria-label="Name for the personal link"><button class="btn" id="addPlayer">Create link</button></div>
      </section>
      <section class="card"><h2>Who voices whom</h2><div id="cast"></div>
        <p class="hint">Players can also claim characters on their own phones. Leave one open to voice it yourself.</p></section>
    </div>
    <div class="actions"><button class="btn ghost" id="back">Back to script</button><button class="btn primary big" id="start">Start recording</button></div>`;
    $('#bigcode').onclick = $('#copyJoin').onclick = () => copyText(joinUrl(), 'Join link copied');
    bindLinkCopy($('#players'));
    $('#cast').addEventListener('change', act(async (e) => {
      const id = e.target.dataset.cast;
      if (id) await send('cast:assign', { characterId: id, playerId: e.target.value || null });
    }));
    $('#addPlayer').onclick = act(async () => {
      const input = $('#newPlayer');
      const r = await send('player:add', { name: input.value });
      input.value = '';
      await copyText(personalLink(r.player.token), `Link for ${r.player.name} copied`);
    });
    $('#back').onclick = act(() => goPhase('SCRIPT'));
    $('#start').onclick = act(async () => {
      const open = H.S.characters.filter((c) => !c.playerId).length;
      if (open && !confirm(`${open} character${open === 1 ? ' has' : 's have'} nobody yet. Players can still claim them while recording. Start anyway?`)) return;
      await goPhase('RECORDING');
    });
  },
  update() {
    patch($('#players'), playersHtml());
    const S = H.S;
    const hostP = S.players.find((p) => p.isHost);
    const opts = (cur) => `<option value="">Nobody yet</option>${S.players.map((p) => `<option value="${esc(p.id)}" ${p.id === cur ? 'selected' : ''}>${esc(p.name)}${p.isHost ? ' (me)' : ''}</option>`).join('')}${hostP ? '' : '<option value="host">Me (host)</option>'}`;
    patch($('#cast'), S.characters.map((c) => `<div class="cast-row" style="--c:${esc(c.color)}">${charTag(c)}
      <span class="muted">${S.lines.filter((l) => l.characterId === c.id).length} lines</span>
      <select class="select" data-cast="${esc(c.id)}" aria-label="Who voices ${esc(c.name)}">${opts(c.playerId)}</select></div>`).join(''));
  },
};

// ---------------------------------------------------------------- RECORDING
let liveSeen = 0;
let liveRaf = 0;
screens.RECORDING = {
  mount() {
    liveSeen = 0;
    app.innerHTML = `<div class="two-col">
      <section class="card"><div class="row"><h2 class="grow">Recording board</h2><span id="tally" class="chip"></span></div><div id="board" class="board"></div></section>
      <aside class="stack">
        <section class="card" id="hostbooth"></section>
        <section class="card"><h3>Live table read</h3>
          <p class="hint">Everyone's device plays the clip together and records their own lines as they come up. Great for a first run, and you can still redo any line afterwards.</p>
          <button class="btn primary" id="tableread">Start table read</button></section>
        <section class="card"><h3>Players</h3><div id="players"></div>
          <p class="hint">Room code <strong>${esc(H.code)}</strong>. Open until <strong id="exp"></strong>.</p>
          <div class="row wrap"><button class="btn small" id="copyJoin">Copy join link</button><button class="btn small ghost" id="extend">Keep room 72 more hours</button></div></section>
      </aside></div>
    <section class="card livepane" id="livepane" hidden>
      <div class="clipwrap"><video id="livevid" muted playsinline preload="auto" aria-label="Table read playback"></video></div>
      <p class="livecap" id="livecap" aria-live="polite"></p>
      <button class="btn" id="liveStop">Stop table read</button></section>
    <div class="actions"><button class="btn ghost" id="back">Back to casting</button><button class="btn primary big" id="toReview">Go to review</button></div>`;
    bindLinkCopy($('#players'));
    $('#copyJoin').onclick = () => copyText(joinUrl(), 'Join link copied');
    $('#extend').onclick = act(async () => { await send('room:extend'); toast('Room extended', 'ok'); });
    $('#back').onclick = act(() => goPhase('CASTING'));
    $('#toReview').onclick = act(async () => {
      const missing = H.S.lines.length - H.S.takes.length;
      if (missing && !confirm(`${missing} line${missing === 1 ? ' has' : 's have'} no take yet. You can come back to recording from the review screen. Continue?`)) return;
      await goPhase('REVIEW');
    });
    $('#tableread').onclick = act(() => send(H.S.live.active ? 'live:stop' : 'live:start'));
    $('#liveStop').onclick = act(() => send('live:stop'));
  },
  update() {
    const S = H.S;
    patch($('#board'), boardHtml(false));
    patch($('#players'), playersHtml());
    $('#tally').textContent = `${S.takes.length} of ${S.lines.length} lines recorded`;
    $('#exp').textContent = fmtDate(S.expiresAt);
    $('#tableread').textContent = S.live.active ? 'Stop table read' : 'Start table read';
    const hp = S.players.find((p) => p.isHost);
    const mine = hp ? S.characters.filter((c) => c.playerId === hp.id) : [];
    patch($('#hostbooth'), mine.length
      ? `<h3>Your characters</h3><p>${mine.map(charTag).join(' ')}</p><a class="btn primary" href="/play?room=${esc(H.code)}&host=1" target="_blank" rel="noopener">Open my recording booth</a>`
      : '<h3>Voicing a character yourself?</h3><p class="hint">Assign one to "Me (host)" on the casting screen, then open your booth here.</p>');
    liveHost();
  },
  unmount() { stopLiveHost(); },
};

function liveHost() {
  const S = H.S;
  const pane = $('#livepane');
  if (!pane) return;
  if (S.live.active && liveSeen !== S.live.at) {
    liveSeen = S.live.at;
    pane.hidden = false;
    startLiveHost(S.live.at);
  } else if (!S.live.active && !pane.hidden) stopLiveHost();
}

function startLiveHost(at) {
  const v = $('#livevid');
  const cap = $('#livecap');
  cancelAnimationFrame(liveRaf);
  if (!v.src) v.src = mediaUrl(H.code, 'video', H.token);
  v.pause(); v.currentTime = 0; v.muted = true;
  let started = false;
  v.onended = () => send('live:stop').catch(() => {});
  const tick = () => {
    if (!H.S.live.active) return;
    const wait = at - H.ctx.clock.now();
    if (!started) {
      if (wait > 0) cap.textContent = `Table read starts in ${Math.ceil(wait / 1000)}…`;
      else { started = true; v.play().catch(() => {}); }
    } else {
      const t = v.currentTime * 1000;
      const l = H.S.lines.find((x) => t >= x.startMs && t <= x.endMs);
      const c = l && char(l.characterId);
      cap.innerHTML = l ? `${charTag(c)} ${esc(l.text)}` : '&nbsp;';
    }
    liveRaf = requestAnimationFrame(tick);
  };
  tick();
}
function stopLiveHost() {
  cancelAnimationFrame(liveRaf);
  const v = $('#livevid');
  if (v) { v.pause(); v.onended = null; }
  const pane = $('#livepane');
  if (pane) pane.hidden = true;
  liveSeen = 0;
}

// ---------------------------------------------------------------- REVIEW
let preview = null;
function mixCardHtml() {
  const S = H.S;
  const audible = S.takes.filter((t) => !t.muted).length;
  const silent = S.lines.length - audible;
  const fresh = S.mix.status === 'done' && !S.mixStale;
  return `<h3>Mix</h3>
    ${S.mix.error ? `<p class="err">The last mix failed: ${esc(S.mix.error)}</p>` : ''}
    <p>${audible} of ${S.lines.length} lines will be heard.${silent > 0 ? ` <span class="muted">The other ${silent} will be silent${S.settings.originalAudio === 'mute' ? ' (the original soundtrack is muted)' : ''}.</span>` : ''}</p>
    ${settingsCardHtml(S, { full: false })}
    <div class="row wrap"><button class="btn primary big" id="mix" ${audible ? '' : 'disabled'}>${S.mix.status === 'done' ? 'Mix again' : 'Mix the dub'}</button>
    ${fresh ? '<button class="btn" id="toPremiere">Back to the premiere</button>' : ''}</div>
    <p class="hint">The mix runs in this browser tab and takes a minute or so. Keep this tab open.</p>`;
}

screens.REVIEW = {
  mount() {
    app.innerHTML = `<div class="two-col wide-left">
      <section class="card"><div class="row"><h2 class="grow">Review</h2><button class="btn small" id="playAll">Play the whole dub</button></div>
        <div class="clipwrap"><video id="rvid" playsinline preload="auto" aria-label="Preview"></video></div>
        <div id="board" class="board"></div></section>
      <aside class="stack"><section class="card" id="mixcard"></section></aside></div>
    <div class="actions"><button class="btn ghost" id="back">Back to recording</button><button class="btn ghost" id="toScript">Edit the script</button></div>`;
    const v = $('#rvid');
    v.src = mediaUrl(H.code, 'video', H.token);
    preview = new ClipPreview(v);
    bindSettings($('#mixcard'));
    $('#mixcard').addEventListener('click', act(async (e) => {
      if (e.target.id === 'mix') await beginMix();
      if (e.target.id === 'toPremiere') await goPhase('PREMIERE');
    }));
    $('#back').onclick = act(() => goPhase('RECORDING'));
    $('#toScript').onclick = act(() => goPhase('SCRIPT'));
    $('#playAll').onclick = act(async () => {
      const btn = $('#playAll');
      btn.disabled = true;
      try {
        const takes = [];
        for (const t of H.S.takes.filter((x) => !x.muted)) takes.push({ samples: await getTakeSamples(H.code, t, H.token), take: t });
        await preview.play({ fromMs: 0, toMs: H.S.video.durationMs, takes });
      } finally { btn.disabled = false; }
    });
    $('#board').addEventListener('click', act(async (e) => {
      const a = e.target.dataset.a;
      const id = e.target.dataset.id;
      if (a === 'play') {
        const l = H.S.lines.find((x) => x.id === id);
        const t = takeFor(id);
        const takes = t && !t.muted ? [{ samples: await getTakeSamples(H.code, t, H.token), take: t }] : [];
        await preview.play({ fromMs: Math.max(0, l.startMs - 1500), toMs: l.endMs + 800, takes });
      } else if (a === 'mute') {
        await send('take:update', { takeId: id, patch: { muted: !H.S.takes.find((t) => t.id === id).muted } });
      } else if (a === 'redo') {
        await send('take:update', { takeId: id, patch: { redo: !H.S.takes.find((t) => t.id === id).redo } });
      }
    }));
    $('#board').addEventListener('change', act(async (e) => {
      if (e.target.dataset.a === 'nudge') await send('take:update', { takeId: e.target.dataset.id, patch: { nudgeMs: Number(e.target.value) } });
    }));
  },
  update() {
    patch($('#board'), boardHtml(true));
    patch($('#mixcard'), mixCardHtml());
  },
  unmount() { preview?.stop(); },
};

// ---------------------------------------------------------------- MIXING
let mixing = false;
async function beginMix() {
  if (mixing) return;
  await goPhase('MIXING');
  runLocalMix();
}

async function runLocalMix() {
  if (mixing) return;
  mixing = true;
  let lastSent = 0;
  const show = (p, stage) => {
    const bar = $('#mixbar');
    if (bar) bar.style.width = `${Math.round(p * 100)}%`;
    const st = $('#mixstage');
    if (st) st.textContent = stage;
    const pct = $('#mixpct');
    if (pct) pct.textContent = `${Math.round(p * 100)}%`;
  };
  try {
    const res = await runMix({
      room: H.S, code: H.code, token: H.token,
      upload: (kind, blob, ext, onP) => upload(`/api/rooms/${H.code}/final/${kind}?ext=${ext}`, blob, { token: H.token, contentType: blob.type, onProgress: onP }),
      onProgress: (p, stage) => {
        show(p, stage);
        const now = Date.now();
        if (now - lastSent > 700) { lastSent = now; H.ctx.socket.emit('mix:progress', { progress: p, stage }); }
      },
    });
    await send('mix:done', res);
  } catch (e) {
    console.error(e);
    toast(`The mix failed: ${e.message}`, 'err', 9000);
    await send('mix:fail', { error: e.message }).catch(() => {});
  } finally { mixing = false; }
}

screens.MIXING = {
  mount() {
    app.innerHTML = `<section class="card center mixing"><h2>Mixing your dub</h2>
      <div class="progress big" role="progressbar" aria-valuemin="0" aria-valuemax="100"><i id="mixbar"></i></div>
      <p><strong id="mixpct">0%</strong> <span id="mixstage" class="muted"></span></p>
      <p class="hint">Your browser is doing the work. Keep this tab open: closing it stops the mix.</p>
      <div id="mixrestart" hidden><p class="err">This browser isn't running the mix anymore (the page was reloaded).</p>
        <button class="btn primary" id="restart">Restart the mix</button> <button class="btn" id="cancel">Back to review</button></div></section>`;
    $('#restart').onclick = act(async () => { runLocalMix(); });
    $('#cancel').onclick = act(() => goPhase('REVIEW'));
  },
  update() {
    $('#mixrestart').hidden = mixing || H.S.mix.status !== 'running';
    if (!mixing) {
      $('#mixbar').style.width = `${Math.round(H.S.mix.progress * 100)}%`;
      $('#mixstage').textContent = H.S.mix.stage;
      $('#mixpct').textContent = `${Math.round(H.S.mix.progress * 100)}%`;
    }
  },
};

// ---------------------------------------------------------------- PREMIERE
let pp = null;
let lastSeq = -1;
screens.PREMIERE = {
  mount() {
    const S = H.S;
    const f = S.mix.final;
    const dur = S.video.durationMs / 1000;
    app.innerHTML = `<section class="cinema">
      <div class="marquee-sign"><h1>${esc(S.title)}</h1><p>Now showing: the group dub</p></div>
      <div class="screen-frame"><video id="pv" playsinline preload="auto" aria-label="The finished dub"></video><audio id="pa" preload="auto"></audio>
        <div class="credits" id="credits" hidden></div>
        <button class="tap" id="tap" hidden>Tap to start the picture and sound</button></div>
      <div class="controls">
        <button class="btn primary big" id="pPlay">Play for everyone</button>
        <button class="btn" id="pPause">Pause</button>
        <button class="btn" id="pReplay">Replay</button>
        <input type="range" id="pSeek" min="0" max="${dur}" step="0.1" value="0" aria-label="Seek (moves everyone)">
        <button class="btn ghost" id="pCC" aria-pressed="false">Captions</button>
        <button class="btn ghost" id="pMute" aria-pressed="false">Mute here</button></div>
      <p class="muted center" id="here"></p></section>
    <section class="card"><h3>Keep it</h3><div class="row wrap">
      <a class="btn primary" id="dl" href="/api/rooms/${esc(H.code)}/download?t=${encodeURIComponent(H.token)}" download>Download the dub${f.hasVideo ? ` (.${esc(f.ext)})` : ' (audio only)'}</a>
      <button class="btn" id="copyWatch">Copy rewatch link</button>
      <button class="btn ghost" id="toReview">Back to review</button>
      <button class="btn ghost" id="extend">Keep room 72 more hours</button></div>
      <p class="hint">Anyone with the rewatch link can watch and download the dub until the room expires on ${esc(fmtDate(S.expiresAt))}.
      ${f.hasVideo ? '' : '<br>The video engine was not available on this device, so the premiere plays the clip with the dub audio alongside, and the download is audio only.'}</p></section>`;

    const v = $('#pv');
    const a = $('#pa');
    const ver = `&v=${S.mix.version}`;
    if (f.hasVideo) v.src = mediaUrl(H.code, 'final', H.token, ver);
    else { v.src = mediaUrl(H.code, 'video', H.token); v.muted = true; a.src = mediaUrl(H.code, 'dub', H.token, ver); }
    const mode = S.mix.settings?.subtitleMode || S.settings.subtitleMode;
    const caps = addSubtitleTracks(v, { code: H.code, auth: `t=${encodeURIComponent(H.token)}`, mode, hasOriginal: !!S.subs });
    $('#pCC').setAttribute('aria-pressed', String(caps.isOn()));
    $('#pCC').onclick = () => { const on = !caps.isOn(); caps.setCaptions(on); $('#pCC').setAttribute('aria-pressed', String(on)); };

    pp = new PremierePlayer({
      video: v, audio: f.hasVideo ? null : a, clock: H.ctx.clock,
      onNeedGesture: () => { $('#tap').hidden = false; },
      onEnded: () => { $('#credits').innerHTML = creditsHtml(H.S.title, H.S.mix.credits); $('#credits').hidden = false; },
    });
    $('#tap').onclick = () => { $('#tap').hidden = true; pp.retry(); };
    $('#pMute').onclick = () => { const m = !(f.hasVideo ? v.muted : a.muted); (f.hasVideo ? v : a).muted = m; $('#pMute').setAttribute('aria-pressed', String(m)); $('#pMute').textContent = m ? 'Unmute here' : 'Mute here'; };

    const cmd = (action, pos = 0) => send('premiere:cmd', { action, pos });
    $('#pPlay').onclick = act(() => cmd('play', v.ended || v.currentTime >= (v.duration || 0) - 0.3 ? 0 : v.currentTime));
    $('#pPause').onclick = act(() => cmd('pause', v.currentTime));
    $('#pReplay').onclick = act(() => cmd('replay'));
    let scrubbing = false;
    $('#pSeek').oninput = () => { scrubbing = true; };
    $('#pSeek').onchange = act(async () => { await cmd('seek', Number($('#pSeek').value)); scrubbing = false; });
    v.addEventListener('timeupdate', () => { if (!scrubbing) $('#pSeek').value = v.currentTime; });
    $('#copyWatch').onclick = () => copyText(watchUrl(), 'Rewatch link copied');
    $('#toReview').onclick = act(() => goPhase('REVIEW'));
    $('#extend').onclick = act(async () => { await send('room:extend'); toast('Room extended', 'ok'); });
    lastSeq = -1;
  },
  update() {
    const S = H.S;
    if (S.premiere.seq !== lastSeq) {
      lastSeq = S.premiere.seq;
      if (S.premiere.state === 'playing') $('#credits').hidden = true;
      pp.apply(S.premiere);
    }
    const playing = S.premiere.state === 'playing';
    $('#pPlay').disabled = playing;
    $('#pPause').disabled = !playing;
    const here = S.players.filter((p) => p.connected && !p.isHost).map((p) => p.name);
    $('#here').textContent = here.length ? `Watching with you: ${here.join(', ')}` : 'Nobody else is connected right now.';
  },
  unmount() { pp?.dispose(); pp = null; },
};
