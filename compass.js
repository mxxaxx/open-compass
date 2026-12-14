// Open Compass — heading pipeline: sensors -> tilt-compensated heading -> adaptive filter -> rAF render.
//
// Pure helpers are exported for tests (tests/compass.test.mjs); createCompass() wires them to the DOM.
// All angles are degrees, clockwise from north, unless noted.

const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;

/** Normalise to 0..360. */
export const norm = (d) => ((d % 360) + 360) % 360;

/** Signed shortest rotation from `from` to `to`, in -180..180. */
export function angleDelta(from, to) {
  const d = (((to - from) % 360) + 540) % 360 - 180;
  return d === -180 ? 180 : d;
}

/** Continue a cumulative (unwrapped) angle towards `angle` along the shortest path. */
export const unwrapToward = (prev, angle) => prev + angleDelta(prev, angle);

/** Current screen rotation in degrees (0, 90, 180, 270). */
export function screenAngle(win = globalThis) {
  const a = win.screen?.orientation?.angle ?? win.orientation ?? 0;
  return norm(Number(a) || 0);
}

/**
 * Tilt-compensated compass heading from W3C DeviceOrientation Euler angles (alpha/beta/gamma,
 * intrinsic Z-X'-Y'', alpha relative to north for absolute events).
 *
 * Uses the rotation matrix from the W3C spec's compass-heading example. Two device directions are
 * projected onto the horizontal plane:
 *   - "screen up": the device's y axis, rotated by the screen angle (what you point with when flat);
 *   - "out of the back": -z, the camera direction (what you point with when held upright).
 * They are blended by how upright the phone is, so flat, tilted and upright all give the direction
 * the user is facing, and in landscape the upright case is independent of screen rotation.
 *
 * Returns { heading, strength } — strength (0..~1) is the horizontal length of the pointing vector;
 * near 0 the heading is ill-defined (e.g. phone face-down, tilted past vertical).
 */
export function headingFromOrientation(alpha, beta, gamma, screenDeg = 0) {
  const z = (alpha || 0) * D2R, x = (beta || 0) * D2R, y = (gamma || 0) * D2R;
  const cZ = Math.cos(z), sZ = Math.sin(z);
  const cX = Math.cos(x), sX = Math.sin(x);
  const cY = Math.cos(y), sY = Math.sin(y);
  // World frame: E (east), N (north). Columns of R = Rz(alpha)·Rx(beta)·Ry(gamma).
  const xE = cZ * cY - sZ * sX * sY, xN = cY * sZ + cZ * sX * sY; // device +x
  const yE = -cX * sZ, yN = cZ * cX;                                // device +y
  const bE = -cZ * sY - sZ * sX * cY, bN = -sZ * sY + cZ * sX * cY; // device -z (W3C Vx, Vy)
  // "screen up" in device coords for a screen rotated by `screenDeg`: (sin θ, cos θ, 0)
  const t = (screenDeg || 0) * D2R, sT = Math.sin(t), cT = Math.cos(t);
  const uE = sT * xE + cT * yE, uN = sT * xN + cT * yN;
  // How far the screen is tilted from horizontal: |horizontal part of -z| = sin(tilt).
  // Flat-ish (< 30°): point with the screen's top. Upright-ish (> 60°): point with the camera.
  // Smoothly blended in between (where, for a plain pitch, both directions agree anyway). Using
  // hard zones keeps a sideways roll while flat, or a "steering wheel" twist while upright, from
  // dragging the heading sideways.
  const tilt = Math.asin(Math.min(1, Math.hypot(bE, bN))) * R2D;
  const k = Math.min(1, Math.max(0, (tilt - 30) / 30));
  const wz = k * k * (3 - 2 * k);                   // smoothstep
  const uL = Math.hypot(uE, uN) || 1, bL = Math.hypot(bE, bN) || 1;
  const vE = (1 - wz) * uE / uL * Math.min(1, uL * 2) + wz * bE / bL * Math.min(1, bL * 2);
  const vN = (1 - wz) * uN / uL * Math.min(1, uL * 2) + wz * bN / bL * Math.min(1, bL * 2);
  // Screen facing the ground (phone rolled over past vertical / face-down): direction is ambiguous.
  const zUp = cX * cY;
  const faceDown = zUp < 0 ? Math.max(0, 1 + zUp * 3) : 1;
  return { heading: norm(Math.atan2(vE, vN) * R2D), strength: Math.min(1, Math.hypot(vE, vN)) * faceDown };
}

