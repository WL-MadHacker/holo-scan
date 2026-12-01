/**
 * Holo Scan game renderer: animated Canvas 2D drawing of every module.
 *
 * Engine-agnostic. Use it as an HTML overlay, or as a texture in three.js:
 *   const scan = createScan(canvas, { data, autoStart: false, width: 640, height: 380 });
 *   const texture = new THREE.CanvasTexture(canvas);
 *   // each frame: scan.update(dt); texture.needsUpdate = true;
 *
 * Motion, by module. Lines write on like a vector beam, a bright pen head leading, in scan ink
 * that relaxes to their own; corner brackets then close on the first solid flag:
 *   terrain  rows write on back to front as they rise; a bright row sweeps front to back
 *   contour  lines write on from low to high, tints with them; a scan line runs down the map and lights them
 *   bars     bars rise back to front; a bright row sweeps front to back, lighting its bars in dither
 *   radar    the rings write on clockwise and contacts surface as the trace finds them; the beam turns and contacts flare as it passes, then fade
 *   volume   floor and edges write on, points pop in and rise while the cube turns; a scan plane rises and falls through it
 * New data for the same module and shape blends into place; anything else draws in again.
 * Reduced motion shows the finished still frame and swaps data instantly.
 */
import { DITHER_CELLS, SCAN_MARKER, ScanError, arcPoints, keepClearRects, pathData, placeMarkers, resolveTheme } from './scan-core.ts';
import { createCrt, crtDrawInDelay, resolveCrt } from './scan-crt.ts';
import type { CrtPass, CrtPresetId, CrtSettings } from './scan-crt.ts';
import type { ScanFill, ScanGlow, ScanLayer, ScanMarker, ScanModuleId, ScanPlacedTag, ScanPoint, ScanTagBox, ScanText, ScanTheme, ScanThemeInput } from './scan-core.ts';
import { layoutTerrain, terrainArt, lerpHeights } from './terrain.ts';
import type { Terrain } from './terrain.ts';
import { layoutContour, contourArt } from './contour.ts';
import type { Contour } from './contour.ts';
import { layoutBars, barArt } from './bar-grid.ts';
import type { BarGrid } from './bar-grid.ts';
import { layoutRadar, radarArt, wrap360, RADAR_GLYPHS } from './ring-scanner.ts';
import type { RadarContact, RadarGeometry, RadarPlacedContact, RadarScan } from './ring-scanner.ts';
import { layoutVolume, volumeArt, volumePointSize } from './volume-cube.ts';
import type { VolumeGeometry, VolumePoint, VolumeScan } from './volume-cube.ts';
import { normalizeScan, layoutScan, scanArt } from './scan.ts';
import type { ScanData } from './scan.ts';

export type ScanMode = 'sweep' | 'fixed' | 'off';

export interface ScanLine {
  /** sweep moves the module's scan; fixed holds the data's own scan row or beam; off shows none. */
  mode: ScanMode;
  /** In the module's units per second (see SCAN_MOTION); null uses the module's default. */
  speed: number | null;
  /** How far the highlight spreads, in the module's units; null uses the module's default. */
  trail: number | null;
}

export interface ScanSettings {
  theme: ScanThemeInput;
  transparent: boolean;
  glow: boolean;
  padding: number;
  font: string;
  /** Seconds to draw in. */
  drawIn: number;
  /** Seconds to blend into new data of the same shape. */
  morph: number;
  scan: ScanLine;
  /** Volume Cube turn rate, degrees per second. */
  spin: number;
  /** null follows prefers-reduced-motion. */
  reducedMotion: boolean | null;
  /** false shows the finished frame first. */
  introRise: boolean;
  autoStart: boolean;
  autoResize: boolean;
  width: number;
  height: number;
  pixelRatio: number;
  /** CRT post-process: 'off', 'subtle', 'arcade', or settings laid over 'off' (see scan-crt.ts). */
  crt: CrtPresetId | Partial<CrtSettings>;
  /** false hides texts and flags, for small tiles. */
  labels: boolean;
}

export interface ScanOptions extends Partial<Omit<ScanSettings, 'scan'>> {
  /** Data in the v1 format for any module. */
  data?: unknown;
  scan?: Partial<ScanLine>;
}

/** 'boot' plays the CRT power-on, then draws in; with the CRT off it is a 'redraw'. */
export type ScanTransition = 'auto' | 'redraw' | 'none' | 'boot';

/** Default sweep speed and trail for each module, in that module's units. */
export const SCAN_MOTION: Readonly<Record<ScanModuleId, { speed: number; trail: number; units: string }>> = Object.freeze({
  terrain: { speed: 6, trail: 2.5, units: 'rows per second; trail in rows' },
  contour: { speed: 5, trail: 1.5, units: 'rows per second; trail in rows' },
  bars: { speed: 3, trail: 1.2, units: 'rows per second; trail in rows' },
  radar: { speed: 72, trail: 1.5, units: 'degrees per second; trail is the afterglow in seconds' },
  volume: { speed: 0.3, trail: 0.08, units: 'box heights per second; trail in box heights' },
});

export const SCAN_CANVAS_DEFAULTS: Readonly<ScanSettings> = Object.freeze({
  theme: 'iceMono',
  transparent: false,
  glow: true,
  padding: 8,
  font: '8px "Press Start 2P", monospace',
  drawIn: 1.6,
  morph: 1.2,
  scan: Object.freeze({ mode: 'sweep', speed: null, trail: null }),
  spin: 12,
  reducedMotion: null,
  introRise: true,
  autoStart: true,
  autoResize: true,
  width: 0,
  height: 0,
  pixelRatio: 0,
  crt: 'off',
  labels: true,
});

const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));
const easeOut = (t: number): number => 1 - (1 - t) ** 3;
const easeInOut = (t: number): number => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

