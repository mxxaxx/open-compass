// Open Compass — theme picker.
// A quiet palette button next to the (i) opens a sheet with one swatch per theme; choosing one
// switches instantly and is remembered in localStorage "oc-theme". The inline snippet in
// index.html's <head> applies the saved theme before first paint; this module only handles
// switching. The sheet takes its colours, fonts and corner radius from the active theme.
import './registry.js';

const THEMES = window.OC_THEMES || [];
const DEFAULT = window.OC_THEME_DEFAULT || 'navigator';
const KEY = 'oc-theme';
const root = document.documentElement;
const byId = (id) => THEMES.find((t) => t.id === id);

function saved() {
  try { return localStorage.getItem(KEY); } catch { return null; }
}
function save(id) {
  try { id === DEFAULT ? localStorage.removeItem(KEY) : localStorage.setItem(KEY, id); } catch { /* private mode */ }
}
const current = () => (byId(root.dataset.theme) ? root.dataset.theme : DEFAULT);

function setMeta(name, content) {
  let m = document.querySelector(`meta[name="${name}"]`);
  if (!m) { m = document.createElement('meta'); m.name = name; document.head.appendChild(m); }
  if (m.content !== content) m.content = content;
}
function applyMeta(t) {
  setMeta('theme-color', t.themeColor || t.swatch[0]);
  setMeta('color-scheme', t.scheme === 'light' ? 'light' : 'dark');
}

let seq = 0;
/** Switch to a theme. The new stylesheet loads before the old one goes, so nothing flashes. */
function applyTheme(id, { persist = true } = {}) {
  const t = byId(id) || byId(DEFAULT);
  const mine = ++seq;
  if (persist) save(t.id);
  const old = document.getElementById('theme-css');
  const done = () => {
    if (mine !== seq) return;
    if (t.file) root.dataset.theme = t.id; else delete root.dataset.theme;
    applyMeta(t);
    for (const l of document.querySelectorAll('link[data-theme-css], #theme-css')) if (l !== link) l.remove();
    if (link) link.id = 'theme-css';
    markCurrent();
    requestAnimationFrame(() => requestAnimationFrame(() => mine === seq && paintSheet()));
  };
  let link = null;
  if (!t.file) return done();
  const href = new URL(t.file, document.baseURI).href;
  if (old && old.href === href) { link = old; return done(); }
  link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = href;
  link.dataset.themeCss = '';
  link.onload = done;
  // Couldn't load (e.g. offline and not cached yet): stay on the look that is showing.
  const showing = current();
  link.onerror = () => { if (mine === seq) { link.remove(); applyTheme(showing, { persist }); } };
  // Insert right after the current theme / styles.css so cascade order stays the same.
  (old || document.querySelector('link[rel="stylesheet"][href$="styles.css"]') || document.head.lastChild).after(link);
}

