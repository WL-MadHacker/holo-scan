import test from 'node:test';
import assert from 'node:assert/strict';
import { SCAN_THEMES, ScanError } from '../src/scan-core.ts';
import * as crt from '../src/scan-crt.ts';

const near = (actual, expected, eps, what) => assert.ok(Math.abs(actual - expected) <= eps, `${what}: ${actual} is not ${expected}`);
const nearAll = (actual, expected, eps, what) => {
  assert.equal(actual.length, expected.length, `${what}: length`);
  actual.forEach((v, i) => near(v, expected[i], eps, `${what} [${i}]`));
};

/* --------------------------------------------------------------- presets */

test('presets: off is all zeros and subtle and arcade carry the spec values', () => {
  assert.deepEqual(Object.keys(crt.CRT_PRESETS), ['off', 'subtle', 'arcade']);
  assert.deepEqual({ ...crt.CRT_PRESETS.off }, { bloom: 0, scanlines: 0, persistence: 0, vignette: 0, noise: 0, flicker: 0 });
  assert.deepEqual({ ...crt.CRT_PRESETS.subtle }, { bloom: 0.6, scanlines: 0.14, persistence: 0.4, vignette: 0.16, noise: 0.3, flicker: 0.3 });
  assert.deepEqual({ ...crt.CRT_PRESETS.arcade }, { bloom: 0.9, scanlines: 0.26, persistence: 0.8, vignette: 0.28, noise: 0.55, flicker: 0.75 });
  assert.ok(Object.isFrozen(crt.CRT_PRESETS));
  for (const id of Object.keys(crt.CRT_PRESETS)) assert.ok(Object.isFrozen(crt.CRT_PRESETS[id]), `${id} is frozen`);
});

test('resolveCrt: nothing is off, a string is a preset, an object lies over off clamped to 0..1', () => {
  assert.deepEqual(crt.resolveCrt(undefined), { ...crt.CRT_PRESETS.off });
  assert.deepEqual(crt.resolveCrt(null), { ...crt.CRT_PRESETS.off });
  assert.notEqual(crt.resolveCrt(null), crt.CRT_PRESETS.off, 'a copy, not the preset itself');
  assert.deepEqual(crt.resolveCrt('subtle'), { ...crt.CRT_PRESETS.subtle });
  assert.deepEqual(crt.resolveCrt(' arcade '), { ...crt.CRT_PRESETS.arcade });
  const copy = crt.resolveCrt('arcade');
  copy.bloom = 0;
  assert.equal(crt.CRT_PRESETS.arcade.bloom, 0.9, 'changing the result leaves the preset alone');
  assert.deepEqual(crt.resolveCrt({ bloom: 2, noise: -1, flicker: 0.5, vignette: null }), { bloom: 1, scanlines: 0, persistence: 0, vignette: 0, noise: 0, flicker: 0.5 });
  assert.deepEqual(crt.resolveCrt({}), { ...crt.CRT_PRESETS.off });
  assert.deepEqual(crt.resolveCrt(crt.CRT_PRESETS.arcade), { ...crt.CRT_PRESETS.arcade });
});

test('resolveCrt: unknown ids, unknown settings and wrong types are ScanErrors a designer can act on', () => {
  assert.throws(() => crt.resolveCrt('neon'), e => e instanceof ScanError && /Unknown CRT preset "neon"\. Use off, subtle or arcade/.test(e.message));
  for (const bad of [42, true, ['subtle'], () => 1]) assert.throws(() => crt.resolveCrt(bad), e => e instanceof ScanError && /must be a preset name \(off, subtle or arcade\) or an object/.test(e.message));
  assert.throws(() => crt.resolveCrt({ bloon: 0.5 }), e => e instanceof ScanError && /Unknown CRT setting "bloon"\. Use bloom, scanlines, persistence, vignette, noise or flicker\./.test(e.message));
  assert.throws(() => crt.resolveCrt({ bloom: 'high' }), /CRT setting "bloom" must be a number from 0 to 1\./);
  assert.throws(() => crt.resolveCrt({ scanlines: Number.NaN }), /CRT setting "scanlines" must be a number/);
});

/* -------------------------------------------------------------------- tau */

