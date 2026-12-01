/**
 * Holo Scan CRT pass: the post-process the canvas renderer runs over its art plane.
 *
 * Browser only (Canvas 2D, ES2020); it never runs in Figma or SVG. Each frame the renderer
 * draws the module art (lines, fills, glyphs, points, sweeps, write-on heads, lock-on
 * brackets) into scene(), calls present(), then draws labels, flag poles and tags crisp on
 * its own canvas, so type is never bloomed, smeared, striped, vignetted or flickered.
 *
 * Emissive schemes (theme.lit true), in order:
 *   boot transform, persistence, scanlines (VFD Teal: two filament wires), bloom,
 *   vignette, grain, flicker and hum.
 * Reflective schemes (LCD Positive), in order:
 *   boot ramp, ghost, parallax shadow, vignette, grain.
 *
 * Colour rule: every step scales the scheme's own colours (a grey multiply, alpha, or the
 * per-channel max or min of its own frames) or adds theme.glow or theme.scan. No shadow
 * mask, triads, fringes or offsets, so each scheme keeps its one hue and P4 White stays
 * neutral. A grey multiply is drawn as black at an alpha: over a ground that is exactly
 * 'multiply', and on a transparent canvas the same step erases alpha ('destination-out')
 * instead, so empty pixels stay empty.
 *
 * Time comes only from the clocks given to present() and boot(), and randomness only from
 * seeded mulberry32, so a capture at update(1/60) matches live playback frame for frame.
 * Buffers are made when the size or pixel ratio changes and then reused; nothing reads
 * pixels back in the frame loop.
 */
import { ScanError, clamp, isNum, isObject, mulberry32 } from './scan-core.ts';
import type { ScanTheme } from './scan-core.ts';

/* -------------------------------------------------------------- settings */

export type CrtPresetId = 'off' | 'subtle' | 'arcade';

/** Strength of each effect, 0 to 1. */
export interface CrtSettings {
  /** Halation on emissive schemes; the parallax shadow on LCD. */
  bloom: number;
  /** How much the dark rows darken. */
  scanlines: number;
  /** Phosphor time constant: 200 ms times persistence times the scheme factor (see crtTau). */
  persistence: number;
  /** Darkening at the corners. */
  vignette: number;
  /** Grain amplitude: 0.08 times noise. */
  noise: number;
  /** Brightness jitter: 0.02 times flicker. 0.5 and up also rolls a hum bar. */
  flicker: number;
}

export const CRT_PRESETS: Readonly<Record<CrtPresetId, CrtSettings>> = Object.freeze({
  off: Object.freeze({ bloom: 0, scanlines: 0, persistence: 0, vignette: 0, noise: 0, flicker: 0 }),
  subtle: Object.freeze({ bloom: 0.6, scanlines: 0.14, persistence: 0.4, vignette: 0.16, noise: 0.3, flicker: 0.3 }),
  arcade: Object.freeze({ bloom: 0.9, scanlines: 0.26, persistence: 0.8, vignette: 0.28, noise: 0.55, flicker: 0.75 }),
});

const CRT_KEYS: readonly (keyof CrtSettings)[] = ['bloom', 'scanlines', 'persistence', 'vignette', 'noise', 'flicker'];

const crtIsPreset = (v: string): v is CrtPresetId => v === 'off' || v === 'subtle' || v === 'arcade';

function crtIsKey(key: string): key is keyof CrtSettings {
  for (let i = 0; i < CRT_KEYS.length; i++) if (CRT_KEYS[i] === key) return true;
  return false;
}

/** True when any effect is above 0. */
function crtAnyOn(s: CrtSettings): boolean {
  for (let i = 0; i < CRT_KEYS.length; i++) if (s[CRT_KEYS[i]] > 0) return true;
  return false;
}

/**
 * CRT settings from data. undefined or null is 'off'; a string is a preset id; an object is
 * laid over 'off' with each value clamped to 0..1. Anything else throws a ScanError.
 */
export function resolveCrt(input: unknown): CrtSettings {
  const out: CrtSettings = { ...CRT_PRESETS.off };
  if (input === undefined || input === null) return out;
  if (typeof input === 'string') {
    const id = input.trim();
    if (!crtIsPreset(id)) throw new ScanError(`Unknown CRT preset "${input}". Use off, subtle or arcade, or an object of settings.`);
    return { ...CRT_PRESETS[id] };
  }
  if (!isObject(input)) throw new ScanError('CRT settings must be a preset name (off, subtle or arcade) or an object of settings from 0 to 1, for example { "bloom": 0.6, "scanlines": 0.2 }.');
  for (const key of Object.keys(input)) {
    if (!crtIsKey(key)) throw new ScanError(`Unknown CRT setting "${key}". Use bloom, scanlines, persistence, vignette, noise or flicker.`);
    const value = input[key];
    if (value === undefined || value === null) continue;
    if (!isNum(value)) throw new ScanError(`CRT setting "${key}" must be a number from 0 to 1.`);
    out[key] = clamp(value, 0, 1);
  }
  return out;
}

/* ----------------------------------------------------------------- maths */

const CRT_BLACK = '#000000';
const CRT_WHITE = '#ffffff';
const CRT_GREY = '#808080';
/** One 8-bit level, for the rounding guard on the persistence fade. */
const CRT_LEVEL = '#010101';
/** The persistence buffer fades at most once per this many seconds of renderer time (see persistFrame). */
const CRT_FADE_STEP = 0.01;
/** Flicker plus the boot's settle dips never darken a frame by more than this, under the 5 percent limit. */
const CRT_MAX_DARK = 0.045;
/** Seeded flicker values per second. */
const CRT_FLICKER_RATE = 6;
/** Grain steps per second when it moves. */
const CRT_GRAIN_RATE = 8;
/** Seconds for the hum bar to roll once up the screen. */
const CRT_HUM_PERIOD = 10;
const CRT_SEED_FLICKER = 7919;
const CRT_SEED_GRAIN = 104729;

/** Side of the grain tile, device px. */
export const CRT_GRAIN_SIZE = 128;