// ---------------------------------------------------------------- styles (picker only)
const CSS = `
#theme-btn{position:absolute;z-index:5;right:calc(var(--sar,0px) + 16px);bottom:calc(var(--sab,0px) + 8px);
  width:var(--tb-size,28px);height:var(--tb-size,28px);padding:0;display:grid;place-items:center;border-radius:var(--tb-radius,50%);
  border:var(--tb-border,1px solid var(--ts-line));background:var(--tb-bg,none);color:var(--tb-color,var(--ts-quiet));cursor:pointer;
  transition:opacity .2s;}
#theme-btn.left{right:auto;left:calc(var(--sal,0px) + 16px)}
#theme-btn svg{width:56%;height:56%;max-width:17px;max-height:17px;display:block}
#theme-btn::before{content:"";position:absolute;inset:-8px}
#theme-btn:active{opacity:.6}
#theme-btn:focus-visible{outline:2px solid var(--ts-acc);outline-offset:3px}
@media (hover:hover) and (pointer:fine){#theme-btn:hover{opacity:.75}}
details.foot{padding-right:40px}

#theme-sheet{--ts-r:16px;position:fixed;inset:auto 0 0 0;margin:0 auto;width:100%;max-width:560px;max-height:min(86dvh,760px);
  padding:0;border:0;border-radius:var(--ts-r) var(--ts-r) 0 0;overflow:hidden;
  background:var(--ts-bg);color:var(--ts-ink);font-family:var(--ts-font);
  box-shadow:0 -1px 0 var(--ts-line),0 -18px 60px rgba(0,0,0,.45);color-scheme:inherit;}
#theme-sheet[open]{display:flex;flex-direction:column;animation:ts-up .32s cubic-bezier(.22,1,.36,1)}
#theme-sheet::backdrop{background:rgba(0,0,0,.42);animation:ts-fade .25s ease-out}
@keyframes ts-up{from{transform:translateY(40px);opacity:0}}
@keyframes ts-fade{from{opacity:0}}
#theme-sheet .ts-head{display:flex;align-items:center;gap:12px;padding:18px 18px 10px 22px;flex:none}
#theme-sheet .ts-title{margin:0;flex:1;font-family:var(--ts-head-font);font-size:21px;font-weight:var(--ts-head-weight);letter-spacing:-.01em;line-height:1.1;color:var(--ts-ink)}
#theme-sheet .ts-title small{display:block;margin-top:4px;font-family:var(--ts-font);font-size:12.5px;font-weight:400;letter-spacing:0;color:var(--ts-quiet)}
#theme-sheet .ts-close{flex:none;width:36px;height:36px;padding:0;display:grid;place-items:center;border-radius:50%;
  border:1px solid var(--ts-line);background:none;color:var(--ts-ink);cursor:pointer;font:inherit}
#theme-sheet .ts-close svg{width:14px;height:14px}
#theme-sheet .ts-grid{list-style:none;margin:0;padding:6px 16px calc(var(--sab,0px) + 20px);overflow-y:auto;overscroll-behavior:contain;
  display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
#theme-sheet .ts-opt{width:100%;display:flex;flex-direction:column;align-items:stretch;gap:7px;padding:6px 6px 8px;margin:0;
  border:1px solid transparent;border-radius:calc(var(--ts-r) * .75);background:none;color:inherit;font:inherit;text-align:left;cursor:pointer;
  transition:border-color .2s,background-color .2s}
#theme-sheet .ts-opt[aria-pressed="true"]{border-color:var(--ts-acc);background:var(--ts-tint)}
#theme-sheet .ts-opt:focus-visible{outline:2px solid var(--ts-acc);outline-offset:2px}
#theme-sheet .ts-opt:active{background:var(--ts-tint)}
#theme-sheet .ts-sw{position:relative;display:block;aspect-ratio:1.55;border-radius:calc(var(--ts-r) * .5);overflow:hidden;
  background:var(--sw-bg);box-shadow:inset 0 0 0 1px var(--ts-line)}
#theme-sheet .ts-sw::before{content:"";position:absolute;left:66%;top:50%;width:52%;aspect-ratio:1;transform:translate(-50%,-50%);
  border-radius:50%;border:2px solid var(--sw-ink);opacity:.6}
#theme-sheet .ts-sw::after{content:"";position:absolute;left:calc(66% - 2px);top:25%;width:4px;height:26%;border-radius:4px 4px 1px 1px;
  background:var(--sw-acc);transform-origin:50% 100%;transform:rotate(-38deg)}
#theme-sheet .ts-sw i{position:absolute;left:9%;bottom:16%;width:22%;height:5px;border-radius:3px;background:var(--sw-ink);opacity:.8}
#theme-sheet .ts-sw i + i{bottom:calc(16% + 9px);width:14%;opacity:.45}
#theme-sheet .ts-name{display:flex;align-items:center;gap:5px;padding:0 2px;font-size:13px;font-weight:600;line-height:1.2;color:var(--ts-ink);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#theme-sheet .ts-opt[aria-pressed="true"] .ts-name::after{content:"";flex:none;width:6px;height:6px;border-radius:50%;background:var(--ts-acc)}
@media (prefers-reduced-motion:reduce){#theme-sheet[open],#theme-sheet::backdrop{animation:none}#theme-btn,#theme-sheet .ts-opt{transition:none}}
@media (orientation:landscape) and (max-height:560px){#theme-sheet .ts-grid{grid-template-columns:repeat(5,minmax(0,1fr))}}
`;