test('tau per scheme: 200 ms x persistence x the scheme factor, capped at 220 ms and 260 ms on LCD', () => {
  // [subtle, arcade] in seconds.
  const expected = {
    phosphorMono: [0.14, 0.22],
    amberMono: [0.112, 0.22],
    iceMono: [0.08, 0.16],
    uvViolet: [0.06, 0.12],
    nightRed: [0.052, 0.104],
    p4White: [0.036, 0.072],
    vfdTeal: [0.012, 0.024],
    lcdPositive: [0.112, 0.224],
  };
  assert.deepEqual(Object.keys(expected).sort(), Object.keys(SCAN_THEMES).sort(), 'every scheme is covered');
  for (const [id, [subtle, arcade]] of Object.entries(expected)) {
    near(crt.crtTau(SCAN_THEMES[id], crt.CRT_PRESETS.subtle.persistence), subtle, 1e-12, `${id} subtle`);
    near(crt.crtTau(SCAN_THEMES[id], crt.CRT_PRESETS.arcade.persistence), arcade, 1e-12, `${id} arcade`);
  }
  assert.equal(crt.crtTau(SCAN_THEMES.phosphorMono, 1), 0.22, 'emissive cap');
  assert.equal(crt.crtTau(SCAN_THEMES.lcdPositive, 1), 0.26, 'LCD cap');
  near(crt.crtTau(SCAN_THEMES.iceMono, 1), 0.2, 1e-12, 'Ice under the cap');
  near(crt.crtTau({ name: 'Custom Green', lit: true }, 1), 0.2, 1e-12, 'any other theme has factor 1');
  near(crt.crtTau({ name: 'Custom Glass', lit: false }, 1), 0.2, 1e-12, 'a custom reflective theme has factor 1 too');
  assert.equal(crt.crtTau(SCAN_THEMES.iceMono, 0), 0);
  assert.equal(crt.crtTau(SCAN_THEMES.iceMono, 5), crt.crtTau(SCAN_THEMES.iceMono, 1), 'persistence clamps to 1');
  near(crt.crtDecay(1 / 60, 0.16), Math.exp(-1 / 60 / 0.16), 1e-15, 'k per 60 Hz frame on arcade Ice');
  assert.equal(crt.crtDecay(1 / 60, 0), 0, 'no persistence keeps nothing');
  assert.equal(crt.crtDecay(0, 0.16), 1, 'no time passed keeps everything');
});

/* ------------------------------------------------------------------- boot */

test('boot, arcade: ground, spot, line, open with overshoot, settle with two dips, then rest', () => {
  const at = t => crt.crtBootAt('arcade', t);
  assert.equal(crt.CRT_BOOT_SECONDS.arcade, 1.2);
  let s = at(0);
  assert.equal(s.phase, 'ground');
  assert.equal(s.open, 0, 'the art plane is hidden');
  assert.equal(s.fx, 0, 'scanlines, grain and vignette are off');
  assert.equal(at(0.1199).phase, 'ground');
  s = at(0.13);
  assert.equal(s.phase, 'spot');
  near(s.spot, 2 + (2 * 0.01) / 0.15, 1e-9, 'spot side');
  assert.equal(s.spotAlpha, 0.6, 'first two frames at 60 percent');
  assert.equal(s.bloom, 2, 'the spot blooms at double gain');
  s = at(0.2);
  assert.equal(s.spotAlpha, 1);
  near(s.spot, 2 + (2 * 0.08) / 0.15, 1e-9, 'spot side');
  s = at(0.36);
  assert.equal(s.phase, 'line');
  near(s.line, 1 - 0.5 ** 3, 1e-9, 'ease-out cubic stretch half way');
  assert.equal(s.lineAlpha, 1);
  near(s.bloom, 1.75, 1e-9, 'bloom gain eases from 2 toward the settle gain');
  assert.equal(at(0.4499).phase, 'line');
  s = at(0.45);
  assert.equal(s.phase, 'open');
  near(s.open, 0.02, 1e-9, 'the picture opens from 0.02');
  near(s.band, 0.12, 1e-9, 'raster band');
  near(s.gain, 1.8, 1e-9, 'picture gain');
  assert.equal(s.lineAlpha, 1);
  s = at(0.45 + 0.27 * 0.2);
  near(s.lineAlpha, 0.5, 1e-9, 'the line fades over the first 40 percent');
  near(s.gain, 1.64, 1e-9, 'picture gain falls to 1');
  near(s.band, 0.096, 1e-9, 'raster band falls to 0');
  assert.equal(at(0.45 + 0.27 * 0.5).lineAlpha, 0);
  let peak = 0;
  for (let i = 0; i <= 2000; i++) peak = Math.max(peak, at(0.45 + (0.27 * i) / 2000 - 1e-9).open);
  near(peak, 1.035, 5e-4, 'ease-out-back peak');
  s = at(0.72);
  assert.equal(s.phase, 'settle');
  near(s.bloom, 1.5, 1e-9, 'settle bloom gain');
  assert.equal(s.open, 1);
  s = at(0.87);
  assert.equal(s.dim, 0.96, 'first dip');
  near(s.fx, (0.87 - 0.72) / 0.48, 1e-9, 'scanlines, grain and vignette fade in');
  near(s.bloom, 1.5 - 0.5 * ((0.87 - 0.72) / 0.48), 1e-9, 'bloom gain falls to 1');
  assert.equal(at(0.95).dim, 1);
  assert.equal(at(1.03).dim, 0.96, 'second dip');
  assert.equal(at(1.07).dim, 1);
  assert.equal(at(1.1999).phase, 'settle');
  assert.deepEqual(at(1.2), at(5), 'at rest after 1.2 s');
  assert.deepEqual(at(1.2), { phase: 'done', spot: 0, spotAlpha: 0, line: 0, lineAlpha: 0, open: 1, band: 0, gain: 1, bloom: 1, fx: 1, dim: 1, alpha: 1 });
});

