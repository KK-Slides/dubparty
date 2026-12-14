// The "sound and captions" card (used on the script and review screens).
import { esc, upload, fmtBytes, toast, api } from './common.js';
import { srtToVtt } from '/shared/scene.js';
import { H, send, act, fileOf } from './host-core.js';

export function settingsCardHtml(S, { full = true } = {}) {
  const s = S.settings;
  const sel = (v, cur, label) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${label}</option>`;
  return `<h3>Sound and captions</h3>
    <label class="field">Original soundtrack in the dub
      <select class="select" data-set="originalAudio">${sel('mute', s.originalAudio, 'Muted (voices only)')}${sel('duck', s.originalAudio, 'Ducked under the new voices')}${sel('keep', s.originalAudio, 'Kept as is')}</select></label>
    <label class="field" ${s.originalAudio === 'mute' ? 'hidden' : ''}>Original level <input type="range" min="0" max="1" step="0.05" value="${s.originalLevel}" data-set="originalLevel"></label>
    <label class="field">Captions on the premiere and in the export
      <select class="select" data-set="subtitleMode">${sel('script', s.subtitleMode, 'The dub script')}${sel('original', s.subtitleMode, 'Original subtitles')}${sel('both', s.subtitleMode, 'Both')}${sel('none', s.subtitleMode, 'None')}</select></label>
    <div class="field"><span>Music and effects track <small class="muted">(optional, mixed under the voices)</small></span>
      ${S.stem ? `<div class="row"><span class="grow">${esc(S.stem.name)} (${fmtBytes(S.stem.size)})</span><button class="btn small ghost" data-rm="stem">Remove</button></div>`
        : '<input type="file" accept="audio/*,.mp3,.m4a,.wav,.ogg,.aac" data-up="stem" aria-label="Music and effects track">'}</div>
    <div class="field"><span>Original subtitles <small class="muted">(.srt or .vtt, optional)</small></span>
      ${S.subs ? `<div class="row"><span class="grow">${esc(S.subs.name)}</span><button class="btn small ghost" data-rm="subs">Remove</button></div>`
        : '<input type="file" accept=".srt,.vtt,text/vtt" data-up="subs" aria-label="Original subtitles file">'}</div>${full ? `
    <h3>Recording defaults</h3>
    <label class="field">Countdown (seconds) <input class="input narrow" type="number" min="0" max="10" value="${s.countdownSec}" data-set="countdownSec"></label>
    <label class="check"><input type="checkbox" data-set="guideTrack" ${s.guideTrack ? 'checked' : ''}> Play a quiet guide of the original line (best with headphones)</label>` : ''}`;
}

export function bindSettings(root) {
  root.addEventListener('change', act(async (e) => {
    const k = e.target.dataset.set;
    if (k) {
      const v = e.target.type === 'checkbox' ? e.target.checked : e.target.type === 'range' || e.target.type === 'number' ? Number(e.target.value) : e.target.value;
      await send('settings:update', { patch: { [k]: v } });
      return;
    }
    const kind = e.target.dataset.up;
    const file = kind && fileOf(e.target);
    if (!file) return;
    let blob = file;
    let name = file.name;
    if (kind === 'subs') {
      blob = new Blob([srtToVtt(await file.text())], { type: 'text/vtt' });
      name = `${name.replace(/\.[^.]+$/, '')}.vtt`;
    }
    toast('Uploading…', 'info', 1500);
    await upload(`/api/rooms/${H.code}/asset/${kind}?name=${encodeURIComponent(name)}`, blob, { token: H.token, contentType: blob.type || 'application/octet-stream' });
  }));
  root.addEventListener('click', act(async (e) => {
    const rm = e.target.closest('[data-rm]')?.dataset.rm;
    if (rm) await api(`/rooms/${H.code}/asset/${rm}`, { method: 'DELETE', token: H.token });
  }));
}
