// Open Compass — UI controller.
import { findOpenPlaces, countryOf, nearNL, prefetch, MODES, rankPlaces } from './data.js';
import { haversine, bearing, formatDistance } from './geo.js';
import { createCompass, norm } from './compass.js';

const params = new URLSearchParams(location.search);
const DEMO = params.get('demo') === '1';
const DEMO_POS = { lat: 52.3791, lon: 4.9003, accuracy: 12 };

const REFETCH_MOVE_M = 100;
const REFETCH_EVERY_MS = 3 * 60 * 1000;
const MODE_KEY = 'open-compass:mode';
const SPIRITS_KEY = 'open-compass:spiritsOnly';
const STARTED_KEY = 'open-compass:started';
const LAST_POS_KEY = 'open-compass:lastPos';    // last fix, to prefetch tiles on launch
const LAST_RESULT_KEY = 'open-compass:lastResult'; // last result, shown (stale) on relaunch
const LAST_RESULT_MAX_AGE_MS = 20 * 60 * 1000;
const BACKOFF_MS = [15_000, 30_000, 60_000, 120_000];
const COARSE_ACCURACY_M = 1000;
const IMPROVE_WAIT_MS = 8000;
const ANNOUNCE_MIN_MS = 15_000;

// Mode-specific wording (labels come from data.js MODES; the <select> options mirror them).
const MODE_UI = {
  alcohol: {
    emoji: '🥃', kind: 'Shop', one: 'shop', many: 'shops',
    idle: 'Points you to the nearest open shop selling alcohol.',
  },
  cannabis: {
    emoji: '🌿', kind: 'Coffeeshop', one: 'coffeeshop', many: 'coffeeshops',
    idle: 'Points you to the nearest coffeeshop that is open right now.',
  },
  bar: {
    emoji: '🍺', kind: 'Bar', one: 'bar', many: 'bars', what: 'bar or pub',
    idle: 'Points you to the nearest bar or pub that is open right now.',
  },
  club: {
    emoji: '🪩', kind: 'Club', one: 'club', many: 'clubs', what: 'club',
    idle: 'Points you to the nearest club that is open right now.',
  },
  cigarettes: {
    emoji: '🚬', kind: 'Shop', one: 'shop', many: 'shops', what: 'place selling cigarettes',
    idle: 'Points you to the nearest open place selling cigarettes.',
  },
};
const isMode = (m) => Object.prototype.hasOwnProperty.call(MODE_UI, m) && !!MODES[m];
const modeName = (m) => `${MODE_UI[m].emoji} ${MODES[m].label}`;
// Stored-mode aliases (older builds / hand-edited values); anything unknown falls back to alcohol.
const LEGACY_MODES = { shop: 'alcohol', liquor: 'alcohol', coffeeshop: 'cannabis', pub: 'bar', nightclub: 'club', tobacco: 'cigarettes', cigarette: 'cigarettes' };

// iOS 13+ gates motion sensors behind a user-gesture permission prompt.
const IOS_PERM = typeof DeviceOrientationEvent !== 'undefined'
  && typeof DeviceOrientationEvent.requestPermission === 'function';
const STANDALONE = (() => {
  try { return navigator.standalone === true || matchMedia('(display-mode: standalone)').matches; } catch { return false; }
})();

const $ = (id) => document.getElementById(id);
const body = document.body;

const els = {
  dial: $('dial'), arrow: $('arrow'), ticks: $('ticks'),
  start: $('start'), retry: $('retry'), refresh: $('refresh'),
  idleSub: $('idle-sub'), busyText: $('busy-text'),
  distNum: $('dist-num'), distUnit: $('dist-unit'),
  name: $('place-name'), kind: $('place-kind'), open: $('place-open'), addr: $('place-addr'),
  dir: $('directions'), alts: $('alts'),
  msgEmoji: $('msg-emoji'), msgTitle: $('msg-title'), msgBody: $('msg-body'),
  note: $('note'), sr: $('sr'),
  spirits: $('spirits'), spiritsHint: $('spirits-hint'), filters: $('filters'),
  modeSelect: $('mode-select'),
};