test('boot, subtle: 0.7 s, ease-out cubic with no overshoot, gain 1.4, no dips', () => {
  const at = t => crt.crtBootAt('subtle', t);
  assert.equal(crt.CRT_BOOT_SECONDS.subtle, 0.7);
  assert.equal(at(0.03).phase, 'ground');
  assert.equal(at(0.07).phase, 'spot');
  assert.equal(at(0.07).spotAlpha, 0.6);
  assert.equal(at(0.12).spotAlpha, 1);
  near(at(0.24).line, 0.875, 1e-9, 'line half way');
  const open = at(0.32);
  assert.equal(open.phase, 'open');
  near(open.open, 0.02, 1e-9, 'opens from 0.02');
  near(open.gain, 1.4, 1e-9, 'picture gain');
  let last = 0;
  for (let i = 0; i <= 1000; i++) {
    const v = at(0.32 + (0.18 * i) / 1000 - 1e-9).open;
    assert.ok(v <= 1 + 1e-12, 'no overshoot');
    assert.ok(v >= last - 1e-12, 'opens steadily');
    last = v;
  }
  const settle = at(0.55);
  assert.equal(settle.phase, 'settle');
  near(settle.bloom, 1.25 - 0.25 * 0.25, 1e-9, 'bloom 1.25 falling to 1');
  for (let t = 0.5; t < 0.7; t += 0.005) assert.equal(at(t).dim, 1, 'no dips');
  assert.equal(at(0.7).phase, 'done');
});

test('boot, LCD and off: LCD fades the art in over 0.45 s; off has no boot', () => {
  const at = t => crt.crtBootAt('lcd', t);
  assert.equal(crt.CRT_BOOT_SECONDS.lcd, 0.45);
  assert.equal(at(0).phase, 'fade');
  assert.equal(at(0).alpha, 0);
  near(at(0.225).alpha, 0.875, 1e-9, 'ease-out half way');
  assert.equal(at(0.2).spot, 0, 'no spot');
  assert.equal(at(0.2).lineAlpha, 0, 'no line');
  assert.equal(at(0.2).fx, 1, 'ghost, vignette and grain stay on');
  assert.equal(at(0.45).phase, 'done');
  for (const t of [0, 0.1, 0.5, 2]) assert.equal(crt.crtBootAt('off', t).phase, 'done');
  const into = crt.crtBootAt('off', 0);
  assert.equal(crt.crtBootAt('arcade', 0.2, into), into, 'writes into the object it is given');
  assert.equal(into.phase, 'spot');
});

test('boot timing for the renderer: the draw-in starts as the picture opens', () => {
  assert.deepEqual({ ...crt.CRT_DRAW_IN_AT }, { off: 0, subtle: 0.32, arcade: 0.45, lcd: 0 });
  for (const p of ['subtle', 'arcade']) {
    assert.equal(crt.crtBootAt(p, crt.CRT_DRAW_IN_AT[p] - 1e-6).phase, 'line', p);
    assert.equal(crt.crtBootAt(p, crt.CRT_DRAW_IN_AT[p]).phase, 'open', p);
  }
  const ice = SCAN_THEMES.iceMono;
  assert.equal(crt.crtBootProfile(crt.CRT_PRESETS.off, ice), 'off');
  assert.equal(crt.crtBootProfile(crt.CRT_PRESETS.subtle, ice), 'subtle');
  assert.equal(crt.crtBootProfile(crt.CRT_PRESETS.arcade, ice), 'arcade');
  assert.equal(crt.crtBootProfile({ ...crt.CRT_PRESETS.arcade, bloom: 0 }, ice), 'arcade', 'glow off does not change the boot');
  assert.equal(crt.crtBootProfile({ ...crt.CRT_PRESETS.off, bloom: 1 }, ice), 'subtle', 'custom settings take the nearer preset');
  assert.equal(crt.crtBootProfile(crt.CRT_PRESETS.arcade, SCAN_THEMES.lcdPositive), 'lcd');
  assert.equal(crt.crtDrawInDelay(crt.CRT_PRESETS.arcade, ice), 0.45);
  assert.equal(crt.crtDrawInDelay(crt.CRT_PRESETS.subtle, ice), 0.32);
  assert.equal(crt.crtDrawInDelay(crt.CRT_PRESETS.arcade, SCAN_THEMES.lcdPositive), 0);
  assert.equal(crt.crtDrawInDelay(crt.CRT_PRESETS.off, ice), 0);
});

/* -------------------------------------------------------- tiles and noise */

