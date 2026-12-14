// Open Compass — UI controller.
import { findOpenPlaces, countryOf, nearNL } from './data.js';
import { haversine, bearing, formatDistance } from './geo.js';

const params = new URLSearchParams(location.search);
const DEMO = params.get('demo') === '1';
const DEMO_POS = { lat: 52.3791, lon: 4.9003, accuracy: 12 };

const REFETCH_MOVE_M = 100;
const REFETCH_EVERY_MS = 3 * 60 * 1000;
const COMPASS_GRACE_MS = 2500;
const MODE_KEY = 'open-compass:mode';
const SPIRITS_KEY = 'open-compass:spiritsOnly';
const STARTED_KEY = 'open-compass:started';
const BACKOFF_MS = [15_000, 30_000, 60_000, 120_000];
const COARSE_ACCURACY_M = 1000;
const IMPROVE_WAIT_MS = 8000;
const ANNOUNCE_MIN_MS = 15_000;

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
  segBtns: [...document.querySelectorAll('.seg-btn')],
};

// ---------------------------------------------------------------- state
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
  heading: null,           // degrees, null = unknown
  compassSeen: false,
  compass: 'unknown',      // 'unknown' | 'granted' | 'denied' | 'none'
  compassInaccurate: false,
  holdFlat: false,
  announced: { id: null, dist: 0, at: 0 },
  // smoothed (unwrapped) display angles
  dispHeading: 0,
  dispBearing: 0,
  bearingInit: false,
};

