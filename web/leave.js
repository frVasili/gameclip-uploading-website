// While this page is doing something that would be lost by leaving it (uploading, encoding on this device): warns before
// leaving, and shows a notice that says whether it is safe to go.
import { $, ask, esc, icon, pageGuard } from './common.js';

// ---- warning before leaving ----
const work = new Set();   // what runs right now: { text, cancel }
// Closing the tab, reloading, other sites: only the browser's own dialog can ask, with its own words. iPhone Safari never fires
// this event (WebKit bug 219102), so there only the site's links and the back gesture are covered.
const warn = (e) => { e.preventDefault(); e.returnValue = ''; };
// Back goes through an extra history entry for this same page, so the site's own dialog can ask first. Once the work is over,
// the leftover entry is stepped over.
let onGuard = !!history.state?.clipsGuard;
const guard = () => { if (!onGuard) { history.pushState({ ...history.state, clipsGuard: true }, ''); onGuard = true; } };

// Something started. `cancel` runs when the person leaves anyway. Call the returned function as soon as it has ended; with an
// address it also goes there.
export function holdPage(text, cancel = () => {}) {
  const w = { text, cancel };
  if (!work.size) addEventListener('beforeunload', warn);
  work.add(w); guard();
  return (to) => { work.delete(w); if (!work.size) removeEventListener('beforeunload', warn); if (to) go(to); };
}
function dropAll() {
  removeEventListener('beforeunload', warn);
  for (const w of work) { try { w.cancel(); } catch (e) { console.warn(e); } }
  work.clear();
}
const go = (url) => { if (onGuard) location.replace(url); else location.href = url; };   // replaces the extra entry
let asking = null;
const mayLeave = () => (work.size ? (asking ||= ask({ title: 'Leave this page?', body: [...new Set([...work].map((w) => `<p>${esc(w.text)}</p>`))].join(''),
  actions: [{ label: 'Stay', value: false, kind: 'primary' }, { label: 'Leave', value: true, kind: 'danger' }] }).then((v) => v === true && (dropAll(), true)).finally(() => { asking = null; })) : Promise.resolve(true));
// For the page's own buttons that go somewhere
export const leaveTo = async (url) => { if (await mayLeave()) go(url); };
Object.assign(pageGuard, { mayLeave, drop: dropAll });

document.addEventListener('click', (e) => {
  const a = e.target.closest?.('a[href]');
  if (!work.size || !a || e.defaultPrevented || e.button || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || (a.target && a.target !== '_self') || a.hasAttribute('download')) return;
  const to = new URL(a.href);
  if (!/^https?:$/.test(to.protocol) || (to.hash && to.href.split('#')[0] === location.href.split('#')[0])) return;
  e.preventDefault(); leaveTo(a.href);
});
addEventListener('popstate', async (e) => {
  if (!onGuard || e.state?.clipsGuard) { onGuard = !!e.state?.clipsGuard; return; }
  onGuard = false;
  if (!work.size) { history.back(); return; }
  guard();   // stay here while asking
  if (!(await mayLeave())) return;
  history.go(-2);
  setTimeout(() => go('/home'), 700);   // nothing to go back to (the page was opened in a new tab)
});
addEventListener('pagehide', dropAll);

// ---- the notice ----
// A box under the toolbar (phones: at the bottom, with the page made longer so it never hides a control). Always in the page,
// so screen readers announce what is put into it.
const box = document.createElement('div');
box.className = 'notice'; box.setAttribute('role', 'status'); box.hidden = true;
const inner = document.createElement('div'); inner.className = 'notice-in';
let shown = null, closed = false;
const room = () => document.body.style.setProperty('--notice-h', `${box.hidden ? 0 : box.offsetHeight}px`);
new ResizeObserver(room).observe(box);
// notice({ busy, title, text }) shows or changes it, notice(null) takes it away. busy: leaving would lose something. A closed
// one stays closed, except with `reopen`. The title also goes into every [data-notice] on the page, next to the progress.
export function notice(n, { reopen = false } = {}) {
  if (!box.isConnected) $('main:not([hidden])').prepend(box);
  if (!n || reopen) closed = false;
  const html = n ? `${icon(n.busy ? 'warn' : 'check')}<div><b>${esc(n.title)}</b>${n.text ? `<p>${esc(n.text)}</p>` : ''}</div><button class="icon" type="button" aria-label="Close this message" title="Close">${icon('x')}</button>` : '';
  if (shown?.html !== html) { inner.innerHTML = html; if (!inner.isConnected) box.append(inner); }
  shown = n && { ...n, html };
  box.classList.toggle('busy', !!n?.busy);
  box.hidden = !n || closed;
  syncNotice(); room();
}
box.addEventListener('click', (e) => { if (e.target.closest('button')) { closed = true; box.hidden = true; room(); } });
export function syncNotice(root = document) {
  for (const el of root.querySelectorAll('[data-notice]')) { el.textContent = shown?.title || ''; el.classList.toggle('busy', !!shown?.busy); }
}