/** Filter error (deg) below which the state snaps exactly onto the target (invisible: 1e-4°). */
const SNAP_DEG = 1e-4;

/**
 * Adaptive low-pass filter for an angle, run on the unit vector (cos, sin) so 359 -> 0 never wraps
 * the long way: the error is atan2(cross, dot) between the state and target vectors and the state
 * vector is rotated by a fraction of it each step. The time constant adapts to the error: large,
 * deliberate turns follow quickly (tauFast); tiny jitter when nearly still is smoothed hard
 * (tauSlow); angular speed is capped at maxSpeed deg/s. Frame-rate independent: alpha = 1 - exp(-dt/tau), integrated in <= 8 ms sub-steps.
 */
export function createAngleFilter({ tauSlow = 220, tauFast = 55, knee = 8, maxSpeed = 900 } = {}) {
  let c = 1, s = 0, init = false;
  // Per-frame caches (hot path: called every rAF frame): the target's unit vector, reused while the
  // target is unchanged (e.g. a fixed bearing), and the error left after the last update(), so a
  // following error(sameTarget) costs nothing.
  let tT = NaN, tc = 1, ts = 0, errFor = NaN, errDeg = 0;
  const setTarget = (target) => {
    if (target !== tT) { tT = target; tc = Math.cos(target * D2R); ts = Math.sin(target * D2R); }
  };
  const f = {
    tauSlow, tauFast, knee, maxSpeed,
    get ready() { return init; },
    get value() { return norm(Math.atan2(s, c) * R2D); },
    reset(angle) {
      c = Math.cos(angle * D2R); s = Math.sin(angle * D2R); init = true; errFor = NaN;
    },
    /** Remaining |error| (deg) to `target`. */
    error(target) {
      if (!init || target == null) return 0;
      if (target === errFor) return errDeg;
      setTarget(target);
      return Math.abs(Math.atan2(c * ts - s * tc, c * tc + s * ts)) * R2D;
    },
    update(target, dtMs) {
      if (target == null || !Number.isFinite(target)) return init ? f.value : null;
      if (!init) { f.reset(target); return f.value; }
      setTarget(target);
      let left = Math.max(0, Math.min(dtMs, 250));
      let snapped = false;
      while (left > 1e-6) {
        const err = Math.atan2(c * ts - s * tc, c * tc + s * ts); // signed radians, -pi..pi
        const eDeg = Math.abs(err) * R2D;
        // Converged far below anything visible: land exactly on the target, so a settled filter
        // (fixed bearing, phone at rest) costs one atan2 per frame instead of the sub-step loop.
        if (eDeg < SNAP_DEG) { c = tc; s = ts; snapped = true; break; }
        const dt = Math.min(8, left);
        left -= dt;
        const tau = f.tauFast + (f.tauSlow - f.tauFast) * Math.exp(-eDeg / f.knee);
        const cap = f.maxSpeed * D2R * dt / 1000; // deg/s limit: a glitchy jump glides instead of flipping
        const step = Math.max(-cap, Math.min(cap, err * (1 - Math.exp(-dt / tau))));
        const cs = Math.cos(step), sn = Math.sin(step);
        const nc = c * cs - s * sn;
        s = s * cs + c * sn; c = nc;
      }
      errFor = target;
      errDeg = snapped ? 0 : Math.abs(Math.atan2(c * ts - s * tc, c * tc + s * ts)) * R2D;
      return f.value;
    },
  };
  return f;
}

/**
 * Dead-band for DOM writes: skip changes below `band` degrees (sub-pixel shimmer) unless the
 * filter is still clearly moving towards its target (then every frame is written, so slow turns
 * stay fluid instead of stepping).
 */
export function shouldWrite(renderDelta, pendingError = 0, band = 0.3) {
  const d = Math.abs(renderDelta);
  if (d >= band) return true;
  return pendingError > 1 && d > 0.01;
}

/** Remaining filter error (deg) below which the dial/arrow count as settled (no visible motion). */
export const SETTLED_DEG = 0.05;
export const IDLE_FRAMES = 20;
export const isSettled = (errorDeg) => !(errorDeg > SETTLED_DEG);