function loadMode() {
  try {
    const m = localStorage.getItem(MODE_KEY);
    if (m === 'alcohol' || m === 'cannabis') return m;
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
  els.alts.dataset.key = '';
  if (S.pos) refetchNow(); // aborts any in-flight request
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
  if (mode !== 'alcohol' && mode !== 'cannabis') return;
  S.mode = mode;
  body.dataset.mode = mode;
  saveMode(mode);
  for (const b of els.segBtns) b.setAttribute('aria-checked', String(b.dataset.mode === mode));
  els.idleSub.textContent = mode === 'cannabis'
    ? 'Points you to the nearest coffeeshop that is open right now.'
    : 'Points you to the nearest open shop selling alcohol.';
  renderSpirits();
  S.places = [];
  S.selectedId = null;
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
  if (DEMO || (S.heading != null && S.compass === 'granted')) {
    const rel = norm(b - (S.heading ?? 0));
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
  els.sr.textContent = `${name}, ${formatDistance(t.distance)} ${directionPhrase(t.bearing)}. ${openLabel(t).text}.`;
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
function recomputePlaces() {
  if (!S.pos) return;
  for (const p of S.places) {
    p.distance = haversine(S.pos.lat, S.pos.lon, p.lat, p.lon);
    p.bearing = bearing(S.pos.lat, S.pos.lon, p.lat, p.lon);
  }
  S.places.sort((a, b) => a.distance - b.distance);
}

function target() {
  return S.places.find((p) => p.id === S.selectedId) || S.places[0] || null;
}

function renderResult() {
  const t = target();
  if (!t) return;
  S.selectedId = t.id;
  const [num, unit] = splitDistance(t.distance);
  els.distNum.textContent = num;
  els.distUnit.textContent = unit;
  els.name.textContent = t.name || t.kind || 'Unnamed place';
  els.kind.textContent = t.kind || (S.mode === 'cannabis' ? 'Coffeeshop' : 'Shop');
  const ol = openLabel(t);
  els.open.textContent = ol.text;
  els.open.className = 'open-pill' + (ol.cls ? ' ' + ol.cls : '');
  els.addr.textContent = t.address || '';
  els.dir.href = `https://maps.apple.com/?daddr=${t.lat.toFixed(6)},${t.lon.toFixed(6)}&dirflg=w`;
  els.dir.setAttribute('aria-label', `Walking directions to ${els.name.textContent}`);

  const alts = S.places.filter((p) => p !== t).slice(0, 2);
  const key = alts.map((p) => p.id + ':' + Math.round(p.distance / 10)).join('|');
  if (els.alts.dataset.key !== key) {
    els.alts.dataset.key = key;
    els.alts.innerHTML = alts.map((p) => `
      <li><button class="alt" type="button" data-id="${esc(p.id)}">
        <svg class="alt-arrow" viewBox="-12 -12 24 24" aria-hidden="true"><path d="M0 -10 L7 8 L0 4 L-7 8Z" fill="currentColor"/></svg>
        <span class="alt-name">${esc(p.name || p.kind)}<small>${esc(p.kind || '')} · ${esc(openLabel(p).text)}</small></span>
        <span class="alt-dist">${esc(formatDistance(p.distance))}</span>
      </button></li>`).join('');
  }
  if (body.dataset.state !== 'result') setState('result');
  announce(t);
}

els.alts.addEventListener('click', (e) => {
  const btn = e.target.closest('.alt');
  if (!btn) return;
  S.selectedId = btn.dataset.id;
  els.alts.dataset.key = '';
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

  if (mode === 'cannabis' && (countryOf(pos.lat, pos.lon) === 'UK' || !nearNL(pos.lat, pos.lon))) {
    S.places = [];
    showMessage('notnl', {
      emoji: '🇳🇱',
      title: 'Coffeeshops are only in the Netherlands',
      html: 'Cannabis coffeeshops only exist in the Netherlands. Switch to <b>🍺 Alcohol</b> to find an open shop near you.',
      retry: '',
    });
    return;
  }

  // Keep showing the current result while silently refreshing.
  const silent = body.dataset.state === 'result' && S.places.length > 0;
  if (silent) els.refresh.classList.add('spin');
  else {
    els.busyText.textContent = mode === 'cannabis' ? 'Looking for open coffeeshops…'
      : spiritsOnly ? 'Looking for open liquor stores…' : 'Looking for open shops…';
    setState('loading');
  }

  try {
    const res = await findOpenPlaces({ lat: pos.lat, lon: pos.lon, mode, now: new Date(), signal: ctl.signal, spiritsOnly });
    if (seq !== S.fetchSeq) return;
    S.failCount = 0;
    S.retryAt = 0;
    S.places = (res?.places || []).map((p) => ({ ...p }));
    recomputePlaces();
    if (!S.places.length) {
      if (mode === 'cannabis' && res?.country && res.country !== 'NL') {
        showMessage('notnl', {
          emoji: '🇳🇱', title: 'Coffeeshops are only in the Netherlands',
          html: 'Switch to <b>🍺 Alcohol</b> to find an open shop near you.', retry: '',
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
        showMessage('none', {
          emoji: '🌙',
          title: 'Nothing open nearby',
          html: `No ${mode === 'cannabis' ? 'coffeeshop' : 'shop'} with known opening hours is open within ${km} km right now. Try again later.`,
          retry: 'Search again',
        });
      }
    } else {
      renderResult();
    }
  } catch (err) {
    if (ctl.signal.aborted || err?.name === 'AbortError') return;
    if (seq !== S.fetchSeq) return;
    // Back off (15 s, 30 s, 60 s, 120 s) instead of hammering the server on every GPS update.
    S.retryAt = Date.now() + BACKOFF_MS[Math.min(S.failCount, BACKOFF_MS.length - 1)];
    S.failCount++;
    if (silent) return; // keep old result, try again later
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
  if (!S.improveDone && !S.lastFetchPos && !S.places.length && S.pos.accuracy > COARSE_ACCURACY_M) {
    if (!S.improveTimer) {
      if (body.dataset.state === 'locating') els.busyText.textContent = 'Improving location…';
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
  if (needsRefetch()) { refetchNow(); return; }
  if (S.places.length) { recomputePlaces(); renderResult(); }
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

// ---------------------------------------------------------------- heading
function screenAngle() {
  const a = screen.orientation?.angle ?? window.orientation ?? 0;
  return Number(a) || 0;
}
const norm = (d) => ((d % 360) + 360) % 360;

function setHeading(h) {
  if (h == null || isNaN(h)) return;
  S.heading = norm(h);
  if (!S.compassSeen) {
    S.compassSeen = true;
    S.compass = 'granted';
    showNote();
  }
}

function onOrientationIOS(e) {
  const acc = e.webkitCompassAccuracy;
  const bad = typeof acc === 'number' && (acc < 0 || acc > 25);
  if (bad !== S.compassInaccurate) { S.compassInaccurate = bad; showNote(); }
  if (typeof e.webkitCompassHeading === 'number' && e.webkitCompassHeading >= 0) {
    setHeading(e.webkitCompassHeading + screenAngle());
  } else if (e.absolute && e.alpha != null) {
    setHeading(360 - e.alpha + screenAngle());
  }
}
function onOrientationAbsolute(e) {
  if (e.alpha == null) return;
  if (e.beta != null) {
    const tilt = Math.abs(e.beta);
    const flat = S.holdFlat ? tilt > 50 : tilt > 60; // hysteresis: no flicker around the threshold
    if (flat !== S.holdFlat) { S.holdFlat = flat; showNote(); }
  }
  setHeading(360 - e.alpha + screenAngle());
}

let orientationListening = false;
function listenOrientation() {
  if (orientationListening) return;
  orientationListening = true;
  S.compass = 'granted';
  if ('ondeviceorientationabsolute' in window) {
    window.addEventListener('deviceorientationabsolute', onOrientationAbsolute);
  } else {
    // iOS (webkitCompassHeading) or browsers reporting absolute=true on deviceorientation
    window.addEventListener('deviceorientation', onOrientationIOS);
  }
  setTimeout(() => {
    if (!S.compassSeen) { S.compass = 'none'; showNote(); }
  }, COMPASS_GRACE_MS);
}

function startDemoHeading() {
  S.compassSeen = true;
  const t0 = performance.now();
  const tick = () => {
    // slow sweep with a gentle wobble, like a hand-held phone
    const t = (performance.now() - t0) / 1000;
    S.heading = norm(t * 14 + Math.sin(t * 1.3) * 6);
  };
  tick();
  setInterval(tick, 50);
}

// ---------------------------------------------------------------- animation
function approach(cur, target, k) {
  const delta = ((target - cur) % 360 + 540) % 360 - 180; // shortest path, -180..180
  return Math.abs(delta) < 0.05 ? cur + delta : cur + delta * k;
}

let lastFrame = performance.now();
function frame(now) {
  const dt = Math.min(100, now - lastFrame);
  lastFrame = now;
  const k = 1 - Math.exp(-dt / 90);

  const h = S.heading ?? 0;
  S.dispHeading = approach(S.dispHeading, h, k);
  els.dial.style.transform = `rotate(${(-S.dispHeading).toFixed(2)}deg)`;

  const t = body.dataset.state === 'result' ? target() : null;
  if (t && isFinite(t.bearing)) {
    if (!S.bearingInit) { S.dispBearing = t.bearing; S.bearingInit = true; }
    S.dispBearing = approach(S.dispBearing, t.bearing, 1 - Math.exp(-dt / 140));
    els.arrow.style.transform = `rotate(${S.dispBearing.toFixed(2)}deg)`;
    // mini arrows in the alternatives list (relative to phone)
    const altBtns = els.alts.querySelectorAll('.alt');
    altBtns.forEach((btn) => {
      const p = S.places.find((x) => String(x.id) === btn.dataset.id);
      if (p) btn.firstElementChild.style.transform = `rotate(${(p.bearing - S.dispHeading).toFixed(1)}deg)`;
    });
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// ---------------------------------------------------------------- start / events
function handleCompassPermission(promise) {
  return Promise.resolve(promise).then((res) => {
    if (res === 'granted') listenOrientation();
    else S.compass = 'denied';
    showNote();
  }, () => { S.compass = 'denied'; showNote(); });
}

// iOS: requestPermission MUST be called synchronously inside the user gesture, before any await.
function requestCompassFromGesture() {
  let p;
  try { p = DeviceOrientationEvent.requestPermission(); } catch (e) { p = Promise.reject(e); }
  return handleCompassPermission(p);
}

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
  const permPromise = !DEMO && IOS_PERM && S.compass !== 'granted' ? requestCompassFromGesture() : null;
  beginSession();
  if (DEMO) {
    startDemoHeading();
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

for (const b of els.segBtns) {
  b.addEventListener('click', () => { if (b.dataset.mode !== S.mode) setMode(b.dataset.mode); });
}

// Periodic: re-evaluate opening labels, refetch when stale or when the target has closed.
setInterval(() => {
  if (!S.started || !S.pos || document.hidden) return;
  const t = target();
  const closed = t?.closesAt && new Date(t.closesAt) <= new Date();
  if (needsRefetch() || closed) refetchNow();
  else if (body.dataset.state === 'result') { els.alts.dataset.key = ''; renderResult(); }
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

if ('serviceWorker' in navigator && !DEMO) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => { /* offline shell is optional */ });
  });
}
