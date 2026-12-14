// State and helpers shared by the host screens.
import { esc, toast, emit as emitRaw } from './common.js';

/** H.S = latest room snapshot, H.L = local (non-persistent) UI state. */
export const H = { ctx: null, S: null, code: '', token: '', L: {} };
export const screens = {};

export const char = (id) => H.S.characters.find((c) => c.id === id);
export const player = (id) => H.S.players.find((p) => p.id === id);
export const takeFor = (lineId) => H.S.takes.find((t) => t.lineId === lineId);
export const joinUrl = () => `${location.origin}/play?room=${H.code}`;
export const watchUrl = () => `${location.origin}/watch?room=${H.code}&k=${H.S.shareKey}`;
export const send = (event, payload = {}) => emitRaw(H.ctx.socket, event, payload);
export const goPhase = (phase) => send('phase:set', { phase });

/** Wrap an event handler so failures show as a toast instead of an unhandled rejection. */
export const act = (fn) => async (...a) => {
  try { return await fn(...a); } catch (e) { console.error(e); toast(e.message || 'Something went wrong', 'err', 6000); }
};

/**
 * Update an element's HTML without stealing focus: if a field inside it is being edited, wait until it loses focus.
 */
export function patch(el, html) {
  if (!el) return;
  const ae = document.activeElement;
  if (el.contains(ae) && /SELECT|INPUT|TEXTAREA/.test(ae.tagName)) {
    el._pending = html;
    if (!el._hook) {
      el._hook = true;
      el.addEventListener('focusout', () => setTimeout(() => {
        if (el._pending != null && !el.contains(document.activeElement)) { el.innerHTML = el._pending; el._pending = null; }
      }, 80));
    }
    return;
  }
  el._pending = null;
  if (el.innerHTML !== html) el.innerHTML = html;
}

export const charTag = (c) => (c ? `<span class="who" style="--c:${esc(c.color)}"><i></i>${esc(c.name)}</span>` : '<span class="who">?</span>');
export const dot = (on) => `<span class="dot ${on ? 'on' : ''}" role="img" aria-label="${on ? 'online' : 'offline'}"></span>`;
export const fileOf = (input) => input.files && input.files[0];