test('scanline tile multipliers at dpr 1, 1.5, 2 and 3: even renderer rows bright, odd rows dark', () => {
  const s = 0.26;
  nearAll(crt.crtScanlineTile(1, s), [1, 0.74], 1e-12, 'dpr 1');
  nearAll(crt.crtScanlineTile(1.5, s), [1, 0.87, 0.74], 1e-12, 'dpr 1.5');
  nearAll(crt.crtScanlineTile(2, s), [1, 1, 0.74, 0.74], 1e-12, 'dpr 2');
  nearAll(crt.crtScanlineTile(3, s), [1, 1, 1, 0.74, 0.74, 0.74], 1e-12, 'dpr 3');
  for (const dpr of [1, 1.5, 2, 3]) assert.equal(crt.crtScanlineTile(dpr, s).length, Math.round(2 * dpr), `period round(2 * dpr) at dpr ${dpr}`);
  // 125 percent display scaling: the fewest whole rows that keep the stripes on the renderer's rows.
  nearAll(crt.crtScanlineTile(1.25, s), [1, 1 - 0.75 * s, 1 - 0.5 * s, 1 - 0.25 * s, 1 - s], 1e-12, 'dpr 1.25');
  for (const dpr of [1, 1.25, 1.5, 1.75, 2, 2.5, 3]) {
    const tile = crt.crtScanlineTile(dpr, s);
    near(tile.reduce((a, b) => a + b, 0) / tile.length, 1 - s / 2, 1e-12, `half of every repeat is dark at dpr ${dpr}`);
  }
  assert.deepEqual(crt.crtScanlineTile(2, 0), [1, 1, 1, 1], 'strength 0 changes nothing');
});

test('the grain tile is identical on every run and spans [1 - a, 1]', () => {
  const a = crt.crtGrainTile();
  const b = crt.crtGrainTile();
  assert.notEqual(a, b);
  assert.deepEqual(a, b);
  assert.equal(crt.CRT_GRAIN_SIZE, 128);
  assert.equal(a.length, 128 * 128);
  assert.deepEqual(Array.from(a.slice(0, 8)), [160, 0, 135, 251, 247, 71, 156, 184], 'mulberry32 with seed 1');
  let hash = 0;
  let sum = 0;
  for (const v of a) {
    hash = (Math.imul(hash, 31) + v) >>> 0;
    sum += v;
  }
  assert.equal(hash, 642816256, 'every value pinned');
  near(sum / a.length, 127.5, 2, 'uniform');
  assert.equal(Math.min(...a), 0);
  assert.equal(Math.max(...a), 255);
  const amp = 0.08 * crt.CRT_PRESETS.arcade.noise;
  for (const v of a) {
    const m = 1 - (amp * v) / 255;
    assert.ok(m >= 1 - amp - 1e-12 && m <= 1, 'grey multiplier in [1 - a, 1]');
  }
});

test('flicker noise and grain shift come from seeds: smooth, in range and repeatable', () => {
  const keys = [];
  for (let k = 0; k <= 60; k++) keys.push(crt.crtFlickerNoise(k / 6));
  assert.ok(new Set(keys.map(v => v.toFixed(6))).size > 55, 'a new value every 1/6 s');
  for (let t = 0; t < 20; t += 0.0137) {
    const n = crt.crtFlickerNoise(t);
    assert.ok(n >= 0 && n <= 1, `in 0..1 at ${t}`);
    assert.equal(crt.crtFlickerNoise(t), n, 'repeatable');
    assert.ok(Math.abs(crt.crtFlickerNoise(t + 0.001) - n) < 0.02, `smooth at ${t}`);
  }
  near(0.02 * crt.CRT_PRESETS.arcade.flicker, 0.015, 1e-12, 'arcade flicker amplitude stays well under 5 percent');
  assert.deepEqual(crt.crtGrainShift(0), crt.crtGrainShift(0.12), 'one offset per 1/8 s');
  assert.notDeepEqual(crt.crtGrainShift(0), crt.crtGrainShift(0.13));
  assert.deepEqual(crt.crtGrainShift(3.3), crt.crtGrainShift(3.3));
  for (let t = 0; t < 10; t += 0.125) {
    for (const v of crt.crtGrainShift(t)) assert.ok(Number.isInteger(v) && v >= 0 && v < 128, 'whole pixels inside the tile');
  }
});

test('vignette: 1 inside r 0.62, 1 - v at the corners, smooth between', () => {
  assert.equal(crt.crtVignette(0, 0.28), 1);
  assert.equal(crt.crtVignette(0.62, 0.28), 1);
  near(crt.crtVignette(1, 0.28), 0.72, 1e-12, 'corners');
  near(crt.crtVignette(Math.SQRT1_2, 0.28), 1 - 0.28 * (((Math.SQRT1_2 - 0.62) / 0.38) ** 2 * (3 - 2 * ((Math.SQRT1_2 - 0.62) / 0.38))), 1e-12, 'edge midpoints');
  let last = 1;
  for (let r = 0; r <= 1; r += 0.01) {
    const v = crt.crtVignette(r, 0.28);
    assert.ok(v <= last + 1e-12, 'darkens outward');
    last = v;
  }
});

/* --------------------------------------------- the pass, on a stand-in canvas */

