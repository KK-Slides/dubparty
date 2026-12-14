// Rewatch page: opened from the link the host shares. No account, no sockets: just the finished dub.
import { $, esc, qs, applyPrefs, mountPrefs } from './common.js';
import { addSubtitleTracks, creditsHtml } from './premiere.js';

applyPrefs();
mountPrefs($('#prefs'));
const app = $('#app');
const params = qs();
const code = (params.get('room') || '').toUpperCase();
const k = params.get('k') || '';

async function boot() {
  let info;
  try {
    const r = await fetch(`/api/rooms/${code}/watch?k=${encodeURIComponent(k)}`);
    info = await r.json();
    if (!r.ok || !info.ok) throw new Error(info.error || 'This link does not work');
  } catch (e) {
    app.innerHTML = `<section class="card center"><h2>Can't open this dub</h2><p class="err">${esc(e.message)}</p>
      <p class="muted">Rooms are deleted a few days after their last activity, so older links stop working.</p><a class="btn primary" href="/">Go to DubParty</a></section>`;
    return;
  }
  const auth = `k=${encodeURIComponent(k)}`;
  const base = `/api/rooms/${code}/media`;
  const ver = `&v=${info.version}`;
  app.innerHTML = `<section class="cinema">
    <div class="marquee-sign"><h1>${esc(info.title)}</h1><p>Rewatch</p></div>
    <div class="screen-frame"><video id="pv" controls playsinline preload="metadata" aria-label="The finished dub"></video><audio id="pa" preload="auto"></audio>
      <div class="credits" id="credits" hidden></div></div>
    <div class="controls"><button class="btn ghost" id="cc" aria-pressed="false">Captions</button>
      <button class="btn" id="again">Watch again</button>
      <a class="btn primary" href="/api/rooms/${esc(code)}/download?${auth}" download>Download</a></div>
    <p class="hint center">Available until ${esc(new Date(info.expiresAt).toLocaleDateString())}.</p></section>`;
  const v = $('#pv');
  const a = $('#pa');
  if (info.final.hasVideo) v.src = `${base}/final?${auth}${ver}`;
  else { // audio-only fallback: the original clip with the dub audio kept in step with it
    v.src = `${base}/video?${auth}`; v.muted = true; a.src = `${base}/dub?${auth}${ver}`;
    v.addEventListener('play', () => { a.currentTime = v.currentTime; a.play().catch(() => {}); });
    v.addEventListener('pause', () => a.pause());
    v.addEventListener('seeked', () => { a.currentTime = v.currentTime; });
    v.addEventListener('timeupdate', () => { if (Math.abs(a.currentTime - v.currentTime) > 0.2) a.currentTime = v.currentTime; });
  }
  const caps = addSubtitleTracks(v, { code, auth, mode: info.subtitleMode, hasOriginal: info.hasOriginalSubs });
  $('#cc').setAttribute('aria-pressed', String(caps.isOn()));
  $('#cc').onclick = () => { const on = !caps.isOn(); caps.setCaptions(on); $('#cc').setAttribute('aria-pressed', String(on)); };
  v.addEventListener('ended', () => { $('#credits').innerHTML = creditsHtml(info.title, info.credits); $('#credits').hidden = false; });
  v.addEventListener('play', () => { $('#credits').hidden = true; });
  $('#again').onclick = () => { $('#credits').hidden = true; v.currentTime = 0; v.play(); };
}
boot();
