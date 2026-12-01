/**
 * Holo Scan core, schema v1: what every scan module shares.
 *
 * Pure functions only: no DOM, canvas or Figma. Each module file (terrain.ts,
 * contour.ts, bar-grid.ts, ring-scanner.ts, volume-cube.ts) validates its own
 * data and lays it out as ScanArt: ordered path layers styled by theme role,
 * one-line labels and flags. artToSVG below, the canvas renderer and the Figma
 * builder all draw ScanArt, so one dataset looks the same in design and in game.
 *
 * Data arrives as untyped JSON, so module entry points take `unknown` and check
 * it with the guards here. Bad data throws a ScanError with a message a
 * designer can act on.
 */

export const SCAN_SCHEMA_VERSION = 1;
export const SCAN_MAX_MARKERS = 8;

/** The oblique projection shared by Terrain Scan and Bar Grid, in cell widths per row going back. */
export const ISO_SKEW = Object.freeze({ x: 0.842, y: 0.579 });

/** Flag metrics, px. Shared so every renderer places tags alike. */
export const SCAN_MARKER = Object.freeze({ pole: 28, minPole: 8, tagHeight: 16, padX: 8, dot: 4, gap: 4, glyph: 8 });

export type ScanPoint = [number, number];
export type ScanModuleId = 'terrain' | 'contour' | 'bars' | 'radar' | 'volume';
export type ScanMarkerStyle = 'solid' | 'outline';
export type ScanGlow = 'soft' | 'line';
/** Theme roles a layer or label can be drawn with. */
export type ScanInk = 'back' | 'front' | 'scan' | 'plinth' | 'axis' | 'dots' | 'label' | 'pole' | 'tagSolid' | 'tagOutline';
/** A fill: an ink, the occluding fill, or an ordered 1-bit dither of the front ink over the occluding fill. */
export type ScanFill = ScanInk | 'rowFill' | 'background' | 'dither25' | 'dither50';

/** One drawing layer, painted in order from back to front. */
export interface ScanLayer {
  name: string;
  /** Absolute M, L and Z commands only. */
  d: string;
  stroke?: ScanInk;
  /** Stroke width, px: 1 hair, 1.5 line, 2 bold. */
  width?: number;
  fill?: ScanFill;
  glow?: ScanGlow | null;
  /** Dash and gap, px. */
  dash?: [number, number];
  opacity?: number;
  join?: 'round';
  /** The row or level this layer draws, for renderers that animate item by item. */
  item?: number;
  /** Flags keep clear of this layer's bounds, as they keep clear of labels. */
  keepClear?: boolean;
}

/** A one-line label in the 8 px HUD font. y is the vertical centre of the line. */
export interface ScanText {
  name: string;
  x: number;
  y: number;
  text: string;
  align: 'left' | 'center' | 'right';
  ink: ScanInk;
}

/** A flag: the point its pole stands on, and its tag. */
export interface ScanMarker {
  x: number;
  y: number;
  label: string;
  style: ScanMarkerStyle;
}

/** Everything needed to draw a module, in px. */
export interface ScanArt {
  width: number;
  height: number;
  layers: ScanLayer[];
  texts: ScanText[];
  markers: ScanMarker[];
}

/** A rectangle, px. */
export interface ScanRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Axis names from data, folded to the HUD alphabet. A module without names has axes null. */
export interface ScanAxes {
  x: string | null;
  y: string | null;
  z: string | null;
}

/** A tag's box and the length of the pole under it, px. */
export interface ScanTagBox {
  x: number;
  y: number;
  w: number;
  h: number;
  pole: number;
}

export interface ScanPlacedTag extends ScanTagBox {
  side: 'left' | 'right';
  level: number;
}

/** Colours by drawing role. Every scheme uses one hue; reflective schemes have lit false and no glow. */
export interface ScanTheme {
  name: string;
  lit: boolean;
  background: string;
  rowFill: string;
  back: string;
  front: string;
  scan: string;
  plinth: string;
  axis: string;
  dots: string;
  glow: string;
  pole: string;
  tagSolid: string;
  tagSolidText: string;
  tagOutline: string;
  tagOutlineText: string;
  label: string;
}

/** A scheme name, a full theme, or a partial theme laid over Ice Mono. */
export type ScanThemeInput = string | Partial<ScanTheme> | null | undefined;