// ---------------------------------------------------------------- state
const LIST_MODES = new Set(['bar', 'club']); // scrollable list of the 10 closest
const LIST_COUNT = 10;

const S = {
  mode: loadMode(),
  spiritsOnly: loadSpirits(),
  started: false,
  pos: null,               // { lat, lon, accuracy }
  lastFetchPos: null,
  lastFetchAt: 0,
  places: [],
  selectedId: null,
  fetchCtl: null,
  fetchSeq: 0,
  watchId: null,
  failCount: 0,            // consecutive failed fetches (exponential backoff)
  retryAt: 0,              // no automatic refetch before this time
  improveTimer: null,      // waiting for a better first GPS fix
  improveDone: false,
  compass: 'unknown',      // mirrors compass.state.status: 'unknown' | 'granted' | 'denied' | 'none'
  compassInaccurate: false,
  holdFlat: false,
  announced: { id: null, dist: 0, at: 0 },
  stale: false,            // showing the saved result from the previous launch
};

function loadMode() {
  try {
    const raw = localStorage.getItem(MODE_KEY);
    const m = isMode(raw) ? raw : LEGACY_MODES[raw];
    if (m) {
      if (m !== raw) localStorage.setItem(MODE_KEY, m);
      return m;
    }
  } catch { /* private mode */ }
  return 'alcohol';
}
function saveMode(m) { try { localStorage.setItem(MODE_KEY, m); } catch { /* ignore */ } }
function loadSpirits() {
  try { return localStorage.getItem(SPIRITS_KEY) === '1'; } catch { return false; }
}
function saveSpirits(v) { try { localStorage.setItem(SPIRITS_KEY, v ? '1' : '0'); } catch { /* ignore */ } }

// Hard-liquor filter only applies in alcohol mode.
const spiritsActive = (mode = S.mode) => mode === 'alcohol' && S.spiritsOnly;

function renderSpirits() {
  const on = S.spiritsOnly;
  const visible = S.mode === 'alcohol';
  els.spirits.setAttribute('aria-checked', String(on));
  els.filters.hidden = !visible;
  const inNL = S.pos ? countryOf(S.pos.lat, S.pos.lon) === 'NL' : false;
  const hint = visible && on && inNL;
  els.spiritsHint.hidden = !hint;
  body.toggleAttribute('data-spirits-hint', hint);
  body.dataset.spirits = on ? 'on' : 'off';
}

function setSpirits(on) {
  S.spiritsOnly = !!on;
  saveSpirits(S.spiritsOnly);
  renderSpirits();
  if (S.mode !== 'alcohol' || !S.started) return;
  S.places = [];
  S.selectedId = null;
  setStale(false);
  altsKey = '';
  if (S.pos) refetchNow(); // aborts any in-flight request
}

// ---------------------------------------------------------------- last position / result
function readJson(key) {
  try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; }
}
function writeJson(key, v) {
  try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* private mode / quota */ }
}
function saveLastPos(pos) {
  if (!DEMO && pos) writeJson(LAST_POS_KEY, { lat: +pos.lat.toFixed(5), lon: +pos.lon.toFixed(5), at: Date.now() });
}
function saveLastResult() {
  if (DEMO || !S.pos || !S.places.length) return;
  writeJson(LAST_RESULT_KEY, {
    at: Date.now(), mode: S.mode, spirits: spiritsActive(), pos: { lat: S.pos.lat, lon: S.pos.lon },
    places: S.places.slice(0, 3).map((p) => ({
      id: p.id, name: p.name, lat: p.lat, lon: p.lon, kind: p.kind, address: p.address,
      hoursKnown: p.hoursKnown, closesAt: p.closesAt ? new Date(p.closesAt).getTime() : null,
      distance: p.distance, bearing: p.bearing,
    })),
  });
}
/** Previous launch's result, if recent, same filters, and its places are still open. */
function loadLastResult(now = Date.now()) {
  const r = readJson(LAST_RESULT_KEY);
  if (!r || !Array.isArray(r.places) || now - r.at > LAST_RESULT_MAX_AGE_MS || now < r.at) return null;
  if (r.mode !== S.mode || r.spirits !== spiritsActive()) return null;
  const places = r.places.filter((p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lon)
    && (!p.closesAt || p.closesAt - now > 5 * 60e3))
    .map((p) => ({ ...p, closesAt: p.closesAt ? new Date(p.closesAt) : null }));
  return places.length ? places : null;
}
function setStale(v) {
  S.stale = v;
  body.toggleAttribute('data-stale', v);
}