const rgbCache = new Map<string, [number, number, number]>();
function rgb(hex: string): [number, number, number] {
  let v = rgbCache.get(hex);
  if (!v) {
    const n = parseInt(hex.replace('#', ''), 16);
    v = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    rgbCache.set(hex, v);
  }
  return v;
}
const mixColor = (a: string, b: string, t: number): string => {
  const A = rgb(a);
  const B = rgb(b);
  return `rgb(${Math.round(A[0] + (B[0] - A[0]) * t)},${Math.round(A[1] + (B[1] - A[1]) * t)},${Math.round(A[2] + (B[2] - A[2]) * t)})`;
};
const rgba = (hex: string, a: number): string => {
  const [r, g, b] = rgb(hex);
  return `rgba(${r},${g},${b},${a})`;
};
/** Two colours as [r, g, b], mixed t of the way from a to b, and back to CSS. */
const mixRgb = (a: readonly number[], b: readonly number[], t: number): number[] => a.map((v, k) => v + (b[k] - v) * t);
const rgbCss = (c: readonly number[]): string => `rgb(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])})`;

/** Canvas-only fills: the 25 and 50 percent dither in scan ink, for what the sweep lights. */
type CanvasFill = ScanFill | 'scan25' | 'scan50';
type Dithers = Record<'dither25' | 'dither50' | 'scan25' | 'scan50', CanvasPattern | string>;

/**
 * 1-bit dither tiles over the theme's occluding fill: front ink for bar tops and tints, scan ink
 * for what the sweep lights. Falls back to flat ink without a tile canvas.
 */
function makeDithers(c: CanvasRenderingContext2D, th: ScanTheme): Dithers {
  const paint = (t: CanvasFillStrokeStyles & CanvasRect, cells: readonly ScanPoint[], ink: string): void => {
    t.fillStyle = th.rowFill;
    t.fillRect(0, 0, 4, 4);
    t.fillStyle = ink;
    for (const [x, y] of cells) t.fillRect(x, y, 1, 1);
  };
  const make = (cells: readonly ScanPoint[], ink: string): CanvasPattern | string => {
    if (typeof OffscreenCanvas === 'function') {
      const tile = new OffscreenCanvas(4, 4);
      const t = tile.getContext('2d');
      if (!t) return ink;
      paint(t, cells, ink);
      return c.createPattern(tile, 'repeat') ?? ink;
    }
    if (typeof document === 'undefined') return ink;
    const tile = document.createElement('canvas');
    tile.width = 4;
    tile.height = 4;
    const t = tile.getContext('2d');
    if (!t) return ink;
    paint(t, cells, ink);
    return c.createPattern(tile, 'repeat') ?? ink;
  };
  return {
    dither25: make(DITHER_CELLS.dither25, th.front),
    dither50: make(DITHER_CELLS.dither50, th.front),
    scan25: make(DITHER_CELLS.dither25, th.scan),
    scan50: make(DITHER_CELLS.dither50, th.scan),
  };
}

/** Everything a module needs to draw one frame. */
interface Frame {
  c: CanvasRenderingContext2D;
  w: number;
  h: number;
  dpr: number;
  padding: number;
  theme: ScanTheme;
  /** Glow is on and the scheme emits light. */
  lit: boolean;
  clock: number;
  motion: boolean;
  mode: ScanMode;
  speed: number;
  trail: number;
  spin: number;
  /** Draw-in progress (0..1) of something that starts `start` and lasts `span`, both as shares of drawIn. */
  reveal: (start: number, span: number) => number;
  fill: (fill: CanvasFill) => string | CanvasPattern;
}

interface LayerStyle {
  /** A colour; traceLayer needs '#RRGGBB'. */
  stroke?: string;
  width?: number;
  alpha?: number;
  glow?: ScanGlow | null;
  fill?: CanvasFill;
}

/** What a module drew, for the labels and flags on top. */
interface Drawn {
  markers: ScanMarker[];
  texts: ScanText[];
}

function trace(c: CanvasRenderingContext2D, points: readonly ScanPoint[], closed: boolean): void {
  c.moveTo(points[0][0], points[0][1]);
  for (let k = 1; k < points.length; k++) c.lineTo(points[k][0], points[k][1]);
  if (closed) c.closePath();
}

/** Glow for what is drawn next, only when the scheme emits light and glow is on. */
function glowOn(f: Frame, glow: ScanGlow | null | undefined): void {
  if (!f.lit || !glow) return;
  f.c.shadowColor = rgba(f.theme.glow, glow === 'line' ? 0.85 : 0.45);
  f.c.shadowBlur = (glow === 'line' ? 9 : 6) * f.dpr;
}

/** Dither on whole device pixels: each tile pixel spans round(dpr) of them, so no cell blurs. */
function crispPattern(f: Frame, pattern: CanvasPattern): void {
  const s = Math.max(1, Math.round(f.dpr)) / f.dpr;
  if (typeof DOMMatrix === 'function') pattern.setTransform(new DOMMatrix([s, 0, 0, s, 0, 0]));
}

/** Paint one ScanArt layer as the SVG export and Figma would, with optional overrides for motion. */
function paintLayer(f: Frame, layer: ScanLayer, over: LayerStyle = {}): void {
  const c = f.c;
  const alpha = (layer.opacity ?? 1) * (over.alpha ?? 1);
  if (alpha <= 0) return;
  const path = new Path2D(layer.d);
  const glow = over.glow !== undefined ? over.glow : (layer.glow ?? null);
  const fill = over.fill ?? layer.fill;
  c.globalAlpha = alpha;
  if (fill) {
    if (!layer.stroke) glowOn(f, glow);
    const style = f.fill(fill);
    const smooth = c.imageSmoothingEnabled;
    if (typeof style !== 'string') {
      crispPattern(f, style);
      c.imageSmoothingEnabled = false;
    }
    c.fillStyle = style;
    c.fill(path);
    c.imageSmoothingEnabled = smooth;
    c.shadowBlur = 0;
  }
  if (layer.stroke) {
    glowOn(f, glow);
    c.strokeStyle = over.stroke ?? f.theme[layer.stroke];
    c.lineWidth = over.width ?? layer.width ?? 1;
    c.lineJoin = layer.join === 'round' ? 'round' : 'miter';
    c.setLineDash(layer.dash ?? []);
    c.stroke(path);
    c.setLineDash([]);
    c.shadowBlur = 0;
  }
  c.globalAlpha = 1;
}

/** One subpath of a layer: its points, whether it closes, and its length with the closing segment. */
interface PathRun {
  pts: ScanPoint[];
  closed: boolean;
  len: number;
}