export class ScanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScanError';
  }
}

export type JsonObject = Record<string, unknown>;

export function fail(message: string): never {
  throw new ScanError(message);
}

export const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));
export const r1 = (v: number): number => Math.round(v * 10) / 10;
export const pad2 = (n: number): string => String(n).padStart(2, '0');

/**
 * A value for an axis, a key rail or a caption: fixed decimals below 10,000 (so every preset
 * reads as before), compact above it: 120K, 1.91M, 3.1M, 2.4B.
 */
/**
 * Labels for values read together on one scale (a range, a rail). When the largest is 10,000 or more, a
 * value from 1,000 to 9,999 reads in K like its neighbours (1.3K-113K, not 1300.0-113K) and zero reads 0;
 * otherwise each value reads as compactValue gives it.
 */
export function compactScale(values: number[], decimals: number): string[] {
  const top = values.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  return values.map(v => {
    if (top < 1e4) return compactValue(v, decimals);
    if (v === 0) return '0';
    if (Math.abs(v) >= 1e3 && Math.abs(v) < 1e4) return `${Number((v / 1e3).toFixed(2))}K`;
    return compactValue(v, decimals);
  });
}

export function compactValue(v: number, decimals: number): string {
  const a = Math.abs(v);
  if (!(a >= 1e4)) return v.toFixed(decimals);
  let div = a >= 1e9 ? 1e9 : a >= 1e6 ? 1e6 : 1e3;
  const short = (d: number): number => {
    const x = v / d;
    return Number(x.toFixed(Math.abs(x) >= 100 ? 0 : Math.abs(x) >= 10 ? 1 : 2));
  };
  let r = short(div);
  // 999,999 rounds to 1000K: say 1M instead.
  if (Math.abs(r) >= 1000 && div < 1e9) {
    div *= 1000;
    r = short(div);
  }
  return `${r}${div === 1e9 ? 'B' : div === 1e6 ? 'M' : 'K'}`;
}
export const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
export const isObject = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);
export const isList = (v: unknown): v is unknown[] => Array.isArray(v);
export const num = (v: unknown, fallback: number): number => (isNum(v) ? v : fallback);
export const positive = (v: unknown, fallback: number): number => (isNum(v) && v > 0 ? v : fallback);

export function intIn(value: unknown, lo: number, hi: number, label: string): number {
  if (!isNum(value) || Math.round(value) !== value) fail(`${label} must be a whole number.`);
  if (value < lo || value > hi) fail(`${label} must be between ${lo} and ${hi}.`);
  return value;
}

/** An optional number field: the fallback when absent, an error when present but not a number. */
export function numberField(value: unknown, fallback: number, label: string): number {
  if (value === undefined || value === null) return fallback;
  return isNum(value) ? value : fail(`${label} must be a number.`);
}

export function readName(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 60) : fallback;
}

/** Fill {placeholders} from fields; unknown placeholders stay as written. Labels are cut to 32 characters. */
export function fillLabel(template: string, fields: Readonly<Record<string, string>>): string {
  return template.replace(/\{(\w+)\}/g, (whole: string, key: string) => (Object.prototype.hasOwnProperty.call(fields, key) ? fields[key] : whole)).slice(0, 32);
}

/** A label template from data: strings as written, numbers as text, anything else the fallback. */
export const labelTemplate = (v: unknown, fallback: string): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : fallback);

/** A name in the HUD alphabet: plain ASCII capitals, digits and . , - / $ % & + # : ( ) ', anything else a space. */
export const foldName = (s: string): string =>
  s
    .toUpperCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Z0-9.,/$%&+#:()\x27-]+/g, ' ')
    .trim();

/**
 * A name cut to max characters: whole words while they fit, then the next word's initial and
 * a full stop when 3 places are left (SAGUARO HEIGHTS: SAGUARO H.); a first word that is too
 * long keeps max - 1 letters and a full stop.
 */
export function shortName(s: string, max: number): string {
  const words = s.split(' ');
  let out = words[0];
  if (s.length <= max) return s;
  if (out.length > max) return `${out.slice(0, max - 1)}.`;
  for (const w of words.slice(1)) {
    if (out.length + w.length < max) out += ` ${w}`;
    else return max - out.length > 2 ? `${out} ${w[0]}.` : out;
  }
  return out;
}