// A recording stand-in for Canvas 2D: enough to run the pass in Node and read back which
// composites it made, in what order, with which operator, alpha and style.
function canvasMock({ blur = false } = {}) {
  const made = { canvases: 0, patterns: 0, gradients: 0 };
  const contexts = [];
  class Ctx {
    constructor(canvas) {
      this.canvas = canvas;
      this.globalCompositeOperation = 'source-over';
      this.globalAlpha = 1;
      this.fillStyle = '#000000';
      this.filter = 'none';
      this.imageSmoothingEnabled = true;
      this.shadowBlur = 0;
      this.transform = [1, 0, 0, 1, 0, 0];
      this.saved = [];
      this.log = [];
      contexts.push(this);
    }
    save() {
      this.saved.push([this.globalCompositeOperation, this.globalAlpha, this.fillStyle, this.filter, this.imageSmoothingEnabled, this.transform]);
    }
    restore() {
      const s = this.saved.pop();
      if (s) [this.globalCompositeOperation, this.globalAlpha, this.fillStyle, this.filter, this.imageSmoothingEnabled, this.transform] = s;
    }
    setTransform(...m) {
      this.transform = m;
    }
    clearRect(...rect) {
      this.log.push({ call: 'clear', rect });
    }
    fillRect(...rect) {
      this.log.push({ call: 'fill', op: this.globalCompositeOperation, alpha: this.globalAlpha, style: this.fillStyle, rect, transform: this.transform });
    }
    drawImage(img, ...args) {
      this.log.push({ call: 'draw', op: this.globalCompositeOperation, alpha: this.globalAlpha, src: img.id, filter: this.filter, args });
    }
    createPattern(img) {
      made.patterns++;
      return { kind: 'pattern', src: img.id, rows: img.height };
    }
    createLinearGradient() {
      made.gradients++;
      return { kind: 'linear', stops: [], addColorStop(o, c) { this.stops.push([o, c]); } };
    }
    createRadialGradient() {
      made.gradients++;
      return { kind: 'radial', stops: [], addColorStop(o, c) { this.stops.push([o, c]); } };
    }
    createImageData(w, h) {
      return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
    }
    putImageData(img) {
      this.canvas.pixels = img.data;
    }
    getImageData() {
      return { data: new Uint8ClampedArray([255, 255, 255, blur ? 128 : 0]) };
    }
  }
  class Canvas {
    constructor(width, height) {
      made.canvases++;
      this.width = width;
      this.height = height;
      this.id = `buffer${made.canvases}`;
      this.ctx = new Ctx(this);
    }
    getContext(kind) {
      return kind === '2d' ? this.ctx : null;
    }
  }
  const output = new Ctx({ id: 'output', width: 640, height: 380 });
  return { made, contexts, output, Canvas, clear: () => contexts.forEach(c => (c.log.length = 0)) };
}

/** The pass under a fresh stand-in canvas, with OffscreenCanvas pointing at it. */
function rig(settings, mockOptions) {
  const mock = canvasMock(mockOptions);
  globalThis.OffscreenCanvas = mock.Canvas;
  const pass = crt.createCrt(mock.output);
  if (settings) pass.set(crt.resolveCrt(settings));
  return { mock, pass };
}

test.afterEach(() => {
  delete globalThis.OffscreenCanvas;
});

const W = 640;
const H = 380;

/** Frames at 60 Hz from `from` up to `to` seconds; the logs then hold only the last frame. */
function play(r, { from = 0, to = 0, theme = SCAN_THEMES.iceMono, motion = true, transparent = false, dpr = 1, width = W, height = H } = {}) {
  const steps = Math.round((to - from) * 60);
  let scene = null;
  for (let i = 0; i <= steps; i++) {
    if (i === steps) r.mock.clear();
    scene = r.pass.scene(width, height);
    r.pass.present({ width, height, dpr, theme, clock: from + i / 60, motion, transparent });
  }
  return scene;
}

/** The output canvas's composites for one frame, by stage. */
function stages(log) {
  return log.map(e => {
    if (e.call === 'draw' && e.op === 'copy') return 'picture';
    if (e.call === 'draw' && e.op === 'screen') return 'bloom';
    if (e.call === 'draw' && e.op === 'darken') return 'shadow';
    if (e.call === 'fill' && e.style?.kind === 'pattern') return e.style.rows === 128 ? 'grain' : 'scanlines';
    if (e.call === 'fill' && e.style?.kind === 'radial') return 'vignette';
    if (e.call === 'fill' && e.style?.kind === 'linear') return 'hum';
    if (e.call === 'fill' && e.style === '#000000') return e.rect[3] === 1 ? 'wire' : 'flicker';
    return `${e.call} ${e.op}`;
  });
}

/** The context that composites the scene into the persistence buffer, if any did this frame. */
const ghostOf = (r, scene) => r.mock.contexts.find(c => c !== scene && c !== r.mock.output && c.log.some(e => e.call === 'draw' && e.src === scene.canvas.id));

test('pass: off is a bypass with one copy, and boot is ignored while off', () => {
  const r = rig();
  assert.equal(r.pass.active, false);
  r.pass.boot(0);
  assert.equal(r.pass.active, false);
  r.pass.set(crt.resolveCrt('subtle'));
  assert.equal(r.pass.active, true);
  r.pass.set(crt.CRT_PRESETS.off);
  assert.equal(r.pass.active, false);
  const scene = play(r);
  assert.deepEqual(stages(r.mock.output.log), ['picture']);
  assert.equal(r.mock.output.log[0].src, scene.canvas.id);
});