// ---------------------------------------------------------------- sheet colours from the live theme
function parseColor(c) {
  const m = /rgba?\(([^)]+)\)/.exec(c || '');
  if (!m) return null;
  const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
  return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
}
const hexRgb = (h) => ({ r: parseInt(h.slice(1, 3), 16), g: parseInt(h.slice(3, 5), 16), b: parseInt(h.slice(5, 7), 16), a: 1 });
const css = (c, a = c.a) => `rgba(${c.r}, ${c.g}, ${c.b}, ${a})`;
const lum = (c) => (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b) / 255;

function paintSheet() {
  const t = byId(current());
  const s = getComputedStyle(document.body);
  let bg = parseColor(s.backgroundColor);
  if (!bg || bg.a < 0.5) bg = parseColor(getComputedStyle(root).backgroundColor);
  if (!bg || bg.a < 0.5) bg = hexRgb(t.swatch[0]);
  let ink = parseColor(s.color) || hexRgb(t.swatch[1]);
  // Guard against a theme whose body colours don't contrast (e.g. split layouts): use the swatch.
  if (Math.abs(lum(bg) - lum(ink)) < 0.4) { bg = hexRgb(t.swatch[0]); ink = hexRgb(t.swatch[1]); }
  const acc = hexRgb(t.swatch[2]);
  const light = lum(bg) > 0.5;
  // A dark sheet is lifted a touch off the page; a light one stays paper-white.
  const lift = (c, k) => ({ r: Math.round(c.r + (255 - c.r) * k), g: Math.round(c.g + (255 - c.g) * k), b: Math.round(c.b + (255 - c.b) * k), a: 1 });
  const sheetBg = light ? lift(bg, 0.35) : lift(bg, 0.045);
  const head = getComputedStyle(document.querySelector('.place-name') || document.body);
  const btn = document.querySelector('.btn-primary');
  const radius = btn ? Math.min(22, parseFloat(getComputedStyle(btn).borderTopLeftRadius) || 0) : 16;
  const v = {
    '--ts-bg': css(sheetBg, 1),
    '--ts-ink': css(ink, 1),
    '--ts-quiet': css(ink, 0.62),
    '--ts-line': css(ink, light ? 0.16 : 0.14),
    '--ts-acc': css(Math.abs(lum(acc) - lum(sheetBg)) < 0.12 ? ink : acc, 1),
    '--ts-tint': css(acc, light ? 0.14 : 0.1),
    '--ts-font': s.fontFamily,
    '--ts-head-font': head.fontFamily,
    '--ts-head-weight': Math.max(500, Math.min(700, parseInt(head.fontWeight, 10) || 600)),
  };
  for (const [k, val] of Object.entries(v)) root.style.setProperty(k, String(val));
  placeButton();
  if (sheet) {
    sheet.style.setProperty('--ts-r', `${Math.max(radius, 0)}px`);
    sheet.style.colorScheme = t.scheme;
  }
}

// The palette button copies the (i) button's look and sits level with it, on the other side.
function placeButton() {
  if (!btn) return;
  const sum = document.querySelector('details.foot summary');
  const app = btn.offsetParent;
  const st = btn.style;
  for (const k of ['--tb-color', '--tb-border', '--tb-radius', '--tb-bg', '--tb-size', 'bottom']) st.removeProperty(k);
  btn.classList.remove('left');
  if (!sum || !app || !sum.offsetWidth) return;
  const ss = getComputedStyle(sum);
  const size = Math.round(Math.max(24, Math.min(44, sum.offsetHeight)));
  st.setProperty('--tb-color', ss.color);
  st.setProperty('--tb-border', `${ss.borderTopWidth} ${ss.borderTopStyle} ${ss.borderTopColor}`);
  st.setProperty('--tb-radius', ss.borderTopLeftRadius);
  st.setProperty('--tb-bg', ss.backgroundColor);
  st.setProperty('--tb-size', `${size}px`);
  const a = app.getBoundingClientRect();
  const r = sum.getBoundingClientRect();
  st.bottom = `${Math.round(a.bottom - (r.top + r.height / 2) - size / 2)}px`;
  if (r.left + r.width / 2 > a.left + a.width / 2) btn.classList.add('left');
}

