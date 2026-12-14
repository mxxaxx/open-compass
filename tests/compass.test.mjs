// Run: node tests/compass.test.mjs
import assert from 'node:assert/strict';
import {
  norm, angleDelta, unwrapToward, headingFromOrientation, createAngleFilter, shouldWrite, meanAngle, screenAngle,
  createCompass, isSettled, IDLE_FRAMES,
} from '../compass.js';

let passed = 0;
const test = (name, fn) => {
  try { fn(); passed++; console.log('ok  ', name); }
  catch (e) { console.error('FAIL', name, '\n', e); process.exitCode = 1; }
};
const near = (a, b, tol, msg) => assert.ok(Math.abs(angleDelta(a, b)) <= tol, `${msg ?? ''} expected ~${b}, got ${a}`);

test('angleDelta / unwrap take the shortest path', () => {
  assert.equal(angleDelta(350, 10), 20);
  assert.equal(angleDelta(10, 350), -20);
  assert.equal(angleDelta(0, 180), 180);
  assert.equal(unwrapToward(-350, 20), -340); // cumulative angle keeps going, never spins back
  assert.equal(unwrapToward(720, 359), 719);
  assert.equal(norm(-90), 270);
});

test('filter wrap-around: 350 -> 10 passes through 0, never near 180', () => {
  const f = createAngleFilter();
  f.reset(350);
  const seen = [];
  for (let i = 0; i < 300; i++) seen.push(f.update(10, 16.7));
  for (const v of seen) assert.ok(v >= 349.99 || v <= 10.01, `value ${v} left the short arc`);
  assert.ok(seen.some((v) => v > 355) && seen.some((v) => v < 5), 'went through north');
  near(seen.at(-1), 10, 0.05);
  // monotonic progress along the short arc
  let prev = 350;
  for (const v of seen) { assert.ok(angleDelta(prev, v) >= -1e-9); prev = v; }
});

test('filter is frame-rate independent (30 vs 120 fps)', () => {
  const run = (fps) => {
    const f = createAngleFilter(); f.reset(20);
    const dt = 1000 / fps, out = {};
    for (let i = 1; i * dt <= 2000 + 1e-6; i++) {
      const t = i * dt;
      const target = t <= 1000 + 1e-6 ? 300 : 120; // big turn, then another one
      const v = f.update(target, dt);
      for (const mark of [100, 250, 500, 1000, 1500, 2000]) if (Math.abs(t - mark) < dt / 2) out[mark] = v;
    }
    return out;
  };
  const a = run(30), b = run(120);
  for (const k of Object.keys(a)) near(a[k], b[k], 1.0, `t=${k}ms`);
  near(a[1000], 300, 0.3); near(b[1000], 300, 0.3); // settled within the dead-band
  near(a[2000], 120, 0.5); near(b[2000], 120, 0.5);
  near(a[2000], b[2000], 0.02, 'settled output identical');
});

test('filter is adaptive: big turns are fast, jitter is damped', () => {
  const f = createAngleFilter(); f.reset(0);
  f.update(90, 100);                       // 100 ms after a 90° turn
  assert.ok(f.value > 60, `big turn should follow quickly, got ${f.value}`);
  const g = createAngleFilter(); g.reset(0);
  g.update(1, 100);                        // 100 ms after 1° of noise
  assert.ok(g.value < 0.4, `small jitter should be heavily smoothed, got ${g.value}`);
  // ±1.5° noise around 45°: output stays far steadier than the input
  const h = createAngleFilter(); h.reset(45);
  let maxDev = 0;
  for (let i = 0; i < 600; i++) { const v = h.update(45 + (i % 2 ? 1.5 : -1.5), 16.7); maxDev = Math.max(maxDev, Math.abs(angleDelta(45, v))); }
  assert.ok(maxDev < 0.3, `jitter leaked: ${maxDev}`);
});

test('filter: no glitch on antipodal target, survives bad input', () => {
  const f = createAngleFilter(); f.reset(0);
  let prev = 0;
  for (let i = 0; i < 200; i++) {
    const v = f.update(180, 16.7);
    assert.ok(Math.abs(angleDelta(prev, v)) < 25, `jump ${prev} -> ${v}`);
    prev = v;
  }
  near(prev, 180, 0.1);
  assert.equal(f.update(NaN, 16), f.value);
  assert.equal(f.update(null, 16), f.value);
});

test('filter: error() after update() matches a fresh computation; settles exactly on a fixed target', () => {
  const f = createAngleFilter(); f.reset(10);
  const fresh = (target) => { const g = createAngleFilter(); g.reset(f.value); return g.error(target); };
  for (let i = 0; i < 40; i++) {
    f.update(200, 16.7);
    assert.ok(Math.abs(f.error(200) - fresh(200)) < 1e-6, `cached error ${f.error(200)} vs ${fresh(200)}`);
    assert.ok(Math.abs(f.error(30) - fresh(30)) < 1e-6, 'other targets are not served from the cache');
  }
  for (let i = 0; i < 1000; i++) f.update(200, 16.7);
  assert.equal(f.error(200), 0);
  near(f.value, 200, 1e-9);
  f.reset(5);
  assert.ok(f.error(200) > 100, 'reset() invalidates the cached error');
});