test('pass: arcade on Ice runs every stage in the spec order and makes nothing after its first frames', () => {
  const r = rig('arcade');
  play(r, { to: 2 / 60 });
  const made = { ...r.mock.made };
  const scene = play(r, { from: 3 / 60, to: 1 });
  assert.deepEqual(r.mock.made, made, 'no buffers, tiles or gradients made per frame');
  const log = r.mock.output.log;
  assert.deepEqual(stages(log), ['picture', 'scanlines', 'bloom', 'bloom', 'vignette', 'grain', 'flicker', 'hum']);
  const ghost = ghostOf(r, scene);
  assert.ok(ghost, 'a persistence buffer');
  assert.equal(log[0].src, ghost.canvas.id, 'the output shows the persisted picture');
  const fade = ghost.log.find(e => e.call === 'fill' && e.style === '#000000');
  near(fade.alpha, 1 - Math.exp(-1 / 60 / 0.16), 1e-9, 'fade toward black at 1 - k, tau 160 ms');
  assert.ok(ghost.log.some(e => e.call === 'draw' && e.op === 'lighten' && e.src === scene.canvas.id), "the new frame goes over it with 'lighten'");
  assert.equal(log[1].alpha, 0.26, 'scanlines at full strength after the boot');
  near(log[2].alpha, 0.81, 1e-12, 'inner halo 0.9 * bloom');
  near(log[3].alpha, 0.45, 1e-12, 'outer halo 0.5 * bloom');
  near(log[4].alpha, 0.28, 1e-12, 'vignette');
  near(log[5].alpha, 0.044, 1e-12, 'grain 0.08 * noise');
  assert.ok(log[6].alpha > 0 && log[6].alpha <= 0.015, 'flicker within 0.02 * flicker');
  near(log[7].alpha, 0.03, 1e-12, 'hum bar 0.04 * flicker');
  for (const e of log.slice(1)) if (e.call === 'fill' && e.op !== 'screen') assert.equal(e.op, 'source-over', 'grey multiplies are black at an alpha over the ground');
  const key = r.mock.contexts.find(c => c.log.some(e => e.op === 'saturation'));
  assert.deepEqual(key.log.map(e => e.op), ['copy', 'saturation', 'multiply', 'multiply', 'color'], 'key: copy, desaturate, luma to the fourth power, re-hue');
  assert.equal(key.log[4].style, SCAN_THEMES.iceMono.glow, 're-hued with theme.glow');
});

test('pass: subtle keeps grain still and has no hum bar; arcade grain jumps 8 times a second', () => {
  const sub = rig('subtle');
  play(sub, { to: 0.5 });
  const still = sub.mock.output.log.find(e => e.style?.rows === 128);
  assert.deepEqual(still.rect, [0, 0, W, H]);
  assert.ok(!stages(sub.mock.output.log).includes('hum'), 'flicker 0.3 has no hum bar');
  const arc = rig('arcade');
  play(arc, { to: 0.5 });
  const moved = arc.mock.output.log.find(e => e.style?.rows === 128);
  const [x, y] = crt.crtGrainShift(0.5);
  assert.deepEqual(moved.rect, [-x, -y, W, H]);
  assert.deepEqual(moved.transform, [1, 0, 0, 1, x, y]);
});

test('pass: a transparent canvas gets no ground, persistence, vignette, grain or hum, and dark steps erase alpha', () => {
  const r = rig('arcade');
  const scene = play(r, { to: 0.5, transparent: true });
  const log = r.mock.output.log;
  assert.deepEqual(stages(log), ['picture', 'scanlines', 'bloom', 'bloom', 'flicker']);
  assert.equal(log[0].src, scene.canvas.id, 'no persistence buffer');
  for (const e of log) if (e.call === 'fill') assert.equal(e.op, 'destination-out');
  for (const c of r.mock.contexts) {
    for (const e of c.log) {
      assert.notEqual(e.style, SCAN_THEMES.iceMono.background, 'nothing paints the ground');
      assert.notEqual(e.op, 'lighten');
    }
  }
  const key = r.mock.contexts.find(c => c.log.some(e => e.op === 'source-in'));
  assert.equal(key.log.find(e => e.op === 'source-in').style, SCAN_THEMES.iceMono.glow, 'the halo is coverage in theme.glow');
});

test('pass: LCD Positive ghosts with darken, casts a parallax shadow and never blooms or stripes', () => {
  const r = rig('arcade');
  const scene = play(r, { to: 0.5, theme: SCAN_THEMES.lcdPositive, dpr: 2 });
  const log = r.mock.output.log;
  assert.deepEqual(stages(log), ['picture', 'shadow', 'vignette', 'grain']);
  near(log[1].alpha, 0.225, 1e-12, 'shadow 0.25 * bloom');
  assert.deepEqual(log[1].args, [2, 2], '1 renderer px right and down at dpr 2');
  near(log[2].alpha, 0.168, 1e-12, 'vignette 0.6 * vignette');
  near(log[3].alpha, 0.015, 1e-12, 'LCD grain');
  assert.deepEqual(log[3].rect, [0, 0, W, H], 'static grain');
  const ghost = ghostOf(r, scene);
  assert.ok(ghost.log.some(e => e.call === 'fill' && e.style === '#ffffff'), 'fades toward white');
  assert.ok(ghost.log.some(e => e.call === 'draw' && e.op === 'darken' && e.src === scene.canvas.id), "combines with 'darken'");
  for (const c of r.mock.contexts) for (const e of c.log) assert.ok(e.op !== 'screen' && e.op !== 'saturation', 'no bloom');
});