/** A layer's path data (absolute M, L and Z only) as subpaths. */
function pathRuns(d: string): PathRun[] {
  const runs: PathRun[] = [];
  const tok = d.split(/\s+/);
  for (let k = 0; k < tok.length; k++) {
    if (tok[k] === 'M') runs.push({ pts: [], closed: false, len: 0 });
    const run = runs.length > 0 ? runs[runs.length - 1] : null;
    if (!run) continue;
    if (tok[k] === 'Z') run.closed = true;
    if (tok[k] !== 'M' && tok[k] !== 'L') continue;
    run.pts.push([Number(tok[k + 1]), Number(tok[k + 2])]);
    k += 2;
  }
  for (const r of runs) {
    const pts = r.closed ? [...r.pts, r.pts[0]] : r.pts;
    for (let k = 1; k < pts.length; k++) r.len += Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]);
  }
  return runs;
}

/** The point s px along a subpath. */
function pointAlong(r: PathRun, s: number): ScanPoint {
  const pts = r.closed ? [...r.pts, r.pts[0]] : r.pts;
  let left = s;
  for (let k = 1; k < pts.length; k++) {
    const [ax, ay] = pts[k - 1];
    const [bx, by] = pts[k];
    const seg = Math.hypot(bx - ax, by - ay);
    if (seg > 0 && left <= seg) return [ax + ((bx - ax) * left) / seg, ay + ((by - ay) * left) / seg];
    left -= seg;
  }
  return pts[pts.length - 1];
}

/**
 * Write a layer on like a vector beam. p 0 draws nothing and p 1 the finished layer. In between,
 * the fill paints as usual and each subpath strokes the first p of its length, in scan ink that
 * relaxes to the layer's own as p grows, with the line glow; `head` adds a 3 px square of scan ink
 * at the pen. Layers with their own dash fade in instead. over.stroke must be '#RRGGBB'.
 */
function traceLayer(f: Frame, layer: ScanLayer, p: number, over: LayerStyle = {}, head = false): void {
  if (p <= 0) return;
  if (p >= 1 || !layer.stroke || layer.dash) {
    paintLayer(f, layer, p >= 1 ? over : { ...over, alpha: (over.alpha ?? 1) * p });
    return;
  }
  const c = f.c;
  if (layer.fill) paintLayer(f, { ...layer, stroke: undefined }, { ...over, glow: null });
  const runs = pathRuns(layer.d);
  c.globalAlpha = (layer.opacity ?? 1) * (over.alpha ?? 1);
  c.strokeStyle = mixColor(f.theme.scan, over.stroke ?? f.theme[layer.stroke], p);
  c.lineWidth = over.width ?? layer.width ?? 1;
  c.lineJoin = layer.join === 'round' ? 'round' : 'miter';
  glowOn(f, 'line');
  for (const r of runs) {
    c.beginPath();
    trace(c, r.pts, r.closed);
    c.setLineDash([p * r.len, r.len + 1]);
    c.stroke();
  }
  c.setLineDash([]);
  if (head) {
    c.fillStyle = f.theme.scan;
    for (const r of runs) {
      const [x, y] = pointAlong(r, p * r.len);
      c.fillRect(x - 1.5, y - 1.5, 3, 3);
    }
  }
  c.shadowBlur = 0;
  c.globalAlpha = 1;
}

/** Corner brackets that close on the first solid flag's point once the draw-in ends: 18 px to 7 px, then held. */
function lockOn(f: Frame, markers: readonly ScanMarker[]): void {
  const mk = markers.find(m => m.style === 'solid');
  const k = f.reveal(1, 0.22);
  if (!mk || k <= 0) return;
  const s = 18 - 11 * easeOut(k);
  const c = f.c;
  c.strokeStyle = f.theme.scan;
  c.lineWidth = 1.5;
  glowOn(f, 'line');
  c.beginPath();
  for (const [u, v] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
    const x = mk.x + u * s;
    const y = mk.y + v * s;
    c.moveTo(x, y - v * 4);
    c.lineTo(x, y);
    c.lineTo(x - u * 4, y);
  }
  c.stroke();
  c.shadowBlur = 0;
}

/** The sweep's light on a row b rows behind the beam (b < 0: ahead of it): a fast attack and a phosphor tail. */
const sweepHit = (b: number, trail: number): number => (b >= 0 ? Math.exp(-b / (0.45 * trail)) : Math.max(0, 1 + b / 0.4) ** 2);

/* --------------------------------------------------------------- modules */

/**
 * Terrain: plinth, ticks and height axis write on first, wall dots fade in, then each row, back
 * to front, writes on with a pen head while its heights rise. The sweep or fixed highlight lights
 * a row once it is written; under the sweep, a stippled slice of scan dither rides the beam.
 */
function drawTerrain(f: Frame, data: Terrain): Drawn {
  const R = data.rows;
  const rowP = (t: number): number => f.reveal(0.15 + (0.5 * t) / R, 0.3);
  const heights = data.heights.map((row, t) => {
    const k = easeOut(rowP(t));
    return k >= 1 ? row : row.map(h => h * k);
  });
  const geo = layoutTerrain(data, { width: f.w, height: f.h, padding: f.padding, heights });
  const sweepAt = f.mode === 'sweep' ? ((f.clock * f.speed) % (R + 2 * f.trail)) - f.trail : null;
  const frame = f.reveal(0, 0.2);
  for (const layer of terrainArt(geo).layers) {
    if (layer.item === undefined) {
      if (layer.name === 'wall-dots') paintLayer(f, layer, { alpha: f.reveal(0.1, 0.25) });
      else traceLayer(f, layer, frame, {}, layer.name === 'plinth');
      continue;
    }
    const line = geo.rowLines[layer.item];
    const p = rowP(line.row);
    const base = line.tier === 'back' ? f.theme.back : f.theme.front;
    let over: LayerStyle = { stroke: base, width: 1.5, glow: line.tier === 'front' && line.depth % 2 === 0 ? 'soft' : null };
    if (p < 1) {
      traceLayer(f, layer, p, over, true);
      continue;
    }
    if (f.mode === 'fixed' && line.role === 'scan') {
      over = { ...over, stroke: f.theme.scan, width: 2, glow: 'line' };
    } else if (sweepAt !== null) {
      const hit = sweepHit(sweepAt - line.depth, f.trail);
      if (hit > 0) over = { ...over, stroke: mixColor(base, f.theme.scan, hit), width: 1.5 + 0.6 * hit, glow: hit > 0.35 ? 'line' : over.glow, fill: hit >= 0.66 ? 'scan50' : hit >= 0.33 ? 'scan25' : undefined };
    }
    paintLayer(f, layer, over);
  }
  lockOn(f, geo.markers);
  return { markers: geo.markers, texts: geo.texts };
}