/** Phosphor decay factor per scheme, matched on theme.name. Any other theme gets 1. */
const CRT_PHOSPHOR: Readonly<Record<string, number>> = Object.freeze({
  'Phosphor Mono': 1.75,
  'Amber Mono': 1.4,
  'Ice Mono': 1,
  'UV Violet': 0.75,
  'Night Red': 0.65,
  'P4 White': 0.45,
  'VFD Teal': 0.15,
  'LCD Positive': 1.4,
});

const crtSmoothstep = (e0: number, e1: number, x: number): number => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};

const crtEaseOut = (t: number): number => 1 - (1 - clamp(t, 0, 1)) ** 3;

/** Overshoot of the ease-out-back curve, chosen so the opening picture peaks at a scale of 1.035. */
const CRT_BACK = 0.982;

const crtEaseOutBack = (t: number): number => {
  const u = clamp(t, 0, 1) - 1;
  return 1 + (CRT_BACK + 1) * u ** 3 + CRT_BACK * u ** 2;
};

/** A seeded value in 0..1: the first number mulberry32 gives for this seed. */
const crtSeed = (n: number): number => mulberry32(n)();

/** From a to b as f runs 0 to 1, easing in and out, so a chain of these has no corners. */
const crtBlend = (a: number, b: number, f: number): number => a + (b - a) * f * f * (3 - 2 * f);

/**
 * The phosphor time constant in seconds: 200 ms times persistence times the scheme factor
 * (Phosphor Mono 1.75, Amber Mono 1.4, Ice Mono 1, UV Violet 0.75, Night Red 0.65, P4 White 0.45,
 * VFD Teal 0.15, LCD Positive 1.4, any other theme 1), capped at 220 ms, or 260 ms on a reflective scheme.
 */
export function crtTau(theme: Pick<ScanTheme, 'name' | 'lit'>, persistence: number): number {
  const factor = Object.prototype.hasOwnProperty.call(CRT_PHOSPHOR, theme.name) ? CRT_PHOSPHOR[theme.name] : 1;
  const p = isNum(persistence) ? clamp(persistence, 0, 1) : 0;
  return Math.min(theme.lit ? 0.22 : 0.26, 0.2 * p * factor);
}

/** Share of the persisted picture left after dt seconds: exp(-dt / tau), and 0 with no persistence. */
export const crtDecay = (dt: number, tau: number): number => (tau > 0 ? Math.exp(-Math.max(0, dt) / tau) : 0);

/**
 * The scanline tile: a grey multiplier for each device row of one repeat, 1 on bright rows
 * and 1 - strength on dark rows. Two renderer px make a line pair, even renderer rows bright
 * and odd rows dark, locked to the canvas origin, so the 25 percent dither and the lit scan
 * dither (both on even rows) stay fully lit. A device row that straddles two renderer rows
 * gets the share of each. The repeat is round(2 * dpr) rows when 2 * dpr is whole (dpr 1, 1.5,
 * 2, 3), and otherwise the fewest line pairs that end on a whole device row (5 rows at dpr 1.25),
 * so the stripes never drift against the renderer's rows.
 */
export function crtScanlineTile(dpr: number, strength: number): number[] {
  const r = isNum(dpr) && dpr > 0 ? dpr : 1;
  const s = isNum(strength) ? clamp(strength, 0, 1) : 0;
  let pairs = 1;
  while (pairs < 8 && Math.abs(2 * r * pairs - Math.round(2 * r * pairs)) > 1e-6) pairs++;
  const whole = Math.abs(2 * r * pairs - Math.round(2 * r * pairs)) <= 1e-6;
  const rows = Math.max(1, Math.round(2 * r * (whole ? pairs : 1)));
  const row = whole ? r : rows / 2;
  // Bright length from the origin down to x, device px.
  const litTo = (x: number): number => {
    const full = Math.floor(x / (2 * row));
    return full * row + Math.min(x - full * 2 * row, row);
  };
  const tile: number[] = [];
  for (let y = 0; y < rows; y++) tile.push(1 - s * (1 - (litTo(y + 1) - litTo(y))));
  return tile;
}

/**
 * The grain tile, CRT_GRAIN_SIZE square, from mulberry32 with seed 1: how much each device px
 * darkens, 0 to 255. At amplitude a the grey multiplier is 1 - a * value / 255, in [1 - a, 1].
 */
export function crtGrainTile(): Uint8Array {
  const rand = mulberry32(1);
  const tile = new Uint8Array(CRT_GRAIN_SIZE * CRT_GRAIN_SIZE);
  for (let i = 0; i < tile.length; i++) tile[i] = Math.floor(rand() * 256);
  return tile;
}

/** Where moving grain sits at this time: a seeded whole-pixel offset that changes 8 times a second. */
export function crtGrainShift(time: number): [number, number] {
  const step = Math.floor(Math.max(0, isNum(time) ? time : 0) * CRT_GRAIN_RATE);
  return [Math.floor(crtSeed(CRT_SEED_GRAIN + 2 * step) * CRT_GRAIN_SIZE), Math.floor(crtSeed(CRT_SEED_GRAIN + 2 * step + 1) * CRT_GRAIN_SIZE)];
}

/** Smooth seeded noise in 0..1 for the flicker: a new seeded value every 1/6 s, eased between. */
export function crtFlickerNoise(time: number): number {
  const t = Math.max(0, isNum(time) ? time : 0) * CRT_FLICKER_RATE;
  const step = Math.floor(t);
  return crtBlend(crtSeed(CRT_SEED_FLICKER + step), crtSeed(CRT_SEED_FLICKER + step + 1), t - step);
}

/** The vignette's grey multiplier at radius r (0 at the centre, 1 at the corners, elliptical by aspect). */
export const crtVignette = (r: number, strength: number): number => 1 - strength * crtSmoothstep(0.62, 1, r);

/* ------------------------------------------------------------------ boot */

/** Which power-on a pass plays: none, the two emissive boots, or the reflective fade. */
export type CrtBootProfile = CrtPresetId | 'lcd';

export type CrtBootPhase = 'ground' | 'spot' | 'line' | 'open' | 'settle' | 'fade' | 'done';