test('pass: VFD Teal gets two filament wires instead of the raster', () => {
  const r = rig('arcade');
  play(r, { to: 0.5, theme: SCAN_THEMES.vfdTeal });
  const log = r.mock.output.log;
  assert.deepEqual(stages(log).slice(0, 3), ['picture', 'wire', 'wire']);
  assert.ok(!stages(log).includes('scanlines'));
  near(log[1].alpha, Math.min(0.5, 1.5 * 0.26), 1e-12, 'wire multiplier 1 - min(0.5, 1.5 * scanlines)');
  assert.deepEqual([log[1].rect[1], log[2].rect[1]], [Math.round(H / 3), Math.round((2 * H) / 3)]);
});

test('pass: reduced motion keeps bloom, scanlines, vignette and still grain; no trails, flicker, hum or boot', () => {
  const r = rig('arcade');
  r.pass.boot(0);
  const scene = play(r, { to: 0.3, motion: false });
  const log = r.mock.output.log;
  assert.deepEqual(stages(log), ['picture', 'scanlines', 'bloom', 'bloom', 'vignette', 'grain']);
  assert.equal(log[0].src, scene.canvas.id, 'the finished frame, no persistence');
  assert.equal(log[1].alpha, 0.26, 'no boot: scanlines already at full strength');
  assert.deepEqual(log[5].rect, [0, 0, W, H], 'grain does not move');
});

test('pass: the arcade boot draws ground, spot, line and the opening picture into the persistence buffer', () => {
  const ice = SCAN_THEMES.iceMono;
  const step = (to, check) => {
    const r = rig('arcade');
    r.pass.boot(0);
    const scene = play(r, { to });
    check(r, scene, ghostOf(r, scene) ?? r.mock.contexts.find(c => c.log.some(e => e.style === ice.background && e.op === 'lighten')));
  };
  step(0.05, (r, scene, ghost) => {
    assert.ok(ghost.log.some(e => e.call === 'fill' && e.style === ice.background), 'ground');
    assert.ok(!ghost.log.some(e => e.src === scene.canvas.id), 'no art yet');
    assert.ok(!stages(r.mock.output.log).includes('scanlines'), 'scanlines wait for the settle');
  });
  step(0.2, (r, scene, ghost) => {
    const spot = ghost.log.filter(e => e.call === 'fill' && e.style === ice.scan);
    assert.equal(spot.length, 1, 'one centre spot');
    near(spot[0].rect[2], crt.crtBootAt('arcade', 0.2).spot, 1e-9, 'spot side');
    near(r.mock.output.log.find(e => e.op === 'screen').alpha, 1, 1e-12, 'double gain: the inner halo runs past full');
  });
  step(0.3, (_r, _scene, ghost) => {
    assert.equal(ghost.log.filter(e => e.call === 'fill' && e.style === ice.scan).length, 3, 'line body and its two bright ends');
  });
  step(0.5, (r, scene, ghost) => {
    const st = crt.crtBootAt('arcade', 0.5);
    const pic = ghost.log.filter(e => e.call === 'draw' && e.src === scene.canvas.id);
    assert.deepEqual(pic.map(e => e.op), ['lighten'], 'the persisted picture, with nothing added to it');
    near(pic[0].args[7], H * st.open, 1e-9, 'scaled about the centre line');
    const out = r.mock.output.log;
    const band = out.find(e => e.call === 'fill' && e.op === 'screen' && e.style === ice.glow);
    assert.ok(band, 'raster band on the output');
    near(band.alpha, st.band, 1e-12, 'band at its own strength');
    near(band.rect[3], H * st.open, 1e-9, 'band behind the opening rows');
    const gain = out.find(e => e.call === 'draw' && e.op === 'lighter' && e.src === scene.canvas.id);
    assert.ok(gain, 'picture gain on the output');
    near(gain.alpha, st.gain - 1, 1e-12, 'gain - 1');
    assert.ok(out.indexOf(band) > 0 && out.indexOf(gain) > out.indexOf(band), 'band and gain go over the persisted picture');
  });
  step(0.9, (r, scene, ghost) => {
    assert.ok(ghost.log.some(e => e.op === 'lighten' && e.src === scene.canvas.id && e.args.length === 2), 'the plain picture');
    near(r.mock.output.log.find(e => e.style?.kind === 'pattern').alpha, 0.26 * ((0.9 - 0.72) / 0.48), 1e-9, 'scanlines fading in');
  });
  step(1.3, (r, scene) => {
    assert.equal(r.pass.active, true);
    assert.deepEqual(stages(r.mock.output.log), ['picture', 'scanlines', 'bloom', 'bloom', 'vignette', 'grain', 'flicker', 'hum']);
    assert.ok(scene);
  });
});