/**
 * Contour: frame, ticks and key rail write on, grid dots and key bands fade in, then each line
 * from low to high writes on with pen heads, its tint fading in with it. Under the sweep, the
 * ground and lines the scan line has just passed light up in scan dither and scan ink.
 */
function drawContour(f: Frame, data: Contour): Drawn {
  const geo = layoutContour(data, { width: f.w, height: f.h, padding: f.padding });
  const n = Math.max(1, geo.lines.length);
  const lineP = (item: number): number => f.reveal(0.18 + (0.6 * item) / n, 0.22);
  const frame = f.reveal(0, 0.18);
  const lines: [ScanLayer, number][] = [];
  const tints: [ScanLayer, number][] = [];
  for (const layer of contourArt(geo).layers) {
    const name = layer.name;
    if (name === 'scan-line') {
      if (f.mode === 'fixed') paintLayer(f, layer, { alpha: f.reveal(0.8, 0.15) });
    } else if (name === 'pins') {
      paintLayer(f, layer, { alpha: f.reveal(0.85, 0.15) });
    } else if (name.startsWith('tint-')) {
      // Tints carry their line's item but are fills, not lines: each fades in as its line writes on.
      const p = lineP(layer.item ?? 0);
      paintLayer(f, layer, { alpha: p });
      if (p > 0) tints.push([layer, p]);
    } else if (layer.item !== undefined) {
      const p = lineP(layer.item);
      traceLayer(f, layer, p, {}, true);
      if (p > 0) lines.push([layer, p]);
    } else if (name === 'frame' || name === 'ticks' || name === 'key-rail') {
      traceLayer(f, layer, frame, {}, name === 'frame');
    } else {
      paintLayer(f, layer, { alpha: f.reveal(0.05, 0.2) });
    }
  }
  if (f.mode === 'sweep') {
    const { x, y, w, h } = geo.frame;
    const span = geo.rows - 1;
    const at = ((f.clock * f.speed) % (span + 2 * f.trail)) - f.trail;
    const sy = y + at * geo.cell;
    const band = f.trail * geo.cell;
    const c = f.c;
    c.save();
    c.beginPath();
    // One-sided: the lit band trails the scan line and leads it by a quarter band.
    c.rect(x - 2, sy - band, w + 4, 1.25 * band);
    c.clip();
    for (const [layer, a] of tints) paintLayer(f, layer, { alpha: a, fill: layer.fill === 'dither50' ? 'scan50' : 'scan25' });
    for (const [layer, p] of lines) traceLayer(f, layer, p, { stroke: f.theme.scan, glow: 'line', alpha: 0.9 });
    c.restore();
    if (sy >= y - 0.5 && sy <= y + h + 0.5) paintLayer(f, { name: 'sweep', d: pathData([[x, sy], [x + w, sy]]), stroke: 'scan', width: 1.5, glow: 'line' });
  }
  lockOn(f, geo.markers);
  return { markers: geo.markers, texts: geo.texts };
}

/**
 * Bars: plinth, ticks and height axis write on, wall dots and rail quarters fade in, rows rise
 * back to front from scan ink to their own, then the column leaders write on. Under the sweep,
 * a row the beam lights fills its bar bodies with scan dither.
 */
function drawBars(f: Frame, data: BarGrid): Drawn {
  const R = data.rows;
  const rise = (t: number): number => f.reveal(0.15 + (0.5 * t) / R, 0.35);
  const heights = data.heights.map((row, t) => {
    const k = easeOut(rise(t));
    return k >= 1 ? row : row.map(h => h * k);
  });
  const geo = layoutBars(data, { width: f.w, height: f.h, padding: f.padding, heights });
  const sweepAt = f.mode === 'sweep' ? ((f.clock * f.speed) % (R + 2 * f.trail)) - f.trail : null;
  const frame = f.reveal(0, 0.2);
  for (const layer of barArt(geo).layers) {
    const name = layer.name;
    if (layer.item === undefined) {
      if (name === 'wall-dots' || name.startsWith('z-key')) paintLayer(f, layer, { alpha: f.reveal(0.1, 0.25) });
      else traceLayer(f, layer, name === 'col-leaders' ? f.reveal(0.6, 0.25) : frame, {}, name === 'plinth');
      continue;
    }
    const bar = geo.bars[layer.item * data.cols];
    const p = rise(layer.item);
    if (p <= 0) continue;
    const base = bar.tier === 'back' ? f.theme.back : f.theme.front;
    let over: LayerStyle = { stroke: mixColor(f.theme.scan, base, p), width: 1, glow: null };
    if (p >= 1 && f.mode === 'fixed' && bar.role === 'scan') {
      over = { ...over, stroke: f.theme.scan, width: 1.5, glow: 'line' };
    } else if (p >= 1 && sweepAt !== null) {
      const hit = sweepHit(sweepAt - bar.depth, f.trail);
      if (hit > 0) over = { stroke: mixColor(base, f.theme.scan, hit), width: 1 + 0.5 * hit, glow: hit > 0.5 ? 'line' : null, fill: hit >= 0.5 && !name.includes('tops') ? 'scan25' : undefined };
    }
    paintLayer(f, layer, over);
  }
  lockOn(f, geo.markers);
  return { markers: geo.markers, texts: geo.texts };
}

const RADAR_CONTACT_LAYERS: readonly string[] = ['friends', 'unknowns', 'contacts', 'targets', 'target-dots'];

/** The beam's afterglow as a smooth conic fade, where the canvas supports it. */
function drawAfterglow(f: Frame, geo: RadarGeometry, alpha: number): void {
  const c = f.c;
  const span = Math.min(150, Math.max(20, Math.abs(f.speed) * f.trail * 0.5));
  const beam = geo.sweep - geo.heading;
  const ahead = f.speed < 0;
  const start = ahead ? beam : beam - span;
  const [r, g, b] = rgb(f.theme.scan);
  const fade = c.createConicGradient(((start - 90) * Math.PI) / 180, geo.cx, geo.cy);
  fade.addColorStop(0, `rgba(${r},${g},${b},${ahead ? 0.3 : 0})`);
  fade.addColorStop(span / 360, `rgba(${r},${g},${b},${ahead ? 0 : 0.3})`);
  c.beginPath();
  c.moveTo(geo.cx, geo.cy);
  for (const [x, y] of arcPoints(geo.cx, geo.cy, geo.radius, start, start + span)) c.lineTo(x, y);
  c.closePath();
  c.globalAlpha = alpha;
  c.fillStyle = fade;
  c.fill();
  c.globalAlpha = 1;
}