// ---------------------------------------------------------------- dial ticks
(function buildTicks() {
  const NS = 'http://www.w3.org/2000/svg';
  const frag = document.createDocumentFragment();
  for (let d = 0; d < 360; d += 5) {
    const major = d % 30 === 0;
    const r1 = 190, r2 = major ? 168 : 180;
    const a = (d - 90) * Math.PI / 180;
    const l = document.createElementNS(NS, 'line');
    l.setAttribute('x1', (r1 * Math.cos(a)).toFixed(2));
    l.setAttribute('y1', (r1 * Math.sin(a)).toFixed(2));
    l.setAttribute('x2', (r2 * Math.cos(a)).toFixed(2));
    l.setAttribute('y2', (r2 * Math.sin(a)).toFixed(2));
    l.setAttribute('stroke-width', major ? '4' : '2');
    if (major) l.classList.add('major');
    if (d === 0) { l.classList.add('north'); l.setAttribute('stroke-width', '7'); }
    frag.appendChild(l);
  }
  els.ticks.appendChild(frag);
})();

// ---------------------------------------------------------------- UI state
function setState(state) {
  body.dataset.state = state;
  els.refresh.hidden = !S.started || state === 'locating';
  els.refresh.classList.toggle('spin', state === 'loading');
}

function setMode(mode, { refetch = true } = {}) {
  if (!isMode(mode)) return;
  S.mode = mode;
  body.dataset.mode = mode;
  saveMode(mode);
  if (els.modeSelect.value !== mode) els.modeSelect.value = mode;
  els.idleSub.textContent = MODE_UI[mode].idle;
  renderSpirits();
  S.places = [];
  S.selectedId = null;
  setStale(false);
  if (refetch && S.started) {
    if (S.pos) refetchNow(); else setState('locating');
  }
}

function showMessage(state, { emoji, title, html, retry = 'Try again' }) {
  els.msgEmoji.textContent = emoji;
  els.msgTitle.textContent = title;
  els.msgBody.innerHTML = html;
  els.retry.textContent = retry;
  els.retry.hidden = !retry;
  setState(state);
}

function showNote() {
  let text = '';
  let action = '';
  if (DEMO) text = 'Demo mode · fake location & heading';
  else if (S.started) {
    if (IOS_PERM && (S.compass === 'unknown' || S.compass === 'denied')) {
      text = 'Compass off — tap to enable';
      if (STANDALONE && S.compass === 'denied') text += ', or close & reopen the app';
      action = 'compass';
    } else if (S.compass === 'none') text = 'No compass sensor — arrow points relative to north (N is up)';
    else if (S.compassInaccurate) text = 'Compass inaccurate — wave your phone in a figure-8';
    else if (S.holdFlat) text = 'Hold your phone flat';
  }
  els.note.textContent = text;
  els.note.hidden = !text;
  els.note.dataset.action = action;
  if (action) { els.note.removeAttribute('aria-disabled'); els.note.tabIndex = 0; }
  else { els.note.setAttribute('aria-disabled', 'true'); els.note.tabIndex = -1; }
}

// ---------------------------------------------------------------- screen-reader announcements
const CLOCK_WORDS = ['twelve', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven'];
const COMPASS_WORDS = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];
function directionPhrase(b) {
  if (!isFinite(b)) return '';
  const h = compass.state.heading;
  if (DEMO || (h != null && S.compass === 'granted')) {
    const rel = norm(b - (h ?? 0));
    return `at ${CLOCK_WORDS[Math.round(rel / 30) % 12]} o'clock`;
  }
  return `to the ${COMPASS_WORDS[Math.round(norm(b) / 45) % 8]}`;
}
function announce(t, force = false) {
  const a = S.announced;
  const now = Date.now();
  const changed = a.id !== t.id;
  const moved = Math.abs(t.distance - a.dist) > Math.max(25, a.dist * 0.2);
  if (!force && !changed && !(moved && now - a.at >= ANNOUNCE_MIN_MS)) return;
  S.announced = { id: t.id, dist: t.distance, at: now };
  const name = t.name || t.kind || 'Unnamed place';
  const hours = t.hoursKnown ? openLabel(t).text : 'Opening hours unknown';
  els.sr.textContent = `${name}, ${formatDistance(t.distance)} ${directionPhrase(t.bearing)}. ${hours}.`;
}