test('pass: nothing additive goes into the persistence buffer during a boot, so the band and gain never build up', () => {
  for (const [preset, theme] of [['arcade', SCAN_THEMES.phosphorMono], ['subtle', SCAN_THEMES.iceMono]]) {
    const r = rig(preset);
    r.pass.boot(0);
    let ghost = null;
    for (let i = 0; i <= 72; i++) {
      r.mock.clear();
      const scene = r.pass.scene(W, H);
      r.pass.present({ width: W, height: H, dpr: 1, theme, clock: i / 60, motion: true, transparent: false });
      ghost = ghostOf(r, scene) ?? ghost;
      if (!ghost) continue;
      for (const e of ghost.log) assert.ok(e.op !== 'screen' && e.op !== 'lighter', `${preset} frame ${i}: '${e.op}' went into the persistence buffer`);
    }
    assert.ok(ghost, `${preset}: the boot ran through a persistence buffer`);
  }
});

test('pass: a transparent canvas boots with no raster band, so empty pixels stay empty', () => {
  const r = rig('arcade');
  r.pass.boot(0);
  play(r, { to: 0.55, transparent: true });
  assert.equal(crt.crtBootAt('arcade', 0.55).phase, 'open');
  const glowFills = r.mock.contexts.flatMap(c => c.log.filter(e => e.call === 'fill' && e.style === SCAN_THEMES.iceMono.glow && e.op === 'screen'));
  assert.deepEqual(glowFills, [], 'no band');
  assert.ok(r.mock.output.log.some(e => e.call === 'draw' && e.op === 'lighter'), 'the picture gain still lights the art');
});

test('pass: persistence clears on a new scheme, holds when no time passes, and reset forgets it', () => {
  const r = rig('arcade');
  play(r, { to: 0.5 });
  r.mock.clear();
  let scene = r.pass.scene(W, H);
  r.pass.present({ width: W, height: H, dpr: 1, theme: SCAN_THEMES.iceMono, clock: 0.5, motion: true, transparent: false });
  let ghost = ghostOf(r, scene);
  assert.ok(!ghost.log.some(e => e.call === 'fill'), 'a redraw at the same clock does not fade');
  r.mock.clear();
  scene = r.pass.scene(W, H);
  r.pass.present({ width: W, height: H, dpr: 1, theme: SCAN_THEMES.amberMono, clock: 0.52, motion: true, transparent: false });
  ghost = ghostOf(r, scene);
  assert.equal(ghost.log[0].call, 'clear', 'two hues never mix');
  r.pass.reset();
  r.mock.clear();
  scene = r.pass.scene(W, H);
  r.pass.present({ width: W, height: H, dpr: 1, theme: SCAN_THEMES.amberMono, clock: 0.54, motion: true, transparent: false });
  assert.equal(ghostOf(r, scene).log[0].call, 'clear', 'reset');
});

test('pass: canvas blur where it works, halving and doubling where it does not', () => {
  const withBlur = rig('subtle', { blur: true });
  play(withBlur, { to: 0.1, dpr: 2 });
  const filters = withBlur.mock.contexts.flatMap(c => c.log.filter(e => e.call === 'draw' && e.filter !== 'none').map(e => e.filter));
  assert.deepEqual(filters, ['blur(4.00px)', 'blur(6.00px)'], 'sigma 4 and 12 renderer px on the half and quarter buffers');
  const without = rig('subtle');
  play(without, { to: 0.1, dpr: 2 });
  const draws = without.mock.contexts.flatMap(c => c.log.filter(e => e.call === 'draw'));
  assert.ok(draws.every(e => e.filter === 'none'), 'no filter');
  assert.ok(draws.filter(e => e.op === 'copy').length >= 12, 'a chain of halvings and doublings');
});

test('pass: the same frames make the same composites, with no Math.random', () => {
  const random = Math.random;
  Math.random = () => {
    throw new Error('Math.random at draw time');
  };
  try {
    const logs = [1, 2].map(() => {
      const r = rig('arcade');
      r.pass.boot(0);
      const out = [];
      for (let i = 0; i < 90; i++) {
        r.mock.clear();
        r.pass.scene(W, H);
        r.pass.present({ width: W, height: H, dpr: 1.5, theme: SCAN_THEMES.phosphorMono, clock: i / 60, motion: true, transparent: false });
        out.push(JSON.stringify(r.mock.contexts.map(c => c.log)));
      }
      return out;
    });
    assert.deepEqual(logs[0], logs[1]);
  } finally {
    Math.random = random;
  }
});

test('pass: dispose frees the buffers and the pass stops', () => {
  const r = rig('arcade');
  play(r, { to: 0.1 });
  r.pass.dispose();
  assert.equal(r.pass.active, false);
  assert.throws(() => r.pass.scene(W, H), e => e instanceof ScanError && /disposed/.test(e.message));
  // Frame buffers are released; the tiles live on only inside their patterns, and the blur probe was never kept.
  const buffers = r.mock.contexts.filter(c => c.canvas.id !== 'output' && !c.canvas.pixels && !(c.canvas.width === 16 && c.canvas.height === 16));
  assert.ok(buffers.length >= 5, 'scene, persistence, key and two halo buffers at least');
  for (const c of buffers) assert.deepEqual([c.canvas.width, c.canvas.height], [0, 0], `${c.canvas.id} released`);
});