/** The boot at one moment. At rest ('done') every gain is 1, the picture is fully open and nothing extra is drawn. */
export interface CrtBootState {
  phase: CrtBootPhase;
  /** Side of the centre spot, renderer px, and its brightness. */
  spot: number;
  spotAlpha: number;
  /** How far the line has stretched from the 4 px spot to the full width, 0 to 1, and its brightness (the body at 80 percent of it). */
  line: number;
  lineAlpha: number;
  /** Vertical scale of the art plane about the centre line; 0 hides it. */
  open: number;
  /** Alpha of the raster band behind the opening picture. */
  band: number;
  /** Picture gain, drawn as a second 'lighter' pass at gain - 1. */
  gain: number;
  /** Bloom gain. */
  bloom: number;
  /** How far scanlines, grain and vignette have faded in, 0 to 1. */
  fx: number;
  /** Frame brightness during the settle dips. */
  dim: number;
  /** Opacity of the art plane (the reflective fade-in). */
  alpha: number;
}

/** How long each boot lasts, seconds. */
export const CRT_BOOT_SECONDS: Readonly<Record<CrtBootProfile, number>> = Object.freeze({ off: 0, subtle: 0.7, arcade: 1.2, lcd: 0.45 });

/** Seconds after boot() at which the picture opens. Start the renderer's draw-in then. */
export const CRT_DRAW_IN_AT: Readonly<Record<CrtBootProfile, number>> = Object.freeze({ off: 0, subtle: 0.32, arcade: 0.45, lcd: 0 });

interface CrtBootTimes {
  /** When each step ends, seconds after boot(). */
  ground: number;
  spot: number;
  line: number;
  open: number;
  end: number;
  /** Picture gain as the picture opens, falling to 1. */
  gain: number;
  /** Bloom gain as the settle starts, falling to 1. */
  settle: number;
  /** Ease-out-back (true) or ease-out cubic as the picture opens. */
  overshoot: boolean;
  /** Start times of the 40 ms dips of 4 percent. */
  dips: readonly number[];
}

const CRT_BOOT_STEPS: Readonly<Record<'subtle' | 'arcade', CrtBootTimes>> = Object.freeze({
  subtle: Object.freeze({ ground: 0.06, spot: 0.16, line: 0.32, open: 0.5, end: 0.7, gain: 1.4, settle: 1.25, overshoot: false, dips: [] }),
  arcade: Object.freeze({ ground: 0.12, spot: 0.27, line: 0.45, open: 0.72, end: 1.2, gain: 1.8, settle: 1.5, overshoot: true, dips: [0.86, 1.02] }),
});

/**
 * The boot these settings play on this theme: 'off' when every setting is 0, 'lcd' on a
 * reflective scheme, otherwise the nearer of the subtle and arcade presets. Bloom is left out
 * of the comparison because the renderer sets it to 0 when its glow is off, and that must not
 * change the boot.
 */
export function crtBootProfile(settings: CrtSettings, theme: Pick<ScanTheme, 'lit'>): CrtBootProfile {
  if (!crtAnyOn(settings)) return 'off';
  if (!theme.lit) return 'lcd';
  let subtle = 0;
  let arcade = 0;
  for (let i = 0; i < CRT_KEYS.length; i++) {
    const key = CRT_KEYS[i];
    if (key === 'bloom') continue;
    subtle += (settings[key] - CRT_PRESETS.subtle[key]) ** 2;
    arcade += (settings[key] - CRT_PRESETS.arcade[key]) ** 2;
  }
  return arcade < subtle ? 'arcade' : 'subtle';
}

/** Seconds from boot() to the start of the renderer's draw-in: 0.45 arcade, 0.32 subtle, 0 on LCD and off. */
export const crtDrawInDelay = (settings: CrtSettings, theme: Pick<ScanTheme, 'lit'>): number => CRT_DRAW_IN_AT[crtBootProfile(settings, theme)];

/**
 * The boot t seconds after it started. Arcade (1.2 s): ground only; a centre spot that grows from
 * 2 to 4 px and blooms at double gain (its first two frames at 60 percent); the spot stretching into
 * a full-width line with bright 4 px ends; the picture opening from the centre line with an
 * overshoot, a fading raster band behind it and a falling picture gain; then the settle, where bloom
 * gain falls to 1, two short dips pass and scanlines, grain and vignette fade in. Subtle (0.7 s) is
 * the same, quicker, with no overshoot and no dips. LCD fades the art plane in over 0.45 s.
 * Writes into `into` when given, so the frame loop allocates nothing.
 */
export function crtBootAt(profile: CrtBootProfile, t: number, into?: CrtBootState): CrtBootState {
  const s: CrtBootState = into ?? { phase: 'done', spot: 0, spotAlpha: 0, line: 0, lineAlpha: 0, open: 1, band: 0, gain: 1, bloom: 1, fx: 1, dim: 1, alpha: 1 };
  s.phase = 'done';
  s.spot = 0;
  s.spotAlpha = 0;
  s.line = 0;
  s.lineAlpha = 0;
  s.open = 1;
  s.band = 0;
  s.gain = 1;
  s.bloom = 1;
  s.fx = 1;
  s.dim = 1;
  s.alpha = 1;
  if (profile === 'off' || !isNum(t) || t < 0 || t >= CRT_BOOT_SECONDS[profile]) return s;
  if (profile === 'lcd') {
    s.phase = 'fade';
    s.alpha = crtEaseOut(t / CRT_BOOT_SECONDS.lcd);
    return s;
  }
  const T = CRT_BOOT_STEPS[profile];
  s.fx = 0;
  if (t < T.ground) {
    s.phase = 'ground';
    s.open = 0;
    return s;
  }
  if (t < T.spot) {
    s.phase = 'spot';
    s.open = 0;
    s.spot = 2 + (2 * (t - T.ground)) / (T.spot - T.ground);
    s.spotAlpha = t - T.ground < 2 / 60 ? 0.6 : 1;
    s.bloom = 2;
    return s;
  }
  if (t < T.line) {
    const p = (t - T.spot) / (T.line - T.spot);
    s.phase = 'line';
    s.open = 0;
    s.line = crtEaseOut(p);
    s.lineAlpha = 1;
    s.bloom = 2 + (T.settle - 2) * p;
    return s;
  }
  if (t < T.open) {
    const p = (t - T.line) / (T.open - T.line);
    s.phase = 'open';
    s.open = 0.02 + 0.98 * (T.overshoot ? crtEaseOutBack(p) : crtEaseOut(p));
    s.band = 0.12 * (1 - p);
    s.gain = T.gain + (1 - T.gain) * p;
    s.line = 1;
    s.lineAlpha = Math.max(0, 1 - p / 0.4);
    s.bloom = T.settle;
    return s;
  }
  const p = (t - T.open) / (T.end - T.open);
  s.phase = 'settle';
  s.fx = p;
  s.bloom = T.settle + (1 - T.settle) * p;
  for (let i = 0; i < T.dips.length; i++) if (t >= T.dips[i] && t < T.dips[i] + 0.04) s.dim = 0.96;
  return s;
}