/** "axes": { x, y, z } names from data, folded, 12 characters at most; null when no name is given. */
export function readAxes(v: unknown): ScanAxes | null {
  if (v == null) return null;
  if (!isObject(v)) fail('"axes" must be an object like { "x": "LON", "y": "LAT", "z": "PRICE $M" }.');
  const out: ScanAxes = { x: null, y: null, z: null };
  for (const k of ['x', 'y', 'z'] as const) {
    const s = v[k];
    if (s == null) continue;
    if (typeof s !== 'string') fail(`axes.${k} must be text, for example "${k === 'x' ? 'LON' : k === 'y' ? 'LAT' : 'PRICE $M'}".`);
    const name = foldName(s);
    if (name.length > 12) fail(`axes.${k} must be 12 characters or fewer (got ${name.length}).`);
    out[k] = name || null;
  }
  return out.x || out.y || out.z ? out : null;
}

/* ----------------------------------------------------------------- texts */

/** A label's box: 8 px a character, placed by its alignment, 8 px tall, grown by pad on every side. */
export function textBox(t: ScanText, pad = 0): ScanRect {
  const w = t.text.length * SCAN_MARKER.glyph;
  return { x: t.x - (t.align === 'left' ? 0 : t.align === 'right' ? w : w / 2) - pad, y: t.y - 4 - pad, w: w + 2 * pad, h: 8 + 2 * pad };
}

/** True when two rectangles share any area; edges that touch, give or take rounding, do not count. */
export const rectsMeet = (a: ScanRect, b: ScanRect): boolean => a.x < b.x + b.w - 1e-6 && b.x < a.x + a.w - 1e-6 && a.y < b.y + b.h - 1e-6 && b.y < a.y + a.h - 1e-6;

/** The label moved sideways, as little as it can, to sit 2 px inside the width. */
export function textInside(t: ScanText, width: number): ScanText {
  const b = textBox(t);
  return { ...t, x: t.x + Math.max(0, 2 - b.x) - Math.max(0, b.x + b.w + 2 - width) };
}

/** Add a label when it sits 2 px inside the box and clear of every label already there; else leave it out. */
export function addText(texts: ScanText[], t: ScanText, width: number, height: number): boolean {
  const b = textBox(t);
  if (b.x < 2 || b.y < 2 || b.x + b.w > width - 2 || b.y + b.h > height - 2 || texts.some(o => rectsMeet(b, textBox(o)))) return false;
  texts.push(t);
  return true;
}

/** The dots (2 px squares) that keep 2 px or more from every rectangle. */
export const dotsClear = (dots: ScanPoint[], rects: readonly ScanRect[]): ScanPoint[] =>
  dots.filter(([x, y]) => rects.every(r => x <= r.x - 3 || x >= r.x + r.w + 3 || y <= r.y - 3 || y >= r.y + r.h + 3));

/**
 * What flags keep clear of: every label (its box plus 1 px) and the bounds of every
 * keepClear layer (plus 2 px). placeMarkers takes the list as `avoid`.
 */
export function keepClearRects(art: ScanArt): ScanRect[] {
  const out = art.texts.map(t => textBox(t, 1));
  for (const l of art.layers) {
    const n = l.keepClear ? (l.d.match(/-?[\d.]+/g) ?? []).map(Number) : [];
    const xs = n.filter((_v, k) => k % 2 === 0);
    const ys = n.filter((_v, k) => k % 2);
    const x = Math.min(...xs) - 2;
    const y = Math.min(...ys) - 2;
    if (xs.length) out.push({ x, y, w: Math.max(...xs) + 2 - x, h: Math.max(...ys) + 2 - y });
  }
  return out;
}

/** Small deterministic PRNG (mulberry32), so generated data never changes between runs. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Degrees to a point on a circle: 0 is up and angles run clockwise, like a compass. */
export function polar(cx: number, cy: number, r: number, deg: number): ScanPoint {
  const a = (deg * Math.PI) / 180;
  return [cx + r * Math.sin(a), cy - r * Math.cos(a)];
}

/** Points along an arc from `from` to `to` degrees, compass style, about one per 4 degrees. */
export function arcPoints(cx: number, cy: number, r: number, from: number, to: number): ScanPoint[] {
  const steps = Math.max(2, Math.ceil(Math.abs(to - from) / 4));
  const out: ScanPoint[] = [];
  for (let k = 0; k <= steps; k++) out.push(polar(cx, cy, r, from + ((to - from) * k) / steps));
  return out;
}