function drawGlyph(f: Frame, ct: RadarPlacedContact, alpha: number, flare: number): void {
  const c = f.c;
  const th = f.theme;
  c.globalAlpha = alpha;
  c.beginPath();
  trace(c, RADAR_GLYPHS[ct.kind](ct.x, ct.y), true);
  if (f.lit && flare > 0.5) {
    c.shadowColor = rgba(th.glow, 0.8 * flare);
    c.shadowBlur = 8 * f.dpr;
  }
  if (ct.kind === 'contact') {
    c.fillStyle = th.front;
    c.fill();
  } else {
    c.strokeStyle = ct.kind === 'target' ? th.scan : th.front;
    c.lineWidth = ct.kind === 'target' ? 1.5 : 1;
    c.lineJoin = 'round';
    c.stroke();
  }
  c.shadowBlur = 0;
  if (ct.kind === 'target') {
    c.fillStyle = th.scan;
    c.fillRect(ct.x - 1, ct.y - 1, 2, 2);
  }
  c.globalAlpha = 1;
}

/**
 * Ring Scanner: the rings write on clockwise from the top, each tick appearing as the trace passes
 * it, and contacts surface in bearing order, flaring as they are found. Crosshair, sectors and
 * own ship fade in; the beam and its afterglow follow once the scope is drawn. In sweep mode a
 * short arc lights each contact's range as the beam finds it.
 */
function drawRadar(f: Frame, data: RadarScan): Drawn {
  const sweep = f.mode === 'sweep' ? wrap360(data.sweep + f.clock * f.speed) : data.sweep;
  const geo = layoutRadar(data, { width: f.w, height: f.h, padding: f.padding, sweep });
  const c = f.c;
  // The trace angle runs 360 degrees over 0.35 of the draw-in and carries on to 450, so the
  // contacts found last fade from their find flare like the rest.
  const deg = 450 * f.reveal(0, 0.4375);
  const p = Math.min(1, deg / 360);
  const smooth = f.mode === 'sweep' && typeof c.createConicGradient === 'function';
  const beam = f.reveal(0.35, 0.1);
  const screenAngle = (x: number, y: number): number => wrap360((Math.atan2(x - geo.cx, geo.cy - y) * 180) / Math.PI);
  for (const layer of radarArt(geo).layers) {
    const name = layer.name;
    if (RADAR_CONTACT_LAYERS.includes(name)) continue;
    if (name.startsWith('beam')) {
      if (f.mode === 'off' || (smooth && name !== 'beam')) continue;
      if (smooth) drawAfterglow(f, geo, beam);
      paintLayer(f, layer, { alpha: beam });
    } else if (name.startsWith('ring')) {
      traceLayer(f, layer, p, {}, name === 'ring-outer');
    } else if (name.startsWith('ticks')) {
      const shown = layer.d.split(/(?=M)/).filter(s => {
        const [x, y] = s.slice(2).split(' ').map(Number);
        return p > 0 && screenAngle(x, y) <= 360 * p;
      });
      paintLayer(f, { ...layer, d: shown.join(' ') });
    } else {
      paintLayer(f, layer, { alpha: f.reveal(0.05, 0.25) });
    }
  }
  const rate = Math.max(1, Math.abs(f.speed));
  const found: [RadarPlacedContact, number][] = [];
  for (const ct of geo.contacts) {
    const a = wrap360(ct.angle);
    if (deg <= 0 || deg < a) continue;
    const behind = f.speed >= 0 ? wrap360(sweep - ct.bearing) : wrap360(ct.bearing - sweep);
    const flare = f.mode === 'sweep' ? Math.exp(-behind / rate / f.trail) : 1;
    found.push([ct, Math.max(flare, clamp01(1 - (deg - a) / 90))]);
  }
  if (f.mode === 'sweep') {
    c.strokeStyle = f.theme.scan;
    c.lineWidth = 2;
    for (const [ct, flare] of found) {
      if (flare <= 0.05) continue;
      c.globalAlpha = 0.6 * flare;
      if (flare > 0.5) glowOn(f, 'line');
      c.beginPath();
      trace(c, arcPoints(geo.cx, geo.cy, Math.hypot(ct.x - geo.cx, ct.y - geo.cy), ct.angle - 3, ct.angle + 3), false);
      c.stroke();
      c.shadowBlur = 0;
    }
    c.globalAlpha = 1;
  }
  for (const [ct, flare] of found) drawGlyph(f, ct, 0.3 + 0.7 * flare, flare);
  lockOn(f, geo.markers);
  return { markers: geo.markers, texts: geo.texts };
}

/**
 * Points pop in, in data order, a little large and in scan ink, settling to their size and ink.
 * Outside the peak tier the ink follows depth smoothly from back to front ink, so a turning cube
 * does not twinkle; the tier stays in scan ink with its glow.
 */
function drawVolumePoints(f: Frame, geo: VolumeGeometry, slice: number | null, count: number): void {
  const c = f.c;
  const th = f.theme;
  const ph = (Math.max(10, Math.min(60, geo.pitch)) * Math.PI) / 180;
  const deep = 0.707 * Math.cos(ph) + 0.5 * Math.sin(ph);
  const scan = rgb(th.scan);
  for (const p of geo.points) {
    const shown = f.reveal(0.15 + 0.5 * (p.index / count), 0.08);
    if (shown <= 0) continue;
    const near = slice === null ? 0 : Math.max(0, 1 - Math.abs(p.z - slice) / f.trail);
    const t = clamp01(0.5 - p.depth / (2 * deep));
    const base = p.peak ? scan : mixRgb(rgb(th.back), rgb(th.front), t);
    const s = volumePointSize(p.value) + 2 * (1 - shown) + (near > 0.5 ? 1 : 0);
    c.globalAlpha = (p.peak ? 0.8 + 0.2 * t : 0.55 + 0.45 * t) * shown;
    if (f.lit && (p.peak || near > 0.5)) {
      c.shadowColor = rgba(th.glow, 0.7);
      c.shadowBlur = 6 * f.dpr;
    }
    c.fillStyle = rgbCss(mixRgb(mixRgb(scan, base, shown), scan, near));
    c.fillRect(p.sx - s / 2, p.sy - s / 2, s, s);
    c.shadowBlur = 0;
  }
  c.globalAlpha = 1;
}