/* -------------------------------------------------------------- the pass */

/** One frame to composite. width and height are the output canvas size in device px; clock is the renderer clock, seconds. */
export interface CrtFrame {
  width: number;
  height: number;
  dpr: number;
  theme: ScanTheme;
  clock: number;
  motion: boolean;
  transparent: boolean;
}

export interface CrtPass {
  /** False when every setting is 0 and no boot is running: the renderer then draws straight to its canvas. */
  readonly active: boolean;
  set(settings: CrtSettings): void;
  /** The offscreen context to draw one frame of art into, in device px, the same size as the output. Cleared, identity transform. */
  scene(width: number, height: number): CanvasRenderingContext2D;
  /** Composite the scene onto the output canvas with every effect that is on, and the boot while one runs. */
  present(frame: CrtFrame): void;
  /** Start the power-on at this renderer clock time. Ignored while every setting is 0. */
  boot(clock: number): void;
  /** Forget persistence, for example after a resize or new data. */
  reset(): void;
  dispose(): void;
}

type CrtSurface = HTMLCanvasElement | OffscreenCanvas;

type Crt2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

interface CrtBuffer {
  canvas: CrtSurface;
  ctx: Crt2D;
}

/** A new buffer: an OffscreenCanvas where there is one, else a detached canvas element. */
function crtSurface(w: number, h: number): CrtBuffer {
  if (typeof OffscreenCanvas === 'function') {
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    if (ctx) return { canvas, ctx };
  }
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (ctx) return { canvas, ctx };
  }
  throw new ScanError('The CRT pass needs a browser canvas: OffscreenCanvas, or a document to make canvases in.');
}

/** The buffer at this size: made on first use, resized only when the size changes. */
function crtFit(buf: CrtBuffer | null, w: number, h: number): CrtBuffer {
  if (!buf) return crtSurface(w, h);
  if (buf.canvas.width !== w) buf.canvas.width = w;
  if (buf.canvas.height !== h) buf.canvas.height = h;
  return buf;
}

/** Size of a buffer `level` halvings below n px. */
const crtLevel = (n: number, level: number): number => Math.max(1, Math.ceil(n / 2 ** level));

/**
 * Halvings for the fallback blur. n halvings down and n doublings back up spread a pixel with a
 * sigma of about sqrt((4^n - 1) / 3) px of the buffer it starts in.
 */
const crtLevels = (sigma: number): number => clamp(Math.round(Math.log2(sigma * Math.sqrt(3))), 1, 4);

/** Does ctx.filter blur here? Tried once per pass on a 16 px canvas, never in the frame loop. */
function crtProbeBlur(): boolean {
  try {
    const c = crtSurface(16, 16).ctx;
    const before: unknown = c.filter;
    if (typeof before !== 'string') return false;
    c.filter = 'blur(2px)';
    const after: unknown = c.filter;
    if (after !== 'blur(2px)') return false;
    c.fillStyle = CRT_WHITE;
    c.fillRect(6, 6, 4, 4);
    c.filter = 'none';
    return c.getImageData(4, 8, 1, 1).data[3] > 16;
  } catch {
    return false;
  }
}