/** Mean direction of a set of angle samples (vector average; null if they cancel out). */
export function meanAngle(sumCos, sumSin) {
  if (Math.hypot(sumCos, sumSin) < 1e-9) return null;
  return norm(Math.atan2(sumSin, sumCos) * R2D);
}

// --------------------------------------------------------------------------------------------
// Live compass

const IOS_PERM = typeof DeviceOrientationEvent !== 'undefined'
  && typeof DeviceOrientationEvent.requestPermission === 'function';

/**
 * createCompass({ dial, arrow, getBearing, onChange, onRender, graceMs })
 *   dial       element rotated by -heading
 *   arrow      element inside the dial, rotated by the target bearing (so on screen: bearing - heading)
 *   getBearing () => target bearing in degrees, or null when there's no target
 *   onChange   (state) => void — status / accuracy / hint changes (not every sample)
 *   onRender   (heading) => void — after the dial moved (rendered, smoothed heading)
 *
 * API: requestPermission() (call synchronously in a tap), start(), stop(), startDemo(),
 *      state { status, inaccurate, holdFlat, heading, source }, needsPermission.
 */
export function createCompass({ dial, arrow, getBearing = () => null, onChange = () => {}, onRender = () => {}, graceMs = 2500 } = {}) {
  const state = {
    status: 'unknown',   // 'unknown' | 'granted' | 'denied' | 'none'
    inaccurate: false,
    holdFlat: false,
    heading: null,       // filtered heading (deg), null until the first sample
    source: null,        // 'webkit' | 'absolute' | 'orientation' | 'demo'
  };
  const headingF = createAngleFilter({ tauSlow: 220, tauFast: 55, knee: 8 });
  const bearingF = createAngleFilter({ tauSlow: 420, tauFast: 160, knee: 20 });
  const reduced = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
  const applyMotionPref = () => {
    const k = reduced?.matches ? 0.35 : 1; // reduced motion: settle quickly instead of gliding
    headingF.tauSlow = 220 * k; headingF.tauFast = 55 * k;
    bearingF.tauSlow = 420 * k; bearingF.tauFast = 160 * k;
  };
  applyMotionPref();
  reduced?.addEventListener?.('change', applyMotionPref);

  for (const el of [dial, arrow]) if (el) el.style.willChange = 'transform';

  // Raw samples accumulated between frames (vector sum -> mean direction per frame).
  let sumC = 0, sumS = 0, target = null;
  let seen = false, listening = false, graceTimer = null, demoTimer = null;
  let rendered = 0, renderedBearing = 0, bearingShown = false;
  let raf = 0, lastT = 0, idleFrames = 0;

  const emit = () => onChange(state);
  const set = (k, v) => { if (state[k] !== v) { state[k] = v; emit(); } };

  function push(h) {
    if (h == null || !Number.isFinite(h)) return;
    sumC += Math.cos(h * D2R); sumS += Math.sin(h * D2R);
    schedule(); // wakes the render loop if it went idle
    if (!seen) {
      seen = true;
      target = norm(h);
      headingF.reset(target);       // first reading: snap, don't spin in from north
      state.heading = target;
      state.status = 'granted';
      emit();
    }
  }

  function onWebkit(e) {
    if (typeof e.webkitCompassHeading === 'number' && e.webkitCompassHeading >= 0) {
      const acc = e.webkitCompassAccuracy;
      // hysteresis so the figure-8 note doesn't flicker around the threshold
      const bad = typeof acc === 'number' && (acc < 0 || (state.inaccurate ? acc > 20 : acc > 25));
      set('inaccurate', bad);
      state.source = 'webkit';
      push(e.webkitCompassHeading + screenAngle());
    } else if (e.absolute === true && e.alpha != null) {
      state.source = 'orientation';
      onEuler(e);
    }
  }
  function onAbsolute(e) {
    if (e.alpha == null) return;
    state.source = 'absolute';
    onEuler(e);
  }
  function onEuler(e) {
    const { heading, strength } = headingFromOrientation(e.alpha, e.beta, e.gamma, screenAngle());
    // Only when the pointing direction is ill-defined (e.g. face-down / tilted way past vertical).
    set('holdFlat', state.holdFlat ? strength < 0.45 : strength < 0.3);
    if (strength < 0.15) return; // too unstable to use; keep the last good heading
    push(heading);
  }

  function frame(t) {
    raf = 0;
    if (typeof document !== 'undefined' && document.hidden) return;
    const dt = lastT ? Math.min(100, t - lastT) : 16.7;
    lastT = t;

    if (sumC || sumS) {
      const m = meanAngle(sumC, sumS);
      if (m != null) target = m;
      sumC = 0; sumS = 0;
    }
    let moving = false;

    // Heading -> dial (one write per element per frame, dead-banded)
    if (target != null) {
      const h = headingF.update(target, dt);
      moving = !isSettled(headingF.error(target));
      state.heading = h;
      const next = unwrapToward(rendered, -h);
      if (shouldWrite(next - rendered, headingF.error(target))) {
        rendered = next;
        if (dial) dial.style.transform = `rotate(${rendered.toFixed(2)}deg)`;
        onRender(norm(-rendered));
      }
    }

    // Bearing -> arrow (inside the dial, so on screen it reads bearing - heading)
    const b = getBearing();
    if (b != null && Number.isFinite(b)) {
      if (!bearingF.ready) bearingF.reset(b);
      const v = bearingF.update(b, dt);
      if (!bearingShown || !isSettled(bearingF.error(b))) moving = true;
      const next = bearingShown ? unwrapToward(renderedBearing, v) : v;
      if (!bearingShown || shouldWrite(next - renderedBearing, bearingF.error(b))) {
        renderedBearing = next; bearingShown = true;
        if (arrow) arrow.style.transform = `rotate(${renderedBearing.toFixed(2)}deg)`;
      }
    }
    // Idle: once everything has settled and no samples arrive, stop the loop (saves battery
    // when the phone lies still or has no compass). push()/kick() restart it.
    idleFrames = moving ? 0 : idleFrames + 1;
    if (idleFrames < IDLE_FRAMES) schedule();
    else lastT = 0; // next frame after waking starts with a normal dt, not a stale jump
  }

  /** Wake the render loop (e.g. the target bearing changed). */
  function kick() { idleFrames = 0; schedule(); }

  function schedule() {
    if (raf || typeof requestAnimationFrame !== 'function') return;
    if (typeof document !== 'undefined' && document.hidden) return;
    raf = requestAnimationFrame(frame);
  }
  function onVisibility() {
    if (document.hidden) { if (raf) cancelAnimationFrame(raf); raf = 0; }
    else { lastT = 0; schedule(); }
  }
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
  schedule();

  function start() {
    if (listening) return;
    listening = true;
    state.status = 'granted';
    if (typeof window !== 'undefined') {
      if ('ondeviceorientationabsolute' in window) window.addEventListener('deviceorientationabsolute', onAbsolute);
      else window.addEventListener('deviceorientation', onWebkit); // iOS, or absolute=true browsers
    }
    clearTimeout(graceTimer);
    graceTimer = setTimeout(() => { if (!seen && listening) set('status', 'none'); }, graceMs);
    emit();
  }

  function stop() {
    listening = false;
    clearTimeout(graceTimer);
    clearInterval(demoTimer);
    if (typeof window !== 'undefined') {
      window.removeEventListener('deviceorientationabsolute', onAbsolute);
      window.removeEventListener('deviceorientation', onWebkit);
    }
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
  }

  /** iOS: MUST be called synchronously inside the user gesture, before any await. */
  function requestPermission() {
    let p;
    try { p = DeviceOrientationEvent.requestPermission(); } catch (e) { p = Promise.reject(e); }
    return Promise.resolve(p).then((res) => {
      if (res === 'granted') start();
      else set('status', 'denied');
      return res;
    }, () => { set('status', 'denied'); return 'denied'; });
  }

  /** Fake, slowly rotating hand-held heading that crosses 0/360 early (exercises wrap-around). */
  function startDemo() {
    clearInterval(demoTimer);
    state.source = 'demo';
    const t0 = performance.now();
    let n = 0;
    const tick = () => {
      const t = (performance.now() - t0) / 1000;
      // starts at 330°, crosses north after ~2 s; gentle wobble + sensor-like jitter
      const jitter = Math.sin(n++ * 2.39996) * 0.8;
      push(330 + t * 14 + Math.sin(t * 1.3) * 6 + jitter);
    };
    tick();
    demoTimer = setInterval(tick, 16);
  }

  return {
    state,
    get needsPermission() { return IOS_PERM; },
    get running() { return raf !== 0; },
    requestPermission, start, stop, startDemo, kick,
  };
}