/**
 * Volume Cube: floor and back edges write on, wall grid and front edges fade in, points rise and
 * pop in, then stems write down from their points to the floor and the shadows fade in.
 */
function drawVolume(f: Frame, data: VolumeScan): Drawn {
  const yaw = data.yaw + f.spin * f.clock;
  const phase = (f.clock * f.speed) % 2;
  const slice = f.mode === 'sweep' ? (phase < 1 ? phase : 2 - phase) : null;
  const grow = easeOut(f.reveal(0.15, 0.5));
  const points = grow >= 1 ? data.points : data.points.map(p => ({ ...p, z: p.z * grow }));
  const geo = layoutVolume(data, { width: f.w, height: f.h, padding: f.padding, yaw, points, slice });
  const late = f.reveal(0.6, 0.25);
  let pointsDrawn = false;
  for (const layer of volumeArt(geo).layers) {
    const name = layer.name;
    if (name.startsWith('points-')) {
      if (!pointsDrawn) drawVolumePoints(f, geo, slice, Math.max(1, data.points.length));
      pointsDrawn = true;
    } else if (name === 'floor' || name === 'back-edges') {
      traceLayer(f, layer, f.reveal(0, 0.2), {}, name === 'floor');
    } else if (name === 'stems') {
      traceLayer(f, layer, late);
    } else {
      paintLayer(f, layer, { alpha: name.endsWith('shadows') ? late : f.reveal(0.1, 0.2) });
    }
  }
  lockOn(f, geo.markers);
  return { markers: geo.markers, texts: geo.texts };
}

function drawModule(f: Frame, data: ScanData): Drawn {
  switch (data.module) {
    case 'terrain':
      return drawTerrain(f, data);
    case 'contour':
      return drawContour(f, data);
    case 'bars':
      return drawBars(f, data);
    case 'radar':
      return drawRadar(f, data);
    default:
      return drawVolume(f, data);
  }
}

/* ----------------------------------------------------------- transitions */

const gridShape = (d: ScanData): string | null => (d.module === 'terrain' || d.module === 'contour' || d.module === 'bars' ? `${d.rows}x${d.cols}` : null);

/** Can `b` blend from `a`? Same module, and the same grid size or point count. Scopes match contacts by id. */
function sameShape(a: ScanData, b: ScanData): boolean {
  if (a.module !== b.module) return false;
  if (a.module === 'radar') return true;
  if (a.module === 'volume' && b.module === 'volume') return a.points.length === b.points.length;
  return gridShape(a) === gridShape(b);
}

function blendContacts(from: RadarContact[], to: RadarContact[], t: number): RadarContact[] {
  const before = new Map(from.map((c): [string, RadarContact] => [c.id, c]));
  return to.map(c => {
    const b = before.get(c.id);
    if (!b) return c;
    const turn = ((c.bearing - b.bearing + 540) % 360) - 180;
    return { ...c, bearing: wrap360(b.bearing + turn * t), range: b.range + (c.range - b.range) * t };
  });
}

const blendPoint = (a: VolumePoint, b: VolumePoint, t: number): VolumePoint => ({ ...b, x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t, value: a.value + (b.value - a.value) * t });

/** The data part way (t, 0..1) from one state to the next. */
function blendData(from: ScanData, to: ScanData, t: number): ScanData {
  if (to.module === 'terrain' && from.module === 'terrain') return { ...to, heights: lerpHeights(from.heights, to.heights, t) };
  if (to.module === 'contour' && from.module === 'contour') return { ...to, heights: lerpHeights(from.heights, to.heights, t) };
  if (to.module === 'bars' && from.module === 'bars') return { ...to, heights: lerpHeights(from.heights, to.heights, t) };
  if (to.module === 'radar' && from.module === 'radar') return { ...to, contacts: blendContacts(from.contacts, to.contacts, t) };
  if (to.module === 'volume' && from.module === 'volume') return { ...to, points: to.points.map((p, k) => blendPoint(from.points[k], p, t)) };
  return to;
}

/* --------------------------------------------------------------- runtime */

/**
 * Draw any module into a canvas and keep it animated.
 * Throws ScanError when the data is invalid; setData leaves the current
 * data in place when new data is invalid.
 */