// ---------------------------------------------------------------- formatting
const timeFmt = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const dayTimeFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function openLabel(p, now = new Date()) {
  if (!p.hoursKnown) return { text: 'Hours unknown', cls: 'unknown' };
  const c = p.closesAt instanceof Date ? p.closesAt : (p.closesAt ? new Date(p.closesAt) : null);
  if (!c || isNaN(c)) return { text: 'Open now', cls: '' };
  const ms = c - now;
  if (ms > 24 * 3600e3) return { text: 'Open now', cls: '' };
  if (ms <= 0) return { text: 'Closing now', cls: 'soon' };
  if (ms <= 30 * 60e3) return { text: `Closes in ${Math.max(1, Math.round(ms / 60e3))} min`, cls: 'soon' };
  const sameDay = c.toDateString() === now.toDateString();
  const nextMorning = !sameDay && ms < 12 * 3600e3; // e.g. open until 02:00 tonight
  return { text: `Open until ${(sameDay || nextMorning ? timeFmt : dayTimeFmt).format(c)}`, cls: '' };
}

function splitDistance(m) {
  const s = formatDistance(m);
  const match = /^([\d.,\s]+?)\s*([^\d.,\s].*)$/.exec(s);
  return match ? [match[1], match[2]] : [s, ''];
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------------------------------------------------------------- places
// What recomputePlaces last aimed: watchPosition often repeats an identical fix while the user
// stands still, and re-aiming then would only re-render and wake the compass loop for nothing.
let aimed = { places: null, lat: NaN, lon: NaN };

function recomputePlaces() {
  if (!S.pos) return;
  aimed = { places: S.places, lat: S.pos.lat, lon: S.pos.lon };
  for (const p of S.places) {
    p.distance = haversine(S.pos.lat, S.pos.lon, p.lat, p.lon);
    p.bearing = bearing(S.pos.lat, S.pos.lon, p.lat, p.lon);
  }
  // Known-open places first, hours-unknown ones after (data.js rankPlaces); in place, so `aimed` still matches.
  S.places.splice(0, S.places.length, ...rankPlaces(S.places));
}

function target() {
  return S.places.find((p) => p.id === S.selectedId) || S.places[0] || null;
}

// DOM writes only when the value changed: GPS ticks re-render often, and identical writes
// still dirty layout/style.
function setText(el, v) { if (el.textContent !== v) el.textContent = v; }
function setAttr(el, k, v) { if (el.getAttribute(k) !== v) el.setAttribute(k, v); }

let altsKey = '';      // ids of the rendered alternatives: rebuild the list only when they change
let altRows = [];      // [{ sub, dist }] elements updated in place, parallel to altArrows

function renderAlts(alts) {
  const key = alts.map((p) => p.id).join('|');
  if (altsKey !== key) {
    altsKey = key;
    els.alts.innerHTML = alts.map((p) => `
      <li><button class="alt" type="button" data-id="${esc(p.id)}">
        <svg class="alt-arrow" viewBox="-12 -12 24 24" aria-hidden="true"><path d="M0 -10 L7 8 L0 4 L-7 8Z" fill="currentColor"/></svg>
        <span class="alt-name">${esc(p.name || p.kind)}<small></small></span>
        <span class="alt-dist"></span>
      </button></li>`).join('');
    const btns = [...els.alts.querySelectorAll('.alt')];
    altRows = btns.map((btn) => ({ sub: btn.querySelector('small'), dist: btn.querySelector('.alt-dist') }));
    altArrows = btns.map((btn) => ({ el: btn.firstElementChild, place: null, last: null }));
  }
  // Same ids, but the place objects may be new (refetch) or moved (GPS): refresh in place.
  alts.forEach((p, i) => {
    altArrows[i].place = p;
    setText(altRows[i].sub, `${p.kind || ''} · ${openLabel(p).text}`);
    setText(altRows[i].dist, formatDistance(p.distance));
  });
}

function renderResult() {
  const t = target();
  if (!t) return;
  S.selectedId = t.id;
  const [num, unit] = splitDistance(t.distance);
  setText(els.distNum, num);
  setText(els.distUnit, unit);
  const name = t.name || t.kind || 'Unnamed place';
  setText(els.name, name);
  setText(els.kind, t.kind || MODE_UI[S.mode].kind);
  const ol = openLabel(t);
  setText(els.open, ol.text);
  const cls = 'open-pill' + (ol.cls ? ' ' + ol.cls : '');
  if (els.open.className !== cls) els.open.className = cls;
  setText(els.addr, t.address || '');
  setAttr(els.dir, 'href', `https://maps.apple.com/?daddr=${t.lat.toFixed(6)},${t.lon.toFixed(6)}&dirflg=w`);
  setAttr(els.dir, 'aria-label', `Walking directions to ${name}`);

  const list = LIST_MODES.has(S.mode);
  if (els.alts.classList.contains('alts-scroll') !== list) els.alts.classList.toggle('alts-scroll', list);
  // Bar / club: everything in the 10 closest except the target, in the same cards; scrolls after two rows.
  renderAlts(S.places.filter((p) => p !== t).slice(0, list ? LIST_COUNT - 1 : 2));
  if (list) fitAltsHeight();
  updateAltArrows(compassHeadingShown);
  if (body.dataset.state !== 'result') setState('result');
  compass.kick(); // the target bearing may have changed: wake the render loop
  announce(t);
}

// Keep the scrollable list exactly two rows tall, whatever the theme's row height.
let altsFitKey = '';
function fitAltsHeight() {
  const rows = els.alts.children;
  const key = altsKey + '|' + document.documentElement.dataset.theme + '|' + innerWidth;
  if (rows.length < 3 || key === altsFitKey) return;
  altsFitKey = key;
  const h = rows[1].getBoundingClientRect().bottom - rows[0].getBoundingClientRect().top;
  if (h > 0) els.alts.style.setProperty('--alts-max', Math.ceil(h + 2) + 'px');
}

els.alts.addEventListener('click', (e) => {
  const btn = e.target.closest('.alt');
  if (!btn) return;
  S.selectedId = btn.dataset.id;
  renderResult();
});

// ---------------------------------------------------------------- fetching
function needsRefetch() {
  if (!S.pos) return false;
  if (Date.now() < S.retryAt) return false;      // backing off after a failure
  if (!S.lastFetchPos) return true;
  if (S.failCount > 0) return true;              // backoff elapsed: retry
  if (Date.now() - S.lastFetchAt > REFETCH_EVERY_MS) return true;
  // Ignore GPS jitter: only count movement larger than the fix's own uncertainty.
  const moved = haversine(S.pos.lat, S.pos.lon, S.lastFetchPos.lat, S.lastFetchPos.lon);
  return moved > Math.max(REFETCH_MOVE_M, S.pos.accuracy || 0);
}

async function refetchNow() {
  if (!S.pos) return;
  S.fetchCtl?.abort();
  const ctl = new AbortController();
  S.fetchCtl = ctl;
  const seq = ++S.fetchSeq;
  const pos = { ...S.pos };
  const mode = S.mode;
  const spiritsOnly = spiritsActive(mode);
  S.lastFetchPos = pos;
  S.lastFetchAt = Date.now();
  saveLastPos(pos);

  if (mode === 'cannabis' && (countryOf(pos.lat, pos.lon) === 'UK' || !nearNL(pos.lat, pos.lon))) {
    S.places = [];
    setStale(false);
    showMessage('notnl', {
      emoji: '🇳🇱',
      title: 'Coffeeshops are only in the Netherlands',
      html: `Cannabis coffeeshops only exist in the Netherlands. Switch to <b>${modeName('alcohol')}</b> or <b>${modeName('bar')}</b> to find an open place near you.`,
      retry: '',
    });
    return;
  }

  // Keep showing the current result while silently refreshing.
  const silent = body.dataset.state === 'result' && S.places.length > 0;
  if (silent) els.refresh.classList.add('spin');
  else {
    els.busyText.textContent = spiritsOnly ? 'Looking for open liquor stores…' : `Looking for open ${MODE_UI[mode].many}…`;
    setState('loading');
  }

  try {
    const res = await findOpenPlaces({ lat: pos.lat, lon: pos.lon, mode, now: new Date(), signal: ctl.signal, spiritsOnly });
    if (seq !== S.fetchSeq) return;
    S.failCount = 0;
    S.retryAt = 0;
    S.places = (res?.places || []).map((p) => ({ ...p }));
    setStale(false);
    recomputePlaces();
    if (!S.places.length) {
      if (mode === 'cannabis' && res?.country && res.country !== 'NL') {
        showMessage('notnl', {
          emoji: '🇳🇱', title: 'Coffeeshops are only in the Netherlands',
          html: `Switch to <b>${modeName('alcohol')}</b> or <b>${modeName('bar')}</b> to find an open place near you.`, retry: '',
        });
      } else if (spiritsOnly) {
        const km = res?.radiusUsed ? Math.round(res.radiusUsed / 1000) : 40;
        showMessage('none', {
          emoji: '🥃',
          title: 'No open liquor store nearby',
          html: `Nothing selling hard liquor is open within ${km} km right now. `
            + 'Turn off <b>🥃 Hard liquor only</b> to include supermarkets.',
          retry: 'Search again',
        });
      } else {
        const km = res?.radiusUsed ? Math.round(res.radiusUsed / 1000) : 40;
        const ui = MODE_UI[mode];
        showMessage('none', {
          emoji: mode === 'alcohol' ? '🌙' : ui.emoji,
          title: mode === 'alcohol' ? 'Nothing open nearby' : `No open ${ui.one} nearby`,
          html: `No ${ui.what || ui.one} with known opening hours is open within ${km} km right now. Try again later.`,
          retry: 'Search again',
        });
      }
    } else {
      renderResult();
      saveLastResult();
    }
  } catch (err) {
    if (ctl.signal.aborted || err?.name === 'AbortError') return;
    if (seq !== S.fetchSeq) return;
    // Back off (15 s, 30 s, 60 s, 120 s) instead of hammering the server on every GPS update.
    S.retryAt = Date.now() + BACKOFF_MS[Math.min(S.failCount, BACKOFF_MS.length - 1)];
    S.failCount++;
    if (silent && !S.stale) return; // keep old result, try again later
    showMessage('error', {
      emoji: '📡',
      title: 'Something went wrong',
      html: esc(err?.message || "Couldn't reach the map data server. Try again in a moment."),
    });
  } finally {
    if (seq === S.fetchSeq) els.refresh.classList.remove('spin');
  }
}

// ---------------------------------------------------------------- geolocation
function onPosition(p) {
  const hadPos = !!S.pos;
  S.pos = { lat: p.coords.latitude, lon: p.coords.longitude, accuracy: p.coords.accuracy };
  // First fix is often a coarse cell/Wi-Fi guess: wait briefly for a better one before searching.
  if (!S.improveDone && !S.lastFetchPos && (!S.places.length || S.stale) && S.pos.accuracy > COARSE_ACCURACY_M) {
    if (!S.improveTimer) {
      if (body.dataset.state === 'locating') els.busyText.textContent = 'Improving location…';
      // Too coarse to aim with, but close enough to pick the tiles: download them meanwhile
      // (data.js memoizes per tile, so the search on the better fix finds them loaded).
      if (!DEMO) prefetch(S.pos.lat, S.pos.lon, S.mode);
      S.improveTimer = setTimeout(() => {
        S.improveTimer = null;
        S.improveDone = true;
        if (S.pos && !S.lastFetchPos) { renderSpirits(); refetchNow(); }
      }, IMPROVE_WAIT_MS);
    }
    return;
  }
  S.improveDone = true;
  if (S.improveTimer) { clearTimeout(S.improveTimer); S.improveTimer = null; }
  if (!hadPos || needsRefetch()) renderSpirits(); // country may have changed
  // Re-aim at the current places from the new fix right away (also the saved ones from last launch).
  const sameAim = aimed.places === S.places && aimed.lat === S.pos.lat && aimed.lon === S.pos.lon;
  if (S.places.length && body.dataset.state === 'result' && !sameAim) { recomputePlaces(); renderResult(); }
  if (needsRefetch()) refetchNow();
}

function onPositionError(err) {
  if (S.pos && err.code !== 1) return; // transient: keep last fix
  if (err.code === 1) {
    const html = STANDALONE
      ? 'Open Compass needs your location to find the nearest open place.\n\n'
        + 'On iPhone: <b>Settings › Privacy &amp; Security › Location Services › Safari Websites</b> → <b>While Using the App</b>.\n\n'
        + 'Then swipe Open Compass away in the app switcher and open it again.'
      : 'Open Compass needs your location to find the nearest open place.\n\n'
        + 'On iPhone: <b>Settings › Privacy &amp; Security › Location Services › Safari Websites</b> → <b>While Using the App</b>. '
        + 'Then reload this page.\n\nIn Safari you can also tap <b>aA › Website Settings › Location › Allow</b>.';
    showMessage('error', { emoji: '📍', title: 'Location access is off', html, retry: 'Try again' });
  } else if (err.code === 3) {
    showMessage('error', { emoji: '⏳', title: 'Still looking for GPS…', html: 'Getting your location took too long. Step outside or near a window and try again.' });
  } else {
    showMessage('error', { emoji: '🛰️', title: "Can't find your location", html: 'Your position is unavailable right now. Check that Location Services are on and try again.' });
  }
}

function startGeolocation(force = false) {
  if (!force && S.watchId != null) return;
  if (DEMO) {
    setTimeout(() => onPosition({ coords: { latitude: DEMO_POS.lat, longitude: DEMO_POS.lon, accuracy: DEMO_POS.accuracy } }), 250);
    return;
  }
  if (!('geolocation' in navigator)) {
    showMessage('error', { emoji: '📍', title: 'No location support', html: "This browser can't share your location." });
    return;
  }
  if (!window.isSecureContext) {
    showMessage('error', { emoji: '🔒', title: 'Needs HTTPS', html: 'Location only works on a secure (https) page.' });
    return;
  }
  if (S.watchId != null) navigator.geolocation.clearWatch(S.watchId);
  S.watchId = navigator.geolocation.watchPosition(onPosition, onPositionError, {
    enableHighAccuracy: true, maximumAge: 10_000, timeout: 30_000,
  });
}

// ---------------------------------------------------------------- heading (see compass.js)
let altArrows = [];            // [{ el, place, last }] mini arrows in the alternatives list
let compassHeadingShown = 0;   // heading the dial is currently drawn at

// Mini arrows point relative to the phone: bearing - heading. Dead-banded, one write per arrow.
function updateAltArrows(h) {
  for (const a of altArrows) {
    const rot = norm(a.place.bearing - h);
    if (!isFinite(rot)) continue;
    if (a.last != null && Math.abs(((rot - a.last + 540) % 360) - 180) < 0.5) continue;
    a.last = a.last == null ? rot : a.last + (((rot - a.last + 540) % 360) - 180);
    a.el.style.transform = `rotate(${a.last.toFixed(1)}deg)`;
  }
}

const compass = createCompass({
  dial: els.dial,
  arrow: els.arrow,
  getBearing: () => {
    if (body.dataset.state !== 'result') return null;
    const t = target();
    return t && isFinite(t.bearing) ? t.bearing : null;
  },
  onRender: (h) => {
    compassHeadingShown = h;
    if (altArrows.length && body.dataset.state === 'result') updateAltArrows(h);
  },
  onChange: (st) => {
    const changed = S.compass !== st.status || S.compassInaccurate !== st.inaccurate || S.holdFlat !== st.holdFlat;
    S.compass = st.status;
    S.compassInaccurate = st.inaccurate;
    S.holdFlat = st.holdFlat;
    if (changed) showNote();
  },
});

// iOS: requestPermission MUST be called synchronously inside the user gesture, before any await.
function requestCompassFromGesture() {
  const p = compass.requestPermission();
  return p.finally(showNote);
}
function listenOrientation() { compass.start(); }

// ---------------------------------------------------------------- wake lock
let wakeLock = null;
async function requestWakeLock() {
  if (DEMO || !('wakeLock' in navigator) || document.hidden || wakeLock) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener?.('release', () => { wakeLock = null; });
  } catch { wakeLock = null; }
}