test('dead-band', () => {
  assert.equal(shouldWrite(0.1), false);
  assert.equal(shouldWrite(-0.29), false);
  assert.equal(shouldWrite(0.3), true);
  assert.equal(shouldWrite(-2), true);
  assert.equal(shouldWrite(0.1, 5), true);    // still turning: keep it fluid
  assert.equal(shouldWrite(0.005, 5), false); // nothing to draw
});

test('meanAngle averages across north', () => {
  const s = [350, 10, 355, 5].map((d) => [Math.cos(d * Math.PI / 180), Math.sin(d * Math.PI / 180)]);
  const m = meanAngle(s.reduce((a, x) => a + x[0], 0), s.reduce((a, x) => a + x[1], 0));
  near(m, 0, 1e-9);
  assert.equal(meanAngle(0, 0), null);
});

test('tilt-compensated heading: flat phone', () => {
  near(headingFromOrientation(0, 0, 0).heading, 0, 1e-9);
  near(headingFromOrientation(90, 0, 0).heading, 270, 1e-9);   // alpha is counter-clockwise
  near(headingFromOrientation(270, 0, 0).heading, 90, 1e-9);
  near(headingFromOrientation(30, 10, -15).heading, 330, 2.5);   // small tilt/roll barely matters
  near(headingFromOrientation(30, 0, -25).heading, 330, 1e-6);  // pure roll: no effect
  assert.ok(headingFromOrientation(0, 0, 0).strength > 0.99);
});

test('tilt-compensated heading: upright phone (camera direction)', () => {
  for (const alpha of [0, 45, 123, 300]) {
    near(headingFromOrientation(alpha, 90, 0).heading, 360 - alpha, 1e-6, `alpha=${alpha}`);
    near(headingFromOrientation(alpha, 60, 0).heading, 360 - alpha, 1e-6, `tilted 60, alpha=${alpha}`);
  }
  // W3C example (compassHeading): with the phone upright the heading is the camera direction (-z).
  near(headingFromOrientation(0, 90, 20).heading, 340, 1e-6); // gamma turns about the (now vertical) y axis
  near(headingFromOrientation(0, 80, 0).heading, 0, 1e-6);
  assert.ok(headingFromOrientation(0, 90, 0).strength > 0.99);
});

test('tilt-compensated heading: tilted past vertical still points forward, face-down is weak', () => {
  near(headingFromOrientation(0, 100, 0).heading, 0, 1e-6);
  assert.ok(headingFromOrientation(0, 100, 0).strength > 0.3);
  assert.ok(headingFromOrientation(0, 150, 0).strength < 0.3);
});

test('screen-angle correction', () => {
  // flat, landscape (screen rotated 90°): the screen's top is the device's right edge
  near(headingFromOrientation(0, 0, 0, 90).heading, 90, 1e-6);
  near(headingFromOrientation(0, 0, 0, 270).heading, 270, 1e-6);
  near(headingFromOrientation(40, 0, 0, 180).heading, 140, 1e-6);
  // upright on its side (gamma = -90: x axis up, camera faces east): camera direction wins,
  // whatever the screen rotation (also with rotation lock on)
  near(headingFromOrientation(0, 0, -90, 90).heading, 90, 1e-6);
  near(headingFromOrientation(0, 0, -90, 0).heading, 90, 1e-6);
  // upright portrait twisted like a steering wheel stays on the camera direction
  const steer = headingFromOrientation(0, 80, 0);
  near(steer.heading, 0, 1e-6);
  // screenAngle(): orientation API first, legacy window.orientation fallback
  assert.equal(screenAngle({ screen: { orientation: { angle: 90 } } }), 90);
  assert.equal(screenAngle({ screen: {}, orientation: -90 }), 270);
  assert.equal(screenAngle({}), 0);
});

test('render loop goes idle when settled and wakes on kick()', () => {
  // Manual rAF clock (node has no DOM): each step runs the queued frame 16.7 ms later.
  let queued = null, now = 0, nextId = 1;
  globalThis.requestAnimationFrame = (cb) => { queued = cb; return nextId++; };
  globalThis.cancelAnimationFrame = () => { queued = null; };
  const step = (n = 1) => { for (let i = 0; i < n && queued; i++) { const cb = queued; queued = null; now += 16.7; cb(now); } };
  try {
    assert.equal(isSettled(0.01), true);
    assert.equal(isSettled(1), false);
    const arrow = { style: {} };
    let bearing = 90;
    const c = createCompass({ arrow, getBearing: () => bearing });
    assert.equal(c.running, true);
    step(IDLE_FRAMES + 5);
    assert.equal(c.running, false, 'stops once the arrow is drawn and nothing moves');
    assert.match(arrow.style.transform, /rotate\(90\.00deg\)/);
    bearing = 180;
    c.kick();
    assert.equal(c.running, true);
    step(5);
    const mid = parseFloat(/rotate\(([-\d.]+)deg/.exec(arrow.style.transform)[1]);
    assert.ok(mid > 90 && mid < 180, `glides, not jumps (${mid})`); // first frame after waking uses a normal dt
    step(400);
    assert.equal(c.running, false);
    near(parseFloat(/rotate\(([-\d.]+)deg/.exec(arrow.style.transform)[1]), 180, 0.1);
    c.stop();
  } finally {
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
  }
});

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