export function createScan(canvas: HTMLCanvasElement, options: ScanOptions = {}) {
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new ScanError('createScan needs a canvas with a 2D context.');
  const settings: ScanSettings = { ...SCAN_CANVAS_DEFAULTS, ...options, scan: { ...SCAN_CANVAS_DEFAULTS.scan, ...options.scan } };
  let theme = resolveTheme(settings.theme);
  // Dither patterns belong to the context they are drawn into: the canvas, or the CRT's art plane.
  let ditherCtx: CanvasRenderingContext2D = ctx;
  let dithers = makeDithers(ctx, theme);
  // The CRT pass is made on first use, so a scan with the CRT off never builds its buffers.
  const output: CanvasRenderingContext2D = ctx;
  let crtSettings = resolveCrt(settings.crt);
  let crt: CrtPass | null = null;
  const crtLive = (): boolean => crtSettings.bloom > 0 || crtSettings.scanlines > 0 || crtSettings.persistence > 0 || crtSettings.vignette > 0 || crtSettings.noise > 0 || crtSettings.flicker > 0;
  /** Glow off means no bloom (the pass's own rule). */
  function applyCrt(): void {
    if (!crt && !crtLive()) return;
    crt ??= createCrt(output);
    crt.set(settings.glow ? crtSettings : { ...crtSettings, bloom: 0 });
  }
  applyCrt();
  /** Start the power-on now and the draw-in when the picture opens; a plain draw-in with the CRT off. */
  function boot(): void {
    if (crt && crtLive() && !reduced()) {
      crt.boot(clock);
      drawInAt = clock + crtDrawInDelay(crtSettings, theme);
    } else {
      drawInAt = clock;
    }
  }
  let data = normalizeScan(options.data);
  let from: ScanData | null = null;
  let clock = 0;
  let drawInAt = settings.introRise === false ? -Infinity : 0;
  let morphAt = 0;
  let running = false;
  let frame = 0;
  let last = 0;
  let disposed = false;
  let cssW = 0;
  let cssH = 0;
  let dpr = 1;
  let observer: ResizeObserver | null = null;
  const query = typeof globalThis.matchMedia === 'function' ? globalThis.matchMedia('(prefers-reduced-motion: reduce)') : null;
  const reduced = (): boolean => (settings.reducedMotion ?? (query ? query.matches : false)) === true;

  function current(): ScanData {
    if (!from || reduced()) return data;
    const p = clamp01((clock - morphAt) / settings.morph);
    if (p >= 1) {
      from = null;
      return data;
    }
    return blendData(from, data, easeInOut(p));
  }

  // Tags are placed once per dataset and size, at rest, then ride with their points while
  // things move, so a tag does not jump sides mid-morph. If riding along would push a tag
  // off the canvas or onto another tag (a turning cube, say), they are placed again.
  let placed: { key: string; data: ScanData; anchors: ScanMarker[]; boxes: ScanPlacedTag[] } | null = null;
  function tagBoxes(c: CanvasRenderingContext2D, markers: ScanMarker[]): ScanTagBox[] {
    const key = [cssW, cssH, settings.padding, settings.font].join('|');
    const width = (mk: ScanMarker): number => c.measureText(mk.label).width;
    if (!placed || placed.data !== data || placed.key !== key || placed.anchors.length !== markers.length) {
      // Tags keep clear of the labels and the keep-clear layers (scan lines, rails), as in SVG and Figma.
      const art = scanArt(layoutScan(data, { width: cssW, height: cssH, padding: settings.padding }));
      placed = { key, data, anchors: art.markers, boxes: placeMarkers(art.markers, width, { width: cssW, avoid: keepClearRects(art) }) };
    }
    const { anchors, boxes } = placed;
    const moved = markers.map((mk, k): ScanTagBox => ({ ...boxes[k], x: boxes[k].x + mk.x - anchors[k].x, y: boxes[k].y + mk.y - anchors[k].y }));
    const clash = moved.some((b, i) => b.x < 0 || b.y < 0 || b.x + b.w > cssW || moved.some((o, j) => j > i && b.x < o.x + o.w && o.x < b.x + b.w && b.y < o.y + o.h && o.y < b.y + b.h));
    if (!clash) return moved;
    const again = placeMarkers(markers, width, { width: cssW });
    placed = { key, data, anchors: markers.map(mk => ({ ...mk })), boxes: again };
    return again;
  }

  function drawTags(c: CanvasRenderingContext2D, markers: ScanMarker[], alpha: number, motion: boolean): void {
    if (markers.length === 0) return;
    const M = SCAN_MARKER;
    c.font = settings.font;
    c.textBaseline = 'middle';
    c.textAlign = 'left';
    const boxes = tagBoxes(c, markers);
    for (const [k, mk] of markers.entries()) {
      const box = boxes[k];
      const solid = mk.style === 'solid';
      c.globalAlpha = alpha;
      c.fillStyle = theme.pole;
      c.fillRect(mk.x - 0.5, mk.y - box.pole, 1, box.pole);
      if (settings.glow && theme.lit && solid) {
        c.shadowColor = rgba(theme.glow, motion ? 0.55 + 0.35 * Math.sin(clock * 3.2) : 0.6);
        c.shadowBlur = 8 * dpr;
      }
      if (solid) {
        c.fillStyle = theme.tagSolid;
        c.fillRect(box.x, box.y, box.w, box.h);
      } else {
        c.fillStyle = theme.background;
        c.fillRect(box.x, box.y, box.w, box.h);
        c.strokeStyle = theme.tagOutline;
        c.lineWidth = 1;
        c.strokeRect(box.x + 0.5, box.y + 0.5, box.w - 1, box.h - 1);
      }
      c.shadowBlur = 0;
      c.fillStyle = solid ? theme.tagSolidText : theme.tagSolid;
      c.fillRect(box.x + M.padX, box.y + box.h / 2 - M.dot / 2, M.dot, M.dot);
      c.fillStyle = solid ? theme.tagSolidText : theme.tagOutlineText;
      c.fillText(mk.label, box.x + M.padX + M.dot + M.gap, box.y + box.h / 2 + 1);
    }
    c.globalAlpha = 1;
  }

  function drawTexts(c: CanvasRenderingContext2D, texts: ScanText[], alpha: number): void {
    if (texts.length === 0 || alpha <= 0) return;
    c.font = settings.font;
    c.textBaseline = 'middle';
    c.globalAlpha = alpha;
    for (const t of texts) {
      c.textAlign = t.align;
      c.fillStyle = theme[t.ink];
      c.fillText(t.text, t.x, t.y + 1);
    }
    c.globalAlpha = 1;
  }

  function draw(): void {
    if (disposed || !cssW || !cssH || !ctx) return;
    // With the CRT on, the art goes into its plane, present() composites it, and labels and
    // tags are drawn crisp on the canvas afterwards, so type is never bloomed or smeared.
    const piped = crt !== null && crt.active;
    const c = piped && crt ? crt.scene(canvas.width, canvas.height) : ctx;
    if (c !== ditherCtx) {
      ditherCtx = c;
      dithers = makeDithers(c, theme);
    }
    // While the pass blooms a lit scheme, it replaces the renderer's own glow on the art.
    const bloomed = piped && settings.glow && theme.lit && crtSettings.bloom > 0;
    const motion = !reduced();
    const D = settings.drawIn;
    const elapsed = clock - drawInAt;
    const shown = current();
    const motionDefaults = SCAN_MOTION[shown.module];
    const f: Frame = {
      c,
      w: cssW,
      h: cssH,
      dpr,
      padding: settings.padding,
      theme,
      lit: settings.glow && theme.lit && !bloomed,
      clock,
      motion,
      mode: motion ? settings.scan.mode : settings.scan.mode === 'off' ? 'off' : 'fixed',
      speed: settings.scan.speed ?? motionDefaults.speed,
      trail: Math.max(0.01, settings.scan.trail ?? motionDefaults.trail),
      spin: motion ? settings.spin : 0,
      reveal: (start, span) => (!motion || D <= 0 ? 1 : clamp01((elapsed - start * D) / (span * D))),
      fill: fl => (fl === 'dither25' || fl === 'dither50' || fl === 'scan25' || fl === 'scan50' ? dithers[fl] : theme[fl]),
    };
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, cssW, cssH);
    if (!settings.transparent) {
      c.fillStyle = theme.background;
      c.fillRect(0, 0, cssW, cssH);
    }
    c.globalAlpha = 1;
    c.shadowBlur = 0;
    const drawn = drawModule(f, shown);
    if (piped && crt) {
      crt.present({ width: canvas.width, height: canvas.height, dpr, theme, clock, motion, transparent: settings.transparent });
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.globalAlpha = 1;
      ctx.shadowBlur = 0;
    }
    if (!settings.labels) return;
    drawTexts(ctx, drawn.texts, f.reveal(0.2, 0.3));
    const tags = motion && D > 0 ? clamp01((elapsed - D) / 0.4) : 1;
    if (tags > 0) drawTags(ctx, drawn.markers, tags, motion);
  }

  function resize(width?: number, height?: number, ratio?: number): void {
    const w = width || settings.width || canvas.clientWidth || canvas.width || 640;
    const h = height || settings.height || canvas.clientHeight || canvas.height || 380;
    const r = ratio || settings.pixelRatio || globalThis.devicePixelRatio || 1;
    cssW = Math.max(1, Math.round(w));
    cssH = Math.max(1, Math.round(h));
    dpr = Math.max(1, Math.min(3, r));
    const bw = Math.round(cssW * dpr);
    const bh = Math.round(cssH * dpr);
    if (canvas.width !== bw) canvas.width = bw;
    if (canvas.height !== bh) canvas.height = bh;
    draw();
  }

  /** Advance the animation by dt seconds and redraw. Call it from a game loop when autoStart is false. */
  function update(dt = 0): void {
    if (disposed) return;
    clock += Math.max(0, Number(dt) || 0);
    draw();
  }

  function tick(now: number): void {
    if (!running) return;
    // Cap a single frame's step so a tab returning from the background resumes smoothly.
    const dt = last ? Math.min(0.25, (now - last) / 1000) : 0;
    last = now;
    update(dt);
    frame = globalThis.requestAnimationFrame(tick);
  }

  function start(): void {
    if (running || disposed || typeof globalThis.requestAnimationFrame !== 'function') return;
    running = true;
    last = 0;
    frame = globalThis.requestAnimationFrame(tick);
  }

  function stop(): void {
    running = false;
    if (frame && typeof globalThis.cancelAnimationFrame === 'function') globalThis.cancelAnimationFrame(frame);
    frame = 0;
  }

  /**
   * transition: 'auto' blends same-shape data and draws in otherwise; 'redraw' always draws in;
   * 'boot' plays the CRT power-on, then draws in (a 'redraw' with the CRT off); 'none' swaps.
   */
  function setData(next: unknown, { transition = 'auto' }: { transition?: ScanTransition } = {}): ScanData {
    const parsed = normalizeScan(next);
    const was = current();
    const blend = sameShape(was, parsed);
    data = parsed;
    if (transition === 'none' || reduced()) {
      from = null;
    } else if (blend && transition === 'auto') {
      from = was;
      morphAt = clock;
    } else {
      from = null;
      if (transition === 'boot') boot();
      else drawInAt = clock;
    }
    draw();
    return parsed;
  }

  // Tag widths are measured with the pixel font; measure again once it has loaded.
  const fontSet = typeof globalThis.document !== 'undefined' ? globalThis.document.fonts : undefined;
  const refit = (): void => {
    placed = null;
    draw();
  };
  if (fontSet) {
    void fontSet.ready.then(refit);
    fontSet.addEventListener('loadingdone', refit);
  }

  resize();
  // Only canvases in the page can be observed; an OffscreenCanvas passed from plain JS has no layout.
  if (settings.autoResize && !settings.width && typeof globalThis.ResizeObserver === 'function' && 'isConnected' in canvas) {
    observer = new globalThis.ResizeObserver(entries => {
      const box = entries.length > 0 ? entries[0].contentRect : null;
      if (box && box.width && box.height && (Math.round(box.width) !== cssW || Math.round(box.height) !== cssH)) resize(box.width, box.height);
    });
    observer.observe(canvas);
  }
  if (settings.autoStart) start();

  return {
    get data(): ScanData {
      return data;
    },
    get theme(): ScanTheme {
      return theme;
    },
    get running(): boolean {
      return running;
    },
    get reducedMotion(): boolean {
      return reduced();
    },
    get crt(): CrtSettings {
      return { ...crtSettings };
    },
    setData,
    setTheme(next?: ScanThemeInput): void {
      theme = resolveTheme(next);
      // After dispose the CRT plane is 0 by 0 and createPattern on it throws.
      if (disposed) return;
      dithers = makeDithers(ditherCtx, theme);
      draw();
    },
    /** 'off', 'subtle', 'arcade' or settings laid over 'off'; throws ScanError on anything else. */
    setCrt(next: unknown): void {
      crtSettings = resolveCrt(next);
      // A disposed scan makes no new CRT pass.
      if (disposed) return;
      applyCrt();
      if (crt) crt.reset();
      draw();
    },
    /** Show or hide texts and flags (hide them on small tiles). */
    setLabels(on: boolean): void {
      settings.labels = on;
      draw();
    },
    setScan(next?: Partial<ScanLine>): void {
      settings.scan = { ...settings.scan, ...next };
      draw();
    },
    setGlow(on: boolean): void {
      settings.glow = on;
      if (disposed) return;
      applyCrt();
      draw();
    },
    setSpin(degreesPerSecond: number): void {
      settings.spin = Number(degreesPerSecond) || 0;
      draw();
    },
    /** Draw in again; with the CRT on, from a fresh power-on. */
    replay(): void {
      from = null;
      boot();
      draw();
    },
    resize,
    update,
    render: draw,
    start,
    stop,
    dispose(): void {
      stop();
      if (observer) observer.disconnect();
      if (fontSet) fontSet.removeEventListener('loadingdone', refit);
      if (crt) crt.dispose();
      crt = null;
      disposed = true;
    },
  };
}

export type Scan = ReturnType<typeof createScan>;