function crtRgb(color: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{6})$/i.exec(color.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Luminosity in 0..1, weighted as the 'saturation' and 'color' blend modes weigh it. */
const crtLum = (rgb: readonly number[]): number => (0.3 * rgb[0] + 0.59 * rgb[1] + 0.11 * rgb[2]) / 255;

/** Same scheme, as far as the art plane can tell. */
function crtSameInks(a: ScanTheme, b: ScanTheme): boolean {
  return (
    a.name === b.name &&
    a.lit === b.lit &&
    a.background === b.background &&
    a.rowFill === b.rowFill &&
    a.back === b.back &&
    a.front === b.front &&
    a.scan === b.scan &&
    a.plinth === b.plinth &&
    a.axis === b.axis &&
    a.dots === b.dots &&
    a.glow === b.glow
  );
}

/** A repeating tile of black at the given alphas (0..255), row by row. */
function crtPattern(c: CanvasRenderingContext2D, w: number, h: number, alpha: ArrayLike<number>): CanvasPattern | null {
  const tile = crtSurface(w, h);
  const img = tile.ctx.createImageData(w, h);
  for (let i = 0; i < w * h; i++) img.data[i * 4 + 3] = alpha[i];
  tile.ctx.putImageData(img, 0, 0);
  return c.createPattern(tile.canvas, 'repeat');
}

/** The vignette as black at 1 - crtVignette(r, 1), in a unit circle that present() stretches to the corners. */
function crtVignetteGradient(c: CanvasRenderingContext2D): CanvasGradient {
  const g = c.createRadialGradient(0, 0, 0, 0, 0, 1);
  g.addColorStop(0, 'rgba(0,0,0,0)');
  for (let i = 0; i <= 12; i++) {
    const r = 0.62 + (0.38 * i) / 12;
    g.addColorStop(r, `rgba(0,0,0,${(1 - crtVignette(r, 1)).toFixed(4)})`);
  }
  return g;
}

/** The hum bar's raised-cosine profile in the glow colour, over a unit height that present() stretches. */
function crtHumGradient(c: CanvasRenderingContext2D, glow: string): CanvasGradient | null {
  const rgb = crtRgb(glow);
  if (!rgb) return null;
  const g = c.createLinearGradient(0, 0, 0, 1);
  for (let i = 0; i <= 8; i++) g.addColorStop(i / 8, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${(0.5 - 0.5 * Math.cos((Math.PI * i) / 4)).toFixed(4)})`);
  return g;
}

/** Draw a halo buffer over the whole output at an alpha that may pass 1 (boot gain): once per whole step. */
function crtScreen(out: CanvasRenderingContext2D, img: CrtSurface, sw: number, sh: number, w: number, h: number, alpha: number): void {
  for (let a = alpha; a > 0.002; a -= 1) {
    out.globalAlpha = Math.min(1, a);
    out.drawImage(img, 0, 0, sw, sh, 0, 0, w, h);
  }
}

/** dst = src scaled to dst's size through a canvas filter. */
function crtBlurInto(dst: CrtBuffer, src: CrtBuffer, filter: string): void {
  const c = dst.ctx;
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.globalAlpha = 1;
  c.globalCompositeOperation = 'source-over';
  c.clearRect(0, 0, dst.canvas.width, dst.canvas.height);
  c.filter = filter;
  c.drawImage(src.canvas, 0, 0, src.canvas.width, src.canvas.height, 0, 0, dst.canvas.width, dst.canvas.height);
  c.filter = 'none';
}

/** dst = src scaled to dst's size, smoothed. */
function crtCopy(dst: CrtBuffer, src: CrtBuffer): void {
  const c = dst.ctx;
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.globalAlpha = 1;
  c.globalCompositeOperation = 'copy';
  c.drawImage(src.canvas, 0, 0, src.canvas.width, src.canvas.height, 0, 0, dst.canvas.width, dst.canvas.height);
}

/**
 * One boot frame of an emissive scheme, drawn with 'lighten' over the faded persistence buffer:
 * the ground, the spot or the line, or the opening picture. Only 'lighten' goes in, so nothing
 * builds up there; the raster band and the picture gain go on the output (crtBootLight).
 */
function crtBootFrame(c: Crt2D, scene: CrtSurface, st: CrtBootState, W: number, H: number, r: number, th: ScanTheme, transparent: boolean): void {
  const cx = W / 2;
  const cy = H / 2;
  c.globalAlpha = 1;
  c.globalCompositeOperation = 'lighten';
  if (!transparent) {
    c.fillStyle = th.background;
    c.fillRect(0, 0, W, H);
  }
  if (st.phase === 'spot') {
    const s = st.spot * r;
    c.globalAlpha = st.spotAlpha;
    c.fillStyle = th.scan;
    c.fillRect(cx - s / 2, cy - s / 2, s, s);
  }
  if (st.phase === 'open') {
    const h = H * st.open;
    c.globalAlpha = 1;
    c.drawImage(scene, 0, 0, scene.width, scene.height, 0, cy - h / 2, W, h);
  }
  if (st.lineAlpha > 0) {
    const e = 4 * r;
    const len = e + (W - e) * st.line;
    const x = cx - len / 2;
    c.fillStyle = th.scan;
    c.globalAlpha = 0.8 * st.lineAlpha;
    c.fillRect(x, cy - r, len, 2 * r);
    c.globalAlpha = st.lineAlpha;
    c.fillRect(x, cy - e / 2, e, e);
    c.fillRect(x + len - e, cy - e / 2, e, e);
  }
  c.globalAlpha = 1;
}

/**
 * The opening picture's raster band (not on a transparent canvas, which has no ground to light)
 * and its falling gain, on the output over the persisted picture, so each frame shows them at
 * the spec's strength: drawn into the persistence buffer they would add up frame on frame.
 */
function crtBootLight(out: CanvasRenderingContext2D, scene: CrtSurface, st: CrtBootState, W: number, H: number, th: ScanTheme, transparent: boolean): void {
  const h = H * st.open;
  const y = H / 2 - h / 2;
  if (st.band > 0 && !transparent) {
    out.globalCompositeOperation = 'screen';
    out.globalAlpha = st.band;
    out.fillStyle = th.glow;
    out.fillRect(0, y, W, h);
  }
  if (st.gain > 1) {
    out.globalCompositeOperation = 'lighter';
    out.globalAlpha = Math.min(1, st.gain - 1);
    out.drawImage(scene, 0, 0, scene.width, scene.height, 0, y, W, h);
  }
}

/**
 * A CRT pass for one output canvas. Per frame, while the pass is active:
 *   const c = crt.scene(canvas.width, canvas.height);   // draw the ground (unless transparent) and the module art into c
 *   crt.present({ width: canvas.width, height: canvas.height, dpr, theme, clock, motion, transparent });
 *   // then draw labels and tags on the output canvas, which present() leaves in its own state
 * While bloom is above 0 on a lit scheme, leave shadowBlur off on art layers (the bloom replaces it;
 * tags keep their glow), and set bloom to 0 when the renderer's glow is off. After boot(clock), start
 * the draw-in crtDrawInDelay(settings, theme) seconds later. Up to five passes can share a page.
 */
export function createCrt(output: CanvasRenderingContext2D): CrtPass {
  const out = output;
  const cfg: CrtSettings = { ...CRT_PRESETS.off };
  const st = crtBootAt('off', 0);
  const chain: (CrtBuffer | null)[] = [];
  let disposed = false;
  let sceneBuf: CrtBuffer | null = null;
  let ghostBuf: CrtBuffer | null = null;
  let keyBuf: CrtBuffer | null = null;
  let innerBuf: CrtBuffer | null = null;
  let outerBuf: CrtBuffer | null = null;
  // The output size and pixel ratio the filters, blur levels and buffers are for.
  let width = 0;
  let height = 0;
  let ratio = 0;
  let innerFilter = 'none';
  let outerFilter = 'none';
  let innerLevels = 1;
  let outerLevels = 1;
  let canBlur: boolean | null = null;
  let scanPattern: CanvasPattern | null = null;
  let scanRatio = 0;
  let grainPattern: CanvasPattern | null = null;
  let grainMade = false;
  let vignette: CanvasGradient | null = null;
  let hum: CanvasGradient | null = null;
  let humGlow = '';
  // The scheme of the last frame, and what the stages need from it.
  let theme: ScanTheme | null = null;
  let groundLow = 0;
  let groundHigh = 255;
  let frontKey = 0.3;
  let vfd = false;
  let wasTransparent = false;
  // Time: the renderer clock of the last frame, and the dt accumulated since the pass began.
  let lastClock: number | null = null;
  let time = 0;
  let fadeWait = 0;
  let fresh = true;
  let bootAt: number | null = null;
  let flickerStep = -1;
  let flickerA = 0;
  let flickerB = 0;
  let grainStep = -1;
  let grainX = 0;
  let grainY = 0;

  function useSize(W: number, H: number, r: number): void {
    width = W;
    height = H;
    if (r !== ratio) {
      ratio = r;
      // Inner halo sigma 4 renderer px on the half-size key, outer 12 px on the quarter-size copy.
      innerFilter = `blur(${(2 * r).toFixed(2)}px)`;
      outerFilter = `blur(${(3 * r).toFixed(2)}px)`;
      innerLevels = crtLevels(2 * r);
      outerLevels = crtLevels(3 * r);
    }
    fresh = true;
  }

  function useTheme(th: ScanTheme): void {
    if (!theme || !crtSameInks(theme, th)) {
      // A new scheme is a new monitor: two hues never mix in the persistence buffer.
      fresh = true;
      const ground = crtRgb(th.background);
      groundLow = ground ? Math.min(ground[0], ground[1], ground[2]) : 0;
      groundHigh = ground ? Math.max(ground[0], ground[1], ground[2]) : 255;
      const front = crtRgb(th.front);
      frontKey = front ? crtLum(front) ** 4 : 0.3;
      vfd = th.name === 'VFD Teal';
    }
    theme = th;
  }

  const chainAt = (level: number): CrtBuffer => {
    const b = crtFit(chain[level] ?? null, crtLevel(width, level), crtLevel(height, level));
    chain[level] = b;
    return b;
  };

  /** The fallback blur: halve `levels` times from src (at `level`), then double back up into dst. */
  function chainBlur(src: CrtBuffer, dst: CrtBuffer, level: number, levels: number): void {
    let cur = src;
    for (let L = level + 1; L <= level + levels; L++) {
      const next = chainAt(L);
      crtCopy(next, cur);
      cur = next;
    }
    for (let L = level + levels - 1; L >= level; L--) {
      const next = L === level ? dst : chainAt(L);
      crtCopy(next, cur);
      cur = next;
    }
  }

  /**
   * The persisted picture, or a scratch frame for the boot when there is no persistence.
   * Emissive: fade toward black, then 'lighten' the new frame over it. Reflective: fade toward
   * white and 'darken', so dark ink lingers and fades back into the glass. The fade runs at most
   * every CRT_FADE_STEP seconds with k = exp(-dt / tau) for all the dt since the last fade, so a
   * capture at update(1/60) fades exactly as live playback at 60 Hz does.
   */
  function persistFrame(scene: CrtSurface, W: number, H: number, r: number, th: ScanTheme, tau: number, dt: number, transparent: boolean): CrtSurface {
    const P = (ghostBuf = crtFit(ghostBuf, W, H));
    const c = P.ctx;
    const lit = th.lit;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.globalAlpha = 1;
    c.globalCompositeOperation = 'source-over';
    if (fresh || tau <= 0) {
      c.clearRect(0, 0, W, H);
      fadeWait = 0;
      fresh = tau <= 0;
    } else {
      fadeWait += dt;
      if (fadeWait >= CRT_FADE_STEP) {
        const k = crtDecay(fadeWait, tau);
        fadeWait = 0;
        c.globalAlpha = 1 - k;
        c.fillStyle = lit ? CRT_BLACK : CRT_WHITE;
        c.fillRect(0, 0, W, H);
        // 8-bit rounding stalls a fade once its step is under half a level. Below the ground (or, on
        // LCD, above the glass) that never shows; when a stalled level could, step every channel one
        // level on, so residue always drains past the ground.
        if (0.5 / (1 - k) > (lit ? groundLow : 255 - groundHigh) - 0.5) {
          c.globalAlpha = 1;
          c.globalCompositeOperation = lit ? 'difference' : 'lighter';
          c.fillStyle = CRT_LEVEL;
          c.fillRect(0, 0, W, H);
        }
      }
    }
    if (lit && st.phase !== 'settle' && st.phase !== 'done') {
      crtBootFrame(c, scene, st, W, H, r, th, transparent);
    } else if (lit) {
      c.globalAlpha = 1;
      c.globalCompositeOperation = 'lighten';
      c.drawImage(scene, 0, 0);
    } else {
      c.globalAlpha = 1;
      c.globalCompositeOperation = 'darken';
      if (st.alpha < 1) {
        if (!transparent) {
          c.fillStyle = th.background;
          c.fillRect(0, 0, W, H);
        }
        c.globalAlpha = st.alpha;
      }
      c.drawImage(scene, 0, 0);
      c.globalAlpha = 1;
    }
    return P.canvas;
  }

  /** Multiply by the scanline tile (or VFD Teal's two wires) before the bloom, so halos refill the gaps. */
  function scanlines(W: number, H: number, r: number, s: number, transparent: boolean): void {
    out.globalCompositeOperation = transparent ? 'destination-out' : 'source-over';
    if (vfd) {
      out.globalAlpha = Math.min(0.5, 1.5 * s);
      out.fillStyle = CRT_BLACK;
      out.fillRect(0, Math.round(H / 3), W, 1);
      out.fillRect(0, Math.round((2 * H) / 3), W, 1);
      return;
    }
    if (scanRatio !== r) {
      scanRatio = r;
      const rows = crtScanlineTile(r, 1);
      scanPattern = crtPattern(out, 1, rows.length, rows.map(m => Math.round(255 * (1 - m))));
    }
    if (!scanPattern) return;
    out.globalAlpha = s;
    out.fillStyle = scanPattern;
    out.fillRect(0, 0, W, H);
  }

  /**
   * Halation. Key: the picture at half size, desaturated, multiplied by itself twice (luma to the
   * fourth power: on Ice, back ink keeps 6 percent, front 32, scan 87, the ground nothing), re-hued
   * with theme.glow. Inner halo: blurred at half size; outer: blurred from a quarter-size copy.
   * Both are added with 'screen', at 0.9 and 0.5 of the strength. A transparent canvas has no ground
   * to weigh light against, so its key is the picture's coverage in theme.glow at the front ink's weight.
   */
  function bloom(pic: CrtSurface, W: number, H: number, th: ScanTheme, transparent: boolean, strength: number): void {
    const hw = crtLevel(W, 1);
    const hh = crtLevel(H, 1);
    const qw = crtLevel(W, 2);
    const qh = crtLevel(H, 2);
    const K = (keyBuf = crtFit(keyBuf, hw, hh));
    const I = (innerBuf = crtFit(innerBuf, hw, hh));
    const Q = (outerBuf = crtFit(outerBuf, qw, qh));
    const k = K.ctx;
    k.setTransform(1, 0, 0, 1, 0, 0);
    k.globalAlpha = 1;
    k.globalCompositeOperation = 'copy';
    k.drawImage(pic, 0, 0, W, H, 0, 0, hw, hh);
    if (transparent) {
      k.globalCompositeOperation = 'source-in';
      k.fillStyle = th.glow;
      k.fillRect(0, 0, hw, hh);
    } else {
      k.globalCompositeOperation = 'saturation';
      k.fillStyle = CRT_GREY;
      k.fillRect(0, 0, hw, hh);
      k.globalCompositeOperation = 'multiply';
      k.drawImage(K.canvas, 0, 0);
      k.drawImage(K.canvas, 0, 0);
      k.globalCompositeOperation = 'color';
      k.fillStyle = th.glow;
      k.fillRect(0, 0, hw, hh);
    }
    if (canBlur === null) canBlur = crtProbeBlur();
    if (canBlur) {
      crtBlurInto(I, K, innerFilter);
      crtBlurInto(Q, K, outerFilter);
    } else {
      chainBlur(K, I, 1, innerLevels);
      crtCopy(Q, K);
      chainBlur(Q, Q, 2, outerLevels);
    }
    const weight = transparent ? frontKey : 1;
    out.globalCompositeOperation = 'screen';
    crtScreen(out, I.canvas, hw, hh, W, H, 0.9 * strength * weight);
    crtScreen(out, Q.canvas, qw, qh, W, H, 0.5 * strength * weight);
  }

  /** Darken toward the corners: 1 - v * smoothstep(0.62, 1, r), r = 1 at the corners, elliptical by aspect. */
  function vignetteStage(W: number, H: number, v: number): void {
    if (!vignette) vignette = crtVignetteGradient(out);
    out.globalCompositeOperation = 'source-over';
    out.globalAlpha = v;
    out.fillStyle = vignette;
    out.setTransform((W / 2) * Math.SQRT2, 0, 0, (H / 2) * Math.SQRT2, W / 2, H / 2);
    out.fillRect(-1, -1, 2, 2);
    out.setTransform(1, 0, 0, 1, 0, 0);
  }

  /** Static grain, or grain that jumps to a seeded offset 8 times a second. Never regenerated, never snow. */
  function grain(W: number, H: number, a: number, moving: boolean): void {
    if (!grainMade) {
      grainMade = true;
      grainPattern = crtPattern(out, CRT_GRAIN_SIZE, CRT_GRAIN_SIZE, crtGrainTile());
    }
    if (!grainPattern) return;
    out.globalCompositeOperation = 'source-over';
    out.globalAlpha = a;
    out.fillStyle = grainPattern;
    if (!moving) {
      out.fillRect(0, 0, W, H);
      return;
    }
    const step = Math.floor(time * CRT_GRAIN_RATE);
    if (step !== grainStep) {
      grainStep = step;
      [grainX, grainY] = crtGrainShift(time);
    }
    // The pattern is anchored to the transform's origin, so moving the origin moves the grain.
    out.setTransform(1, 0, 0, 1, grainX, grainY);
    out.fillRect(-grainX, -grainY, W, H);
    out.setTransform(1, 0, 0, 1, 0, 0);
  }

  /** Multiply the frame by 1 - 0.02 * flicker * noise, and by the boot's settle dips; under 5 percent in all. */
  function flicker(W: number, H: number, transparent: boolean): void {
    let dark = 0;
    if (cfg.flicker > 0) {
      const t = time * CRT_FLICKER_RATE;
      const step = Math.floor(t);
      if (step !== flickerStep) {
        flickerStep = step;
        flickerA = crtSeed(CRT_SEED_FLICKER + step);
        flickerB = crtSeed(CRT_SEED_FLICKER + step + 1);
      }
      dark = 0.02 * cfg.flicker * crtBlend(flickerA, flickerB, t - step);
    }
    if (st.dim < 1) dark = 1 - (1 - dark) * st.dim;
    dark = Math.min(CRT_MAX_DARK, dark);
    if (dark <= 0) return;
    out.globalCompositeOperation = transparent ? 'destination-out' : 'source-over';
    out.globalAlpha = dark;
    out.fillStyle = CRT_BLACK;
    out.fillRect(0, 0, W, H);
  }

  /** A bar 30 percent of the height in theme.glow, raised-cosine profile, rolling up once every 10 s. */
  function humBar(W: number, H: number, th: ScanTheme): void {
    if (humGlow !== th.glow) {
      humGlow = th.glow;
      hum = crtHumGradient(out, th.glow);
    }
    if (!hum) return;
    const bar = 0.3 * H;
    const top = H - ((time / CRT_HUM_PERIOD) % 1) * (H + bar);
    out.globalCompositeOperation = 'screen';
    out.globalAlpha = 0.04 * cfg.flicker;
    out.fillStyle = hum;
    out.setTransform(1, 0, 0, bar, 0, top);
    out.fillRect(0, 0, W, 1);
    out.setTransform(1, 0, 0, 1, 0, 0);
  }

  function present(frame: CrtFrame): void {
    if (disposed || !sceneBuf) return;
    const W = Math.max(1, Math.round(isNum(frame.width) ? frame.width : 1));
    const H = Math.max(1, Math.round(isNum(frame.height) ? frame.height : 1));
    const r = isNum(frame.dpr) && frame.dpr > 0 ? frame.dpr : 1;
    const th = frame.theme;
    const motion = frame.motion;
    const transparent = frame.transparent;
    const clock = isNum(frame.clock) ? frame.clock : (lastClock ?? 0);
    const dt = lastClock === null ? 0 : Math.max(0, clock - lastClock);
    lastClock = clock;
    time += dt;
    if (W !== width || H !== height || r !== ratio) useSize(W, H, r);
    if (th !== theme) useTheme(th);
    if (transparent !== wasTransparent) {
      wasTransparent = transparent;
      fresh = true;
    }
    // Reduced motion: no boot, no trails, no flicker or hum, still grain. The looks stay.
    if (!motion) bootAt = null;
    const profile = crtBootProfile(cfg, th);
    const since = bootAt === null ? 0 : Math.max(0, clock - bootAt);
    const booting = bootAt !== null && profile !== 'off' && since < CRT_BOOT_SECONDS[profile];
    if (!booting) bootAt = null;
    crtBootAt(booting ? profile : 'off', since, st);
    const scene = sceneBuf.canvas;
    out.save();
    out.setTransform(1, 0, 0, 1, 0, 0);
    if (out.filter !== 'none' && typeof out.filter === 'string') out.filter = 'none';
    out.imageSmoothingEnabled = true;
    out.globalAlpha = 1;
    out.globalCompositeOperation = 'copy';
    if (!crtAnyOn(cfg)) {
      out.drawImage(scene, 0, 0);
      out.restore();
      fresh = true;
      return;
    }
    const lit = th.lit;
    // Persistence, vignette and grain need a ground, so a transparent canvas skips them.
    const tau = motion && !transparent ? crtTau(th, cfg.persistence) : 0;
    const scratch = booting && (lit ? st.phase !== 'settle' : st.alpha < 1);
    let pic: CrtSurface = scene;
    if (tau > 0 || scratch) pic = persistFrame(scene, W, H, r, th, tau, dt, transparent);
    else fresh = true;
    out.drawImage(pic, 0, 0);
    if (lit && st.phase === 'open') crtBootLight(out, scene, st, W, H, th, transparent);
    if (lit) {
      const s = cfg.scanlines * st.fx;
      if (s > 0) scanlines(W, H, r, s, transparent);
      if (cfg.bloom > 0) bloom(pic, W, H, th, transparent, cfg.bloom * st.bloom);
      if (!transparent) {
        const v = cfg.vignette * st.fx;
        if (v > 0) vignetteStage(W, H, v);
        const a = 0.08 * cfg.noise * st.fx;
        if (a > 0) grain(W, H, a, motion && profile === 'arcade');
      }
      if (motion) flicker(W, H, transparent);
      if (motion && !transparent && cfg.flicker >= 0.5) humBar(W, H, th);
    } else {
      // LCD: the ink casts a faint shadow of its own colour on the glass, 1 renderer px right and down.
      const shade = 0.25 * cfg.bloom;
      if (shade > 0) {
        out.globalCompositeOperation = 'darken';
        out.globalAlpha = shade;
        out.drawImage(pic, r, r);
      }
      if (!transparent) {
        const v = 0.6 * cfg.vignette;
        if (v > 0) vignetteStage(W, H, v);
        const a = Math.min(0.015, 0.08 * cfg.noise);
        if (a > 0) grain(W, H, a, false);
      }
    }
    out.restore();
  }

  return {
    get active(): boolean {
      return !disposed && (crtAnyOn(cfg) || bootAt !== null);
    },
    set(settings: CrtSettings): void {
      for (let i = 0; i < CRT_KEYS.length; i++) {
        const key = CRT_KEYS[i];
        const v = settings[key];
        cfg[key] = isNum(v) ? clamp(v, 0, 1) : 0;
      }
      if (!crtAnyOn(cfg)) {
        bootAt = null;
        fresh = true;
      }
    },
    scene(w: number, h: number): CanvasRenderingContext2D {
      if (disposed) throw new ScanError('This CRT pass was disposed. Make a new one with createCrt.');
      const bw = Math.max(1, Math.round(isNum(w) ? w : 1));
      const bh = Math.max(1, Math.round(isNum(h) ? h : 1));
      const S = (sceneBuf = crtFit(sceneBuf, bw, bh));
      const c = S.ctx;
      c.setTransform(1, 0, 0, 1, 0, 0);
      c.globalAlpha = 1;
      c.globalCompositeOperation = 'source-over';
      c.shadowBlur = 0;
      c.clearRect(0, 0, bw, bh);
      // An OffscreenCanvas context makes every drawing call the renderer makes; only its canvas property differs.
      return c as CanvasRenderingContext2D;
    },
    present,
    boot(clock: number): void {
      if (disposed || !crtAnyOn(cfg)) {
        bootAt = null;
        return;
      }
      bootAt = isNum(clock) ? clock : (lastClock ?? 0);
      fresh = true;
    },
    reset(): void {
      fresh = true;
      fadeWait = 0;
    },
    dispose(): void {
      disposed = true;
      bootAt = null;
      for (const b of [sceneBuf, ghostBuf, keyBuf, innerBuf, outerBuf, ...chain]) {
        if (!b) continue;
        b.canvas.width = 0;
        b.canvas.height = 0;
      }
      sceneBuf = null;
      ghostBuf = null;
      keyBuf = null;
      innerBuf = null;
      outerBuf = null;
      chain.length = 0;
      scanPattern = null;
      grainPattern = null;
      vignette = null;
      hum = null;
    },
  };
}