/* ----------------------------------------------------------------- flags */

/** Where a marker's pole and tag go. The pole shortens near the top edge. */
export function markerBox(marker: { x: number; y: number }, textWidth: number): ScanTagBox {
  const M = SCAN_MARKER;
  const pole = Math.max(M.minPole, Math.min(M.pole, marker.y - M.tagHeight - 2));
  const w = M.padX * 2 + M.dot + M.gap + textWidth;
  return { pole, x: marker.x - 0.5, y: marker.y - pole - M.tagHeight, w, h: M.tagHeight };
}

/**
 * Place every marker's tag inside the width so that no two tags overlap and no
 * pole runs through another tag. A tag always touches its own pole: it sits
 * right of the pole or flips left, and can rise in steps of one tag height
 * (the pole grows to reach it). Starts with every tag right of its pole, then
 * moves one tag at a time, and two clashing tags together, until nothing improves.
 * textWidth(marker, index) returns the label's width in px. Tags keep clear of the `avoid`
 * rectangles (labels and keepClear layers, from keepClearRects) as they keep clear of each other.
 * Returns boxes { x, y, w, h, pole, side, level } in marker order.
 */
export function placeMarkers<M extends { x: number; y: number }>(
  markers: readonly M[],
  textWidth: (marker: M, index: number) => number,
  { width = Infinity, avoid = [] }: { width?: number; avoid?: readonly ScanRect[] } = {},
): ScanPlacedTag[] {
  const T = SCAN_MARKER;
  const n = markers.length;
  // Spots per tag, most preferred first: right, left, then each raised a step.
  const options = markers.map((mk, i) => {
    const base = markerBox(mk, textWidth(mk, i));
    const list: ScanPlacedTag[] = [];
    for (let level = 0; level < 4; level++) {
      const y = base.y - level * (T.tagHeight + 4);
      const pole = Math.max(T.minPole, mk.y - y - T.tagHeight);
      list.push({ ...base, y, pole, side: 'right', level }, { ...base, x: mk.x + 0.5 - base.w, y, pole, side: 'left', level });
    }
    return list;
  });
  const overlap = (a: ScanRect, b: ScanRect): number =>
    Math.max(0, Math.min(a.x + a.w, b.x + b.w) + 2 - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) + 2 - Math.max(a.y, b.y));
  // How far marker mk's pole, below its tag b, runs through tag o.
  const crossing = (mk: M, b: ScanTagBox, o: ScanTagBox): number =>
    mk.x < o.x - 1 || mk.x > o.x + o.w + 1 ? 0 : Math.max(0, Math.min(mk.y, o.y + o.h + 1) - Math.max(b.y + b.h, o.y - 1));
  const outside = (b: ScanTagBox): boolean => b.x < 0 || b.y < 0 || b.x + b.w > width;
  // A tag on a tag costs far more than a tag on a label, so dodging a label never makes a collision.
  const pair = (i: number, b: ScanTagBox, j: number, o: ScanTagBox): number =>
    1e4 * overlap(b, o) + 1e5 * (crossing(markers[i], b, o) + crossing(markers[j], o, b));
  const pick = markers.map(() => 0);
  const at = (i: number): ScanPlacedTag => options[i][pick[i]];
  // Cost of marker i at spot a, against every other tag except marker `skip`.
  const against = (i: number, a: number, skip = -1): number => {
    let c = (outside(options[i][a]) ? 1e9 : 0) + a * 0.5;
    for (const r of avoid) c += 10 * overlap(options[i][a], r);
    for (let j = 0; j < n; j++) if (j !== i && j !== skip) c += pair(i, options[i][a], j, at(j));
    return c;
  };
  for (let pass = 0; pass < 6; pass++) {
    let improved = false;
    for (let i = 0; i < n; i++) {
      let best = pick[i];
      let bestCost = against(i, best);
      for (let a = 0; a < options[i].length; a++) {
        const c = against(i, a);
        if (c < bestCost - 1e-9) {
          best = a;
          bestCost = c;
        }
      }
      if (best !== pick[i]) {
        pick[i] = best;
        improved = true;
      }
    }
    // Two tags in each other's way, or one on a label, can be stuck where neither can move alone.
    const hit = (i: number): boolean => avoid.some(r => overlap(at(i), r) > 0);
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        if (pair(i, at(i), j, at(j)) === 0 && !hit(i) && !hit(j)) continue;
        let best: [number, number] = [pick[i], pick[j]];
        let bestCost = against(i, pick[i], j) + against(j, pick[j], i) + pair(i, at(i), j, at(j));
        for (let a = 0; a < options[i].length; a++) {
          const ci = against(i, a, j);
          if (ci >= bestCost) continue;
          for (let b = 0; b < options[j].length; b++) {
            const c = ci + against(j, b, i) + pair(i, options[i][a], j, options[j][b]);
            if (c < bestCost - 1e-9) {
              best = [a, b];
              bestCost = c;
            }
          }
        }
        if (best[0] !== pick[i] || best[1] !== pick[j]) {
          [pick[i], pick[j]] = best;
          improved = true;
        }
      }
    }
    if (!improved) break;
  }
  const out = pick.map((a, i) => options[i][a]);
  // Keeping clear of labels never costs a clean flag layout: if dodging them made two tags meet,
  // or a pole run through a tag, the flags go where they would without them.
  return avoid.length && out.some((b, i) => out.some((o, j) => j > i && pair(i, b, j, o))) ? placeMarkers(markers, textWidth, { width }) : out;
}