function beginSession() {
  S.started = true;
  if (!DEMO) { try { localStorage.setItem(STARTED_KEY, '1'); } catch { /* ignore */ } }
  els.busyText.textContent = 'Finding your location…';
  setState('locating');
  requestWakeLock();
}

function start() {
  const last = readJson(LAST_POS_KEY);
  const permPromise = !DEMO && IOS_PERM && S.compass !== 'granted' ? requestCompassFromGesture() : null;
  beginSession();
  if (!DEMO) prefetch(last?.lat, last?.lon, S.mode);
  if (DEMO) {
    compass.startDemo();
    startGeolocation();
  } else if (permPromise) {
    // One prompt at a time: ask for location once the motion prompt is answered.
    permPromise.finally(() => startGeolocation());
  } else {
    if (!IOS_PERM) listenOrientation();
    startGeolocation();
  }
  showNote();
}

// Home-screen relaunch: skip the Start screen. Location starts right away; iOS still needs a tap
// for motion on every launch, so the note becomes a "tap to enable" button.
function resume() {
  beginSession();
  startGeolocation();
  const last = readJson(LAST_POS_KEY);
  prefetch(last?.lat, last?.lon, S.mode); // the mode's tiles + hours library in parallel with the GPS fix
  const saved = loadLastResult();
  if (saved) {
    S.places = saved;
    setStale(true);
    renderResult();
    els.refresh.classList.add('spin');
  }
  if (IOS_PERM) {
    // Already granted this session? Then this resolves without a prompt; otherwise it just rejects.
    try {
      DeviceOrientationEvent.requestPermission().then((r) => {
        if (r === 'granted') { listenOrientation(); showNote(); }
      }, () => {});
    } catch { /* needs a gesture */ }
  } else {
    listenOrientation();
  }
  showNote();
}

