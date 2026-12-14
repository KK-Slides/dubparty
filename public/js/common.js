// Shared browser helpers: DOM, API, sockets, clock sync, accessibility prefs, IndexedDB.

export const $ = (s, r = document) => r.querySelector(s);
export const $$ = (s, r = document) => [...r.querySelectorAll(s)];
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const once = (el, ev, ms = 0) => new Promise((res) => {
  const t = ms ? setTimeout(res, ms) : null;
  el.addEventListener(ev, () => { clearTimeout(t); res(); }, { once: true });
});
export const qs = () => new URLSearchParams(location.search);
export const store = {
  get: (k, d = null) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } },
  del: (k) => { try { localStorage.removeItem(k); } catch { /* ignore */ } },
};
export function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

export function toast(msg, kind = 'info', ms = 4500) {
  let box = $('#toasts');
  if (!box) { box = document.createElement('div'); box.id = 'toasts'; box.className = 'toasts'; box.setAttribute('role', 'status'); box.setAttribute('aria-live', 'polite'); document.body.appendChild(box); }
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => el.remove(), ms);
}

export async function copyText(text, okMsg = 'Copied') {
  try { await navigator.clipboard.writeText(text); } catch {
    const ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch { /* ignore */ }
    ta.remove();
  }
  toast(okMsg, 'ok', 1800);
}

export async function api(path, { method = 'GET', json, body, token, headers = {} } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: { ...(json ? { 'content-type': 'application/json' } : {}), ...(token ? { 'x-token': token } : {}), ...headers },
    body: json ? JSON.stringify(json) : body,
  });
  let data = null;
  try { data = await res.json(); } catch { /* not json */ }
  if (!res.ok || data?.ok === false) throw new Error(data?.error || `Request failed (${res.status})`);
  return data;
}

/** PUT/POST a Blob with upload progress (fetch can't report upload progress). */
export function upload(url, blob, { method = 'PUT', token, contentType, onProgress } = {}) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open(method, url);
    if (token) x.setRequestHeader('x-token', token);
    x.setRequestHeader('content-type', contentType || blob.type || 'application/octet-stream');
    if (onProgress) x.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    x.onload = () => {
      let data = null;
      try { data = JSON.parse(x.responseText); } catch { /* ignore */ }
      if (x.status >= 200 && x.status < 300 && data?.ok !== false) resolve(data || {});
      else reject(new Error(data?.error || `Upload failed (${x.status})`));
    };
    x.onerror = () => reject(new Error('Network error during upload'));
    x.send(blob);
  });
}

/** Retry wrapper for flaky mobile connections. */
export async function retry(fn, tries = 4, base = 700) {
  let err;
  for (let i = 0; i < tries; i++) {
    try { return await fn(i); } catch (e) { err = e; if (/not allowed|closed|belongs|too large|unsupported/i.test(e.message)) throw e; await sleep(base * 2 ** i); }
  }
  throw err;
}

// ---------- sockets ----------
export class Clock {
  constructor(socket) { this.socket = socket; this.offset = 0; this.rtt = 0; setInterval(() => this.sync(3), 30000); }
  now() { return Date.now() + this.offset; }
  async sync(n = 7) {
    const samples = [];
    for (let i = 0; i < n; i++) {
      const t0 = performance.now();
      const wall0 = Date.now();
      const srv = await new Promise((r) => this.socket.timeout(3000).emit('time:ping', (err, v) => r(err ? null : v)));
      if (srv == null) continue;
      const rtt = performance.now() - t0;
      samples.push({ rtt, offset: srv + rtt / 2 - (wall0 + rtt) });
      await sleep(40);
    }
    if (!samples.length) return;
    samples.sort((a, b) => a.rtt - b.rtt);
    this.offset = samples[0].offset;
    this.rtt = samples[0].rtt;
  }
}

/** Promise wrapper for an acked socket event. */
export function emit(socket, event, payload = {}) {
  return new Promise((res, rej) => {
    socket.timeout(20000).emit(event, payload, (err, r) => {
      if (err) return rej(new Error('The server did not answer. Check your connection.'));
      if (!r?.ok) return rej(new Error(r?.error || 'That did not work'));
      res(r);
    });
  });
}

/**
 * Connect + join. Rejoins automatically after a dropped connection (re-sends the join with the stored token).
 * handlers: onState(state), onConnection(bool)
 */
