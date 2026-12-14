// Synchronised playback. The server broadcasts {state, pos, at, seq}; each device schedules itself
// against the shared clock and corrects drift once a second.

export class PremierePlayer {
  /** media: the <video>; audio (optional) is a separate <audio> used when no muxed video exists. */
  constructor({ video, audio = null, clock, onNeedGesture, onEnded }) {
    this.video = video;
    this.audio = audio;
    this.clock = clock;
    this.onNeedGesture = onNeedGesture;
    this.onEnded = onEnded;
    this.seq = -1;
    this.p = null;
    this.timer = 0;
    this.drift = setInterval(() => this.checkDrift(), 1000);
    video.addEventListener('ended', () => { this.audio?.pause(); this.onEnded?.(); });
  }

  get media() { return this.audio ? [this.video, this.audio] : [this.video]; }
  dispose() { clearInterval(this.drift); clearTimeout(this.timer); this.pauseAll(); }
  seekAll(t) { for (const m of this.media) { try { m.currentTime = t; } catch { /* not ready */ } } }
  pauseAll() { for (const m of this.media) m.pause(); }

  apply(p) {
    if (!p || p.seq === this.seq) return;
    this.seq = p.seq;
    this.p = p;
    clearTimeout(this.timer);
    if (p.state === 'idle') { this.pauseAll(); this.seekAll(0); return; }
    if (p.state === 'paused') { this.pauseAll(); this.seekAll(p.pos); return; }
    const wait = p.at - this.clock.now();
    if (wait > 30) {
      this.pauseAll();
      this.seekAll(p.pos);
      this.timer = setTimeout(() => this.playFrom(p.pos), wait);
    } else this.playFrom(p.pos + Math.max(0, -wait) / 1000);
  }

  async playFrom(pos) {
    this.seekAll(pos);
    try { await Promise.all(this.media.map((m) => m.play())); } catch { this.onNeedGesture?.(); }
  }

  /** Re-run the current command after the user tapped (autoplay was blocked). */
  retry() {
    const e = this.expected();
    if (e != null) this.playFrom(e);
  }

  expected() {
    const p = this.p;
    if (!p || p.state !== 'playing') return null;
    const t = this.clock.now();
    return t < p.at ? null : p.pos + (t - p.at) / 1000;
  }

  checkDrift() {
    const e = this.expected();
    if (e == null) return;
    const v = this.video;
    const dur = v.duration || Infinity;
    if (e >= dur) return;
    if (v.paused && !v.ended && v.readyState >= 2) { v.play().catch(() => this.onNeedGesture?.()); }
    if (Math.abs(v.currentTime - e) > 0.3) v.currentTime = e + 0.05;
    if (this.audio) {
      if (this.audio.paused && !v.paused) this.audio.play().catch(() => {});
      if (Math.abs(this.audio.currentTime - v.currentTime) > 0.15) this.audio.currentTime = v.currentTime;
    }
  }
}

/**
 * Attach caption tracks to a <video>. `auth` is the query-string credential ("t=<token>" or "k=<shareKey>").
 * The dub-script track is always attached so viewers can switch captions on even when the host chose "none".
 * Returns {setCaptions(on), isOn()}.
 */
export function addSubtitleTracks(video, { code, auth, mode, hasOriginal }) {
  for (const t of [...video.querySelectorAll('track')]) t.remove();
  const want = (kind) => mode === 'both' || mode === kind || (mode === 'none' && kind === 'script');
  const list = [];
  const mk = (label, kind) => {
    const el = document.createElement('track');
    el.kind = 'captions';
    el.label = label;
    el.srclang = 'en';
    el.src = `/api/rooms/${code}/subs.vtt?mode=${kind}&${auth}`;
    video.appendChild(el);
    el.track.mode = 'hidden';
    list.push({ kind, track: el.track });
  };
  mk('Dub script', 'script');
  if (hasOriginal) mk('Original subtitles', 'original');
  const setCaptions = (on) => list.forEach(({ kind, track }) => { track.mode = on && want(kind) ? 'showing' : 'hidden'; });
  setCaptions(mode !== 'none');
  // An exported MP4 may carry its own soft subtitles; the browser tracks above replace them here.
  video.addEventListener('loadedmetadata', () => {
    const ours = new Set(list.map((x) => x.track));
    for (const tt of video.textTracks) if (!ours.has(tt)) tt.mode = 'disabled';
  }, { once: true });
  return { setCaptions, isOn: () => list.some((x) => x.track.mode === 'showing') };
}

/** Rolling "player credits" markup shared by the host screen, the players' devices and the rewatch page. */
export function creditsHtml(title, credits) {
  const e = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const rows = (credits || []).map((c) => `<div class="credit"><span class="char" style="--c:${e(c.color)}">${e(c.character)}</span><span class="as">voiced by</span><span class="names">${c.voicedBy.map(e).join(' &amp; ')}</span></div>`).join('');
  return `<div class="credits-roll" style="--n:${(credits || []).length}"><h2>${e(title)}</h2><p class="sub">A DubParty production</p>${rows}<p class="sub">Thanks for playing</p></div>`;
}