els.start.addEventListener('click', start);

els.retry.addEventListener('click', () => {
  if (!S.started) { start(); return; }
  if (S.pos) { refetchNow(); return; }
  els.busyText.textContent = 'Finding your location…';
  setState('locating');
  startGeolocation(true);
});

els.note.addEventListener('click', () => {
  if (els.note.dataset.action !== 'compass' || !IOS_PERM) return;
  requestCompassFromGesture(); // synchronous inside the tap
});

els.refresh.addEventListener('click', () => {
  if (S.pos) refetchNow();
});

els.spirits.addEventListener('click', () => setSpirits(!S.spiritsOnly));

els.modeSelect.addEventListener('change', () => {
  const m = els.modeSelect.value;
  if (m !== S.mode) setMode(m);
});

// Periodic: re-evaluate opening labels, refetch when stale or when the target has closed.
setInterval(() => {
  if (!S.started || !S.pos || document.hidden) return;
  const t = target();
  const closed = t?.closesAt && new Date(t.closesAt) <= new Date();
  if (needsRefetch() || closed) refetchNow();
  else if (body.dataset.state === 'result') renderResult(); // refresh "closes in" labels
}, 30_000);

document.addEventListener('visibilitychange', () => {
  if (document.hidden || !S.started) return;
  requestWakeLock(); // the lock is released whenever the page is hidden
  if (S.pos && needsRefetch()) refetchNow();
});

// ---------------------------------------------------------------- boot
setMode(S.mode, { refetch: false });
setState('idle');
showNote();
let relaunch = false;
try { relaunch = localStorage.getItem(STARTED_KEY) === '1'; } catch { /* private mode */ }
if (DEMO) start();
else if (relaunch) resume();
else {
  // First launch shows the Start screen: load the opening-hours library while the user reads it.
  const warm = () => prefetch(NaN, NaN);
  if ('requestIdleCallback' in window) requestIdleCallback(warm, { timeout: 3000 }); else setTimeout(warm, 1500);
}

if ('serviceWorker' in navigator && !DEMO) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => { /* offline shell is optional */ });
  });
}