/* ------------------------------------------------------------- path data */

/** SVG path data using only absolute M, L and Z. */
export function pathData(points: readonly ScanPoint[], closed = false): string {
  let d = '';
  points.forEach(([x, y], k) => {
    d += `${k ? ' L ' : 'M '}${r1(x)} ${r1(y)}`;
  });
  return closed ? `${d} Z` : d;
}

/** Several open polylines in one path. */
export const segData = (segs: readonly (readonly ScanPoint[])[]): string => segs.map(s => pathData(s)).join(' ');

/** Several closed polygons in one path. */
export const polyData = (polys: readonly (readonly ScanPoint[])[]): string => polys.map(p => pathData(p, true)).join(' ');

/** Square dots of side s centred on each point. */
export const dotData = (dots: readonly ScanPoint[], s = 2): string =>
  dots.map(([x, y]) => pathData([[x - s / 2, y - s / 2], [x + s / 2, y - s / 2], [x + s / 2, y + s / 2], [x - s / 2, y + s / 2]], true)).join(' ');

/** Keep only layers that draw something. */
export const drawable = (layers: ScanLayer[]): ScanLayer[] => layers.filter(l => l.d.length > 0);

/* ------------------------------------------------------------------- SVG */

/** 4 x 4 ordered (Bayer) dither cells lit at 25 and 50 percent. */
export const DITHER_CELLS: Readonly<Record<'dither25' | 'dither50', readonly ScanPoint[]>> = Object.freeze({
  dither25: [[0, 0], [2, 0], [0, 2], [2, 2]],
  dither50: [[0, 0], [2, 0], [1, 1], [3, 1], [0, 2], [2, 2], [1, 3], [3, 3]],
});