// ---------------------------------------------------------------- DOM
const ICON_PALETTE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a9 9 0 1 0 0 18c1.1 0 1.7-.8 1.7-1.6 0-.5-.2-.8-.4-1.1-.3-.3-.4-.6-.4-1 0-.9.7-1.5 1.6-1.5H16a5 5 0 0 0 5-5C21 6.4 17 3 12 3Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><circle cx="7.5" cy="11" r="1.3" fill="currentColor"/><circle cx="10.5" cy="7.3" r="1.3" fill="currentColor"/><circle cx="15" cy="7.8" r="1.3" fill="currentColor"/></svg>';
const ICON_CLOSE = '<svg viewBox="0 0 14 14" aria-hidden="true"><path d="M2 2l10 10M12 2 2 12" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';

let sheet = null;
let btn = null;

function markCurrent() {
  if (!sheet) return;
  const id = current();
  for (const b of sheet.querySelectorAll('.ts-opt')) b.setAttribute('aria-pressed', String(b.dataset.themeId === id));
}

function buildSheet() {
  sheet = document.createElement('dialog');
  sheet.id = 'theme-sheet';
  sheet.setAttribute('aria-labelledby', 'ts-title');
  const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  sheet.innerHTML = `
    <div class="ts-head">
      <h2 class="ts-title" id="ts-title">Theme<small>Same compass, different look.</small></h2>
      <button class="ts-close" type="button" aria-label="Close">${ICON_CLOSE}</button>
    </div>
    <ul class="ts-grid">${THEMES.map((t) => `
      <li><button class="ts-opt" type="button" data-theme-id="${esc(t.id)}" aria-pressed="false">
        <span class="ts-sw" aria-hidden="true" style="--sw-bg:${t.swatch[0]};--sw-ink:${t.swatch[1]};--sw-acc:${t.swatch[2]}"><i></i><i></i></span>
        <span class="ts-name">${esc(t.name)}</span>
      </button></li>`).join('')}
    </ul>`;
  sheet.addEventListener('click', (e) => {
    if (e.target === sheet) return sheet.close(); // backdrop
    if (e.target.closest('.ts-close')) return sheet.close();
    const opt = e.target.closest('.ts-opt');
    if (opt && opt.dataset.themeId !== current()) applyTheme(opt.dataset.themeId);
  });
  sheet.addEventListener('close', () => btn && btn.focus({ preventScroll: true }));
  document.body.appendChild(sheet);
}

function openSheet() {
  if (!sheet) buildSheet();
  markCurrent();
  paintSheet();
  if (typeof sheet.showModal === 'function') sheet.showModal(); else sheet.setAttribute('open', '');
  const on = sheet.querySelector('.ts-opt[aria-pressed="true"]');
  if (on) { on.focus({ preventScroll: true }); on.scrollIntoView({ block: 'nearest' }); }
}

function init() {
  const style = document.createElement('style');
  style.id = 'theme-picker-css';
  style.textContent = CSS;
  document.head.appendChild(style);

  btn = document.createElement('button');
  btn.id = 'theme-btn';
  btn.type = 'button';
  btn.setAttribute('aria-label', 'Change look');
  btn.setAttribute('aria-haspopup', 'dialog');
  btn.innerHTML = ICON_PALETTE;
  btn.addEventListener('click', openSheet);
  (document.querySelector('.app') || document.body).appendChild(btn);

  // Reconcile with what the <head> snippet did (unknown/removed ids fall back to the default).
  const want = byId(saved()) ? saved() : DEFAULT;
  const stray = root.dataset.theme && !byId(root.dataset.theme);
  if (stray || want !== current() || (want !== DEFAULT && !document.getElementById('theme-css'))) applyTheme(want, { persist: stray });
  else { applyMeta(byId(want)); paintSheet(); }
  // Fonts/stylesheets may settle after first paint: refresh the sheet colours once they do.
  window.addEventListener('load', paintSheet, { once: true });
  let rz = 0;
  window.addEventListener('resize', () => { cancelAnimationFrame(rz); rz = requestAnimationFrame(placeButton); });
  document.querySelector('details.foot')?.addEventListener('toggle', placeButton);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
else init();

// Exposed for QA / other scripts.
window.ocTheme = { apply: applyTheme, current, open: () => openSheet() };