export function connectRoom(join, handlers = {}) {
  return new Promise((resolve, reject) => {
    const socket = window.io({ transports: ['websocket', 'polling'] });
    const info = { ...join };
    const ctx = { socket, you: null, role: null, state: null, clock: new Clock(socket), connected: false };
    let first = true;
    const doJoin = () => socket.emit('room:join', info, (res) => {
      if (!res?.ok) {
        if (first) { first = false; socket.disconnect(); reject(new Error(res?.error || 'Could not join')); } else handlers.onFatal?.(res?.error);
        return;
      }
      ctx.you = res.you; ctx.role = res.role; ctx.state = res.state; ctx.connected = true;
      if (res.you?.token) { info.token = res.you.token; delete info.name; }
      ctx.clock.sync();
      handlers.onConnection?.(true);
      handlers.onState?.(res.state);
      if (first) { first = false; resolve(ctx); }
    });
    socket.on('connect', doJoin);
    socket.on('disconnect', () => { ctx.connected = false; handlers.onConnection?.(false); });
    socket.on('room:state', (st) => { ctx.state = st; handlers.onState?.(st); });
  });
}

export const mediaUrl = (code, kind, token, extra = '') => `/api/rooms/${code}/media/${kind}?t=${encodeURIComponent(token)}${extra}`;
export const takeUrl = (code, id, token) => `/api/rooms/${code}/takes/${id}?t=${encodeURIComponent(token)}`;

// ---------- accessibility preferences ----------
const PREF_KEY = 'dp_prefs';
const SCALES = [1, 1.15, 1.3, 1.5];
export function applyPrefs() {
  const p = store.get(PREF_KEY, { scale: 0, contrast: false, readable: false });
  document.documentElement.style.fontSize = `${16 * SCALES[p.scale || 0]}px`;
  document.documentElement.classList.toggle('hc', !!p.contrast);
  document.documentElement.classList.toggle('readable', !!p.readable);
  return p;
}
export function mountPrefs(host) {
  const wrap = document.createElement('div');
  wrap.className = 'prefs';
  wrap.innerHTML = `
    <button class="btn ghost small" aria-haspopup="true" aria-expanded="false" aria-label="Display settings">Aa</button>
    <div class="prefs-panel" hidden>
      <label>Text size <input type="range" min="0" max="3" step="1" data-pref="scale" aria-label="Text size"></label>
      <label class="check"><input type="checkbox" data-pref="contrast"> High contrast</label>
      <label class="check"><input type="checkbox" data-pref="readable"> Easy-read font</label>
    </div>`;
  host.appendChild(wrap);
  const btn = $('button', wrap);
  const panel = $('.prefs-panel', wrap);
  const p = applyPrefs();
  $('[data-pref=scale]', wrap).value = p.scale || 0;
  $('[data-pref=contrast]', wrap).checked = !!p.contrast;
  $('[data-pref=readable]', wrap).checked = !!p.readable;
  btn.onclick = () => { panel.hidden = !panel.hidden; btn.setAttribute('aria-expanded', String(!panel.hidden)); };
  wrap.addEventListener('input', (e) => {
    const k = e.target.dataset.pref;
    if (!k) return;
    const cur = store.get(PREF_KEY, {});
    cur[k] = e.target.type === 'checkbox' ? e.target.checked : Number(e.target.value);
    store.set(PREF_KEY, cur);
    applyPrefs();
  });
}

// ---------- IndexedDB: local safety copy of every take until it is uploaded ----------
let dbp;
function db() {
  dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open('dubparty', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
async function tx(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction('kv', mode);
    const out = fn(t.objectStore('kv'));
    t.oncomplete = () => res(out?.result);
    t.onerror = () => rej(t.error);
  });
}
export const idb = {
  get: (k) => tx('readonly', (s) => s.get(k)).catch(() => undefined),
  set: (k, v) => tx('readwrite', (s) => s.put(v, k)).catch(() => {}),
  del: (k) => tx('readwrite', (s) => s.delete(k)).catch(() => {}),
  keys: (prefix) => tx('readonly', (s) => s.getAllKeys()).then((ks) => ks.filter((k) => String(k).startsWith(prefix))).catch(() => []),
};

export function phaseLabel(p) {
  return { SETUP: 'Setup', SCRIPT: 'Script', CASTING: 'Casting', RECORDING: 'Recording', REVIEW: 'Review', MIXING: 'Mixing', PREMIERE: 'Premiere' }[p] || p;
}
export const fmtClock = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
export const fmtBytes = (n) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`);