const XML_ESCAPES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
export const escapeXml = (s: string): string => s.replace(/[&<>"']/g, ch => XML_ESCAPES[ch] ?? ch);

export const SCAN_FONT = "'Press Start 2P', monospace";

export interface ScanSvgOptions {
  background?: boolean;
  glow?: boolean;
  markers?: boolean;
  font?: string;
}

function fillValue(fill: ScanFill | undefined, th: ScanTheme): string {
  if (!fill) return 'none';
  if (fill === 'dither25' || fill === 'dither50') return `url(#hs-${fill})`;
  return th[fill];
}

/**
 * A layer under 2 px wide or tall, like a level scan line or a flat front row. A filter region
 * measured on its own box is as thin, so its glow would hide it: it takes a region over the picture.
 */
function glowThin(l: ScanLayer): boolean {
  const n = (l.d.match(/-?[\d.]+/g) ?? []).map(Number);
  const span = (k: number): number => Math.max(...n.filter((_v, i) => i % 2 === k)) - Math.min(...n.filter((_v, i) => i % 2 === k));
  return Math.min(span(0), span(1)) < 2;
}

function layerSVG(l: ScanLayer, th: ScanTheme, lit: boolean): string {
  const attrs = [`d="${l.d}"`, `fill="${fillValue(l.fill, th)}"`];
  if (l.stroke) {
    attrs.push(`stroke="${th[l.stroke]}"`, `stroke-width="${l.width ?? 1}"`);
    if (l.join) attrs.push('stroke-linejoin="round"');
    if (l.dash) attrs.push(`stroke-dasharray="${l.dash[0]} ${l.dash[1]}"`);
  }
  if (l.opacity !== undefined && l.opacity < 1) attrs.push(`opacity="${l.opacity}"`);
  if (lit && l.glow) attrs.push(`filter="url(#hs-${l.glow}${glowThin(l) ? '-wide' : ''})"`);
  return `<path ${attrs.join(' ')}/>`;
}

const TEXT_ANCHOR: Readonly<Record<ScanText['align'], string>> = { left: 'start', center: 'middle', right: 'end' };

function textSVG(t: ScanText, th: ScanTheme, font: string): string {
  return `<text x="${r1(t.x)}" y="${r1(t.y + 4)}" text-anchor="${TEXT_ANCHOR[t.align]}" font-family="${escapeXml(font)}" font-size="8" fill="${th[t.ink]}">${escapeXml(t.text)}</text>`;
}

function tagsSVG(art: ScanArt, th: ScanTheme, font: string): string[] {
  const M = SCAN_MARKER;
  const out: string[] = [];
  const boxes = placeMarkers(art.markers, mk => mk.label.length * M.glyph, { width: art.width, avoid: keepClearRects(art) });
  for (const [k, mk] of art.markers.entries()) {
    const box = boxes[k];
    const solid = mk.style === 'solid';
    out.push(`<rect x="${r1(mk.x - 0.5)}" y="${r1(mk.y - box.pole)}" width="1" height="${r1(box.pole)}" fill="${th.pole}"/>`);
    out.push(
      solid
        ? `<rect x="${r1(box.x)}" y="${r1(box.y)}" width="${r1(box.w)}" height="${box.h}" fill="${th.tagSolid}"/>`
        : `<rect x="${r1(box.x + 0.5)}" y="${r1(box.y + 0.5)}" width="${r1(box.w - 1)}" height="${box.h - 1}" fill="${th.background}" stroke="${th.tagOutline}" stroke-width="1"/>`,
    );
    out.push(`<rect x="${r1(box.x + M.padX)}" y="${r1(box.y + box.h / 2 - 2)}" width="4" height="4" fill="${solid ? th.tagSolidText : th.tagSolid}"/>`);
    out.push(
      `<text x="${r1(box.x + M.padX + M.dot + M.gap)}" y="${r1(box.y + box.h / 2 + 4)}" font-family="${escapeXml(font)}" font-size="8" fill="${solid ? th.tagSolidText : th.tagOutlineText}">${escapeXml(mk.label)}</text>`,
    );
  }
  return out;
}

/** Finished, themed SVG with glow, labels and flags, for the web, docs or other tools. */
export function artToSVG(art: ScanArt, theme?: ScanThemeInput, { background = true, glow = true, markers = true, font = SCAN_FONT }: ScanSvgOptions = {}): string {
  const th = resolveTheme(theme);
  const lit = glow && th.lit;
  const W = r1(art.width);
  const H = r1(art.height);
  const out = [`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`];
  const defs: string[] = [];
  if (lit) {
    const filter = (id: string, sd: number, region = 'x="-10%" y="-40%" width="120%" height="180%"'): string =>
      `<filter id="${id}" ${region}><feGaussianBlur stdDeviation="${sd}" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>`;
    defs.push(filter('hs-soft', 2.5), filter('hs-line', 3.5));
    if (art.layers.some(l => l.glow && glowThin(l))) defs.push(filter('hs-soft-wide', 2.5, `filterUnits="userSpaceOnUse" x="0" y="0" width="${W}" height="${H}"`), filter('hs-line-wide', 3.5, `filterUnits="userSpaceOnUse" x="0" y="0" width="${W}" height="${H}"`));
  }
  for (const id of ['dither25', 'dither50'] as const) {
    if (!art.layers.some(l => l.fill === id)) continue;
    const cells = DITHER_CELLS[id].map(([x, y]) => `<rect x="${x}" y="${y}" width="1" height="1" fill="${th.front}"/>`).join('');
    defs.push(`<pattern id="hs-${id}" width="4" height="4" patternUnits="userSpaceOnUse"><rect width="4" height="4" fill="${th.rowFill}"/>${cells}</pattern>`);
  }
  if (defs.length > 0) out.push(`<defs>${defs.join('')}</defs>`);
  if (background) out.push(`<rect width="100%" height="100%" fill="${th.background}"/>`);
  for (const l of art.layers) out.push(layerSVG(l, th, lit));
  for (const t of art.texts) out.push(textSVG(t, th, font));
  if (markers) out.push(...tagsSVG(art, th, font));
  out.push('</svg>');
  return out.join('');
}

/**
 * Plain white-on-black SVG of the layers only, one path per layer, in order, each with
 * its layer name as its id (Figma names imported layers after it). The Figma builder
 * imports it and re-colours each vector with the file's variables; labels and flags
 * are built there as text and Tag instances.
 */
export function artLayersSVG(art: ScanArt): string {
  const body = art.layers
    .map(l => {
      const fill = !l.fill ? 'none' : l.fill === 'rowFill' || l.fill === 'background' ? '#000000' : '#FFFFFF';
      const stroke = l.stroke ? ` stroke="#FFFFFF" stroke-width="${l.width ?? 1}"${l.join ? ' stroke-linejoin="round"' : ''}` : '';
      return `<path id="${escapeXml(l.name)}" d="${l.d}" fill="${fill}"${stroke}/>`;
    })
    .join('');
  const W = r1(art.width);
  const H = r1(art.height);
  return `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" fill="none" xmlns="http://www.w3.org/2000/svg">${body}</svg>`;
}

/* ---------------------------------------------------------------- themes */

function hslHex(h: number, s: number, l: number): string {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r = 0;
  let g = 0;
  let b = 0;
  if (hp < 1) [r, g] = [c, x];
  else if (hp < 2) [r, g] = [x, c];
  else if (hp < 3) [g, b] = [c, x];
  else if (hp < 4) [g, b] = [x, c];
  else if (hp < 5) [r, b] = [x, c];
  else [r, b] = [c, x];
  const m = l - c / 2;
  return `#${[r, g, b].map(v => Math.round((v + m) * 255).toString(16).padStart(2, '0')).join('').toUpperCase()}`;
}

/**
 * A one-hue ramp: ten steps from brightest ink (100) to the ground (950), plus the halo
 * colour that glows and translucent fills are made of. The HUD-Retro Figma file holds the
 * same ramps as variables, so a scheme looks the same in code and in Figma.
 */
export interface ScanRamp {
  100: string;
  200: string;
  300: string;
  400: string;
  500: string;
  600: string;
  700: string;
  800: string;
  900: string;
  950: string;
  halo: string;
}

type RampStep = 100 | 200 | 300 | 400 | 500 | 600 | 700 | 800 | 900 | 950;

// Lightness and a saturation factor per step, matched to the Ice ramp in the Figma file.
const RAMP_LADDER: Readonly<Record<RampStep, [number, number]>> = {
  100: [0.92, 1],
  200: [0.82, 1],
  300: [0.72, 1],
  400: [0.6, 1],
  500: [0.49, 1],
  600: [0.38, 0.95],
  700: [0.28, 0.9],
  800: [0.17, 0.75],
  900: [0.075, 0.5],
  950: [0.035, 0.35],
};

function monoRamp(hue: number, sat = 1): ScanRamp {
  const step = (k: RampStep): string => hslHex(hue, sat * RAMP_LADDER[k][1], RAMP_LADDER[k][0]);
  return { 100: step(100), 200: step(200), 300: step(300), 400: step(400), 500: step(500), 600: step(600), 700: step(700), 800: step(800), 900: step(900), 950: step(950), halo: hslHex(hue, sat, 0.6) };
}

export type ScanThemeId = 'iceMono' | 'phosphorMono' | 'amberMono' | 'vfdTeal' | 'nightRed' | 'uvViolet' | 'p4White' | 'lcdPositive';

/**
 * The ramp behind each scheme. Ice is the HUD-Retro ice ramp as it stands in Figma.
 * LCD Positive runs the other way: its 100 is the darkest segment ink and its 950 the
 * grey-green glass, so every role that is bright on a CRT is dark on the panel.
 */
export const SCAN_RAMPS: Readonly<Record<ScanThemeId, ScanRamp>> = Object.freeze({
  iceMono: { 100: '#F2F7FF', 200: '#DCEBFF', 300: '#BFD9FF', 400: '#9CC6FF', 500: '#6FA8F5', 600: '#4B88DD', 700: '#2F5FA8', 800: '#1C3966', 900: '#0B1220', 950: '#05080D', halo: '#5AA0FF' },
  phosphorMono: monoRamp(150),
  amberMono: monoRamp(36),
  vfdTeal: monoRamp(176),
  nightRed: monoRamp(358),
  uvViolet: monoRamp(270),
  p4White: monoRamp(0, 0),
  lcdPositive: { 100: '#1B2010', 200: '#242A18', 300: '#303524', 400: '#3E4430', 500: '#5D6649', 600: '#7E8866', 700: '#939D7C', 800: '#A6B18E', 900: '#B3BE98', 950: '#BBC7A0', halo: '#3E4430' },
});

const SCHEME_NAMES: Readonly<Record<ScanThemeId, string>> = { iceMono: 'Ice Mono', phosphorMono: 'Phosphor Mono', amberMono: 'Amber Mono', vfdTeal: 'VFD Teal', nightRed: 'Night Red', uvViolet: 'UV Violet', p4White: 'P4 White', lcdPositive: 'LCD Positive' };

function themeFromRamp(name: string, r: ScanRamp, lit: boolean): ScanTheme {
  return {
    name,
    lit,
    background: r[950],
    rowFill: r[950],
    back: r[600],
    front: r[400],
    scan: r[100],
    plinth: r[100],
    axis: r[600],
    dots: r[600],
    glow: r.halo,
    pole: r[100],
    tagSolid: r[100],
    tagSolidText: r[950],
    tagOutline: r[300],
    tagOutlineText: r[100],
    label: r[300],
  };
}

/**
 * Single-hue schemes, each named after a real display: Ice Mono is the HUD-Retro palette;
 * the rest re-colour the same art. P4 White has no hue at all; LCD Positive is reflective, so it does not glow.
 */
export const SCAN_THEMES: Readonly<Record<ScanThemeId, ScanTheme>> = Object.freeze({
  iceMono: themeFromRamp(SCHEME_NAMES.iceMono, SCAN_RAMPS.iceMono, true),
  phosphorMono: themeFromRamp(SCHEME_NAMES.phosphorMono, SCAN_RAMPS.phosphorMono, true),
  amberMono: themeFromRamp(SCHEME_NAMES.amberMono, SCAN_RAMPS.amberMono, true),
  vfdTeal: themeFromRamp(SCHEME_NAMES.vfdTeal, SCAN_RAMPS.vfdTeal, true),
  nightRed: themeFromRamp(SCHEME_NAMES.nightRed, SCAN_RAMPS.nightRed, true),
  uvViolet: themeFromRamp(SCHEME_NAMES.uvViolet, SCAN_RAMPS.uvViolet, true),
  p4White: themeFromRamp(SCHEME_NAMES.p4White, SCAN_RAMPS.p4White, true),
  lcdPositive: themeFromRamp(SCHEME_NAMES.lcdPositive, SCAN_RAMPS.lcdPositive, false),
});

/** A scheme name, a full theme object, or a partial object laid over Ice Mono. */
export function resolveTheme(theme?: ScanThemeInput): ScanTheme {
  if (theme === undefined || theme === null) return SCAN_THEMES.iceMono;
  if (typeof theme === 'string') {
    const named: ScanTheme | undefined = (SCAN_THEMES as Readonly<Record<string, ScanTheme | undefined>>)[theme];
    return named ?? fail(`Unknown theme "${theme}". Use ${Object.keys(SCAN_THEMES).join(', ')}, or pass a theme object.`);
  }
  if (typeof theme === 'object') return { ...SCAN_THEMES.iceMono, ...theme };
  return fail('A theme must be a name or an object.');
}

/** '#RRGGBB' -> { r, g, b } in 0..1, as Figma paints expect. */
export function hexToRgb01(hex: string): { r: number; g: number; b: number } {
  const n = parseInt(hex.replace('#', ''), 16);
  return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 };
}
