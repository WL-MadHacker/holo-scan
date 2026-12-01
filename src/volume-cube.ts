/**
 * Volume Cube module: points in a wireframe box seen from above at an angle, with
 * grids on the three back walls, drop lines to the floor and shadows on the walls.
 *
 * Data:
 *   points   up to 256 of { x, y, z, value, label, style }: x runs left to right,
 *            y front to back and z up, in data units; value defaults to z
 *   source   instead of points, generated in a 0..1 box:
 *            { "type": "clusters", "seed", "count", "clusters": [{ "x", "y", "z", "spread", "weight" }] }
 *            { "type": "helix", "seed", "count", "turns", "radius", "noise" }
 *   domain   { "x": [min, max], "y": [...], "z": [...] } (default: the data's own range, or 0..1 for a source)
 *   yaw      turn about the vertical axis, degrees (default 35)
 *   pitch    tilt toward the viewer, 10 to 60 degrees (default 28)
 *   grid     divisions on the back walls, 1 to 10 (default 4)
 *   stems    drop lines to the floor (default true)
 *   shadows  dots on the floor and back walls (default true)
 *   markers  { "auto": n, "label" } flags the n highest values; a point's own "label" flags it instead
 *   decimals, labelScale  formatting for {value}, as in Terrain Scan
 *   axes     { "x", "y", "z" } names for the axes, as in Terrain Scan
 * Labels fill {letter}, {value}, {x}, {y} and {z}.
 */
import { SCAN_SCHEMA_VERSION, SCAN_MAX_MARKERS, SCAN_MARKER, fail, clamp, isNum, isObject, isList, intIn, numberField, readName, fillLabel, labelTemplate, mulberry32, pathData, segData, drawable, readAxes, textInside, compactScale } from './scan-core.ts';
import type { JsonObject, ScanArt, ScanAxes, ScanLayer, ScanMarkerStyle, ScanPoint, ScanText } from './scan-core.ts';

export const VOLUME_LIMITS = Object.freeze({ maxPoints: 256, maxGrid: 10 });

type Axis = 'x' | 'y' | 'z';
type Span = [number, number];

export interface VolumePoint {
  /** Position in the unit box, 0..1 on each axis. */
  x: number;
  y: number;
  z: number;
  /** Value on the 0..1 scale. */
  value: number;
  /** Value in data units. */
  raw: number;
  label: string | null;
  style: ScanMarkerStyle;
}

export interface VolumeScan {
  module: 'volume';
  version: number;
  name: string;
  points: VolumePoint[];
  domain: { x: Span; y: Span; z: Span; value: Span };
  yaw: number;
  pitch: number;
  grid: number;
  stems: boolean;
  shadows: boolean;
  decimals: number;
  labelScale: number;
  /** Axis names from "axes", or null. */
  axes: ScanAxes | null;
}

interface RawPoint {
  x: number;
  y: number;
  z: number;
  value: number;
  template: string | null;
  style: ScanMarkerStyle | null;
}

/** A standard normal sample (Box-Muller). */
function gaussian(rand: () => number): number {
  const u = Math.max(1e-9, rand());
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

const seedOf = (s: JsonObject, fallback: number): number => intIn(s.seed ?? fallback, 0, 2147483647, 'source.seed');
const countOf = (s: JsonObject, fallback: number): number => intIn(s.count ?? fallback, 1, VOLUME_LIMITS.maxPoints, 'source.count');

/** Points scattered around a few centres; value is how close each sits to its centre. */
function pointsFromClusters(s: JsonObject): RawPoint[] {
  const rand = mulberry32(seedOf(s, 7));
  const count = countOf(s, 160);
  const listIn = s.clusters;
  if (listIn !== undefined && (!isList(listIn) || listIn.length < 1 || listIn.length > 8)) fail('source.clusters must list between 1 and 8 clusters.');
  const clusters = isList(listIn)
    ? listIn.map((c, k) => {
        const o: JsonObject = isObject(c) ? c : {};
        const { x, y, z } = o;
        if (!isNum(x) || !isNum(y) || !isNum(z)) fail(`Cluster ${k + 1} needs numeric x, y and z between 0 and 1.`);
        return { x, y, z, spread: clamp(numberField(o.spread, 0.1, `Cluster ${k + 1} spread`), 0.01, 0.5), weight: Math.max(0.01, numberField(o.weight, 1, `Cluster ${k + 1} weight`)) };
      })
    : Array.from({ length: 3 }, () => ({ x: 0.2 + 0.6 * rand(), y: 0.2 + 0.6 * rand(), z: 0.2 + 0.6 * rand(), spread: 0.06 + 0.08 * rand(), weight: 0.5 + rand() }));
  const total = clusters.reduce((sum, c) => sum + c.weight, 0);
  const out: RawPoint[] = [];
  for (let k = 0; k < count; k++) {
    let pick = rand() * total;
    let c = clusters[clusters.length - 1];
    for (const cand of clusters) {
      pick -= cand.weight;
      if (pick <= 0) {
        c = cand;
        break;
      }
    }
    const ox = gaussian(rand) * c.spread;
    const oy = gaussian(rand) * c.spread;
    const oz = gaussian(rand) * c.spread;
    const value = Math.exp(-(ox * ox + oy * oy + oz * oz) / (2 * c.spread * c.spread));
    out.push({ x: clamp(c.x + ox, 0, 1), y: clamp(c.y + oy, 0, 1), z: clamp(c.z + oz, 0, 1), value, template: null, style: null });
  }
  return out;
}

/** Points along a rising spiral; value is the height along it. */
function pointsFromHelix(s: JsonObject): RawPoint[] {
  const rand = mulberry32(seedOf(s, 3));
  const count = countOf(s, 120);
  const turns = clamp(numberField(s.turns, 2.5, 'source.turns'), 0.25, 12);
  const radius = clamp(numberField(s.radius, 0.36, 'source.radius'), 0.05, 0.5);
  const noise = clamp(numberField(s.noise, 0.015, 'source.noise'), 0, 0.2);
  const out: RawPoint[] = [];
  for (let k = 0; k < count; k++) {
    const t = count > 1 ? k / (count - 1) : 0;
    const a = 2 * Math.PI * turns * t;
    const x = clamp(0.5 + radius * Math.cos(a) + noise * gaussian(rand), 0, 1);
    const y = clamp(0.5 + radius * Math.sin(a) + noise * gaussian(rand), 0, 1);
    const z = clamp(0.04 + 0.92 * t + noise * gaussian(rand), 0, 1);
    out.push({ x, y, z, value: t, template: null, style: null });
  }
  return out;
}

function readPoints(list: unknown[]): RawPoint[] {
  return list.map((p, k) => {
    if (!isObject(p)) fail(`Point ${k + 1} must be an object with x, y and z.`);
    const { x, y, z, value } = p;
    if (!isNum(x) || !isNum(y) || !isNum(z)) fail(`Point ${k + 1} needs numeric x, y and z.`);
    if (value !== undefined && !isNum(value)) fail(`Point ${k + 1} value must be a number.`);
    const style = p.style === 'solid' || p.style === 'outline' ? p.style : null;
    const template = p.label === undefined || p.label === null || p.label === false ? null : labelTemplate(p.label, '{value}');
    return { x, y, z, value: isNum(value) ? value : z, template, style };
  });
}

const spanOf = (values: number[]): Span => {
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  return hi > lo ? [lo, hi] : [lo - 0.5, lo + 0.5];
};

/** Validate volume data. Throws ScanError with a readable message on bad input. */
export function normalizeVolume(input: unknown): VolumeScan {
  if (!isObject(input)) fail('Volume Cube data must be an object with "points" or a "source".');
  let raw: RawPoint[];
  let fromSource = false;
  const pts = input.points;
  if (pts !== undefined) {
    if (!isList(pts)) fail('"points" must be a list of { "x", "y", "z" }.');
    if (pts.length < 1 || pts.length > VOLUME_LIMITS.maxPoints) fail(`Use between 1 and ${VOLUME_LIMITS.maxPoints} points (got ${pts.length}).`);
    raw = readPoints(pts);
  } else {
    const s = input.source;
    if (!isObject(s)) fail('Add "points" (a list of { "x", "y", "z" }) or a "source".');
    fromSource = true;
    raw = s.type === 'clusters' ? pointsFromClusters(s) : s.type === 'helix' ? pointsFromHelix(s) : fail(`Unknown source type "${String(s.type)}". Use "clusters" or "helix".`);
  }
  const domIn = input.domain;
  if (domIn !== undefined && !isObject(domIn)) fail('"domain" must be an object like { "x": [0, 10], "z": [0, 1] }.');
  const dom: JsonObject = isObject(domIn) ? domIn : {};
  const axisRange = (key: Axis): Span => {
    const d = dom[key];
    if (d !== undefined) {
      const [a, b] = isList(d) && d.length === 2 ? d : [undefined, undefined];
      if (!isNum(a) || !isNum(b) || !(b > a)) fail(`domain.${key} must be [min, max] with max above min.`);
      return [a, b];
    }
    return fromSource ? [0, 1] : spanOf(raw.map(p => p[key]));
  };
  const domain = { x: axisRange('x'), y: axisRange('y'), z: axisRange('z'), value: spanOf(raw.map(p => p.value)) };
  const unit = (v: number, [lo, hi]: Span): number => clamp((v - lo) / (hi - lo), 0, 1);
  const decimals = input.decimals === undefined ? 1 : intIn(input.decimals, 0, 4, '"decimals"');
  const labelScale = numberField(input.labelScale, 1, '"labelScale"');
  const points = raw.map((p): VolumePoint => ({ x: unit(p.x, domain.x), y: unit(p.y, domain.y), z: unit(p.z, domain.z), value: unit(p.value, domain.value), raw: p.value, label: null, style: p.style ?? 'outline' }));

  // Flags: points that carry their own label, or the n highest values spread apart.
  let flagged = raw.map((p, k) => ({ k, template: p.template })).filter((f): f is { k: number; template: string } => f.template !== null);
  const spec = input.markers;
  if (flagged.length === 0 && spec !== undefined && spec !== null && spec !== false) {
    if (!isObject(spec) || spec.auto === undefined) fail('Volume Cube flags come from a point "label" or "markers": { "auto": count }.');
    const n = intIn(spec.auto, 0, SCAN_MAX_MARKERS, 'markers.auto');
    const template = labelTemplate(spec.label, 'PT-{letter} {value}');
    const order = points.map((_p, k) => k).sort((a, b) => points[b].value - points[a].value);
    const picked: number[] = [];
    for (const k of order) {
      if (picked.length >= n) break;
      const p = points[k];
      if (picked.every(j => Math.hypot(points[j].x - p.x, points[j].y - p.y, points[j].z - p.z) > 0.18)) picked.push(k);
    }
    flagged = picked.map(k => ({ k, template }));
  }
  if (flagged.length > SCAN_MAX_MARKERS) fail(`Label at most ${SCAN_MAX_MARKERS} points; each label is a flag.`);
  flagged.forEach(({ k, template }, i) => {
    const p = raw[k];
    const fields = { letter: String.fromCharCode(65 + i), value: (p.value * labelScale).toFixed(decimals), x: p.x.toFixed(decimals), y: p.y.toFixed(decimals), z: p.z.toFixed(decimals) };
    points[k] = { ...points[k], label: fillLabel(template, fields), style: p.style ?? (i === 0 ? 'solid' : 'outline') };
  });
  return {
    module: 'volume',
    version: SCAN_SCHEMA_VERSION,
    name: readName(input.name, 'Volume cube'),
    points,
    domain,
    yaw: numberField(input.yaw, 35, '"yaw"'),
    pitch: clamp(numberField(input.pitch, 28, '"pitch"'), 10, 60),
    grid: input.grid === undefined ? 4 : intIn(input.grid, 1, VOLUME_LIMITS.maxGrid, '"grid"'),
    stems: input.stems !== false,
    shadows: input.shadows !== false,
    decimals,
    labelScale,
    axes: readAxes(input.axes),
  };
}

/**
 * The peak tier, as point indices: the k highest values (ties by order), k = every point up
 * to 8 points, else 12 percent of them within 8 to 32, plus every flagged point.
 */
export function volumePeakSet(points: readonly VolumePoint[]): Set<number> {
  const n = points.length;
  const order = points.map((_p, i) => i).sort((a, b) => points[b].value - points[a].value || a - b);
  const tier = new Set(order.slice(0, n <= 8 ? n : clamp(Math.round(0.12 * n), 8, 32)));
  points.forEach((p, i) => {
    if (p.label !== null) tier.add(i);
  });
  return tier;
}

export interface VolumeProjected extends VolumePoint {
  index: number;
  sx: number;
  sy: number;
  /** Larger is farther from the viewer. */
  depth: number;
  /** In the peak tier (volumePeakSet): drawn brightest, with a stem and wall shadows. */
  peak: boolean;
}

export interface VolumePlacedMarker {
  index: number;
  x: number;
  y: number;
  label: string;
  style: ScanMarkerStyle;
}

/** A volume fitted into a box, in px. Points run far to near. */
export interface VolumeGeometry {
  module: 'volume';
  width: number;
  height: number;
  cx: number;
  cy: number;
  scale: number;
  yaw: number;
  pitch: number;
  wallGrid: ScanPoint[][];
  floor: ScanPoint[];
  backEdges: ScanPoint[][];
  frontEdges: ScanPoint[][];
  points: VolumeProjected[];
  stems: ScanPoint[][];
  floorShadows: ScanPoint[];
  wallShadows: ScanPoint[];
  slice: ScanPoint[] | null;
  texts: ScanText[];
  markers: VolumePlacedMarker[];
}

export interface VolumeLayoutOptions {
  width: number;
  height: number;
  padding?: number;
  /** View angles, degrees: animation spins the yaw. */
  yaw?: number;
  pitch?: number;
  /** Animated points, same count as the data. */
  points?: VolumePoint[];
  /** Height (0..1) of a horizontal scan plane, or null for none. */
  slice?: number | null;
}

type Vec3 = [number, number, number];

/** Fit a volume into a width x height box. The scale ignores yaw, so a spinning cube never changes size. */
export function layoutVolume(vol: VolumeScan, { width, height, padding = 8, yaw = vol.yaw, pitch = vol.pitch, points = vol.points, slice = null }: VolumeLayoutOptions): VolumeGeometry {
  if (!isNum(width) || !isNum(height) || width <= 0 || height <= 0) fail('Layout needs a positive width and height.');
  const G = SCAN_MARKER.glyph;
  const ax = vol.axes;
  const names = ax ? [ax.x ?? 'X', ax.y ?? 'Y'] : ['X', 'Y'];
  const hasFlags = points.some(p => p.label !== null);
  const headroom = hasFlags ? SCAN_MARKER.tagHeight + SCAN_MARKER.minPole + 2 : 0;
  const availW = Math.max(1, width - 2 * padding - (ax ? 2 * Math.max(2 * G, G * Math.max(...names.map(s => s.length)) + 12) : 4 * G));
  const availH = Math.max(1, height - 2 * padding - headroom - 3 * G);
  const th = (yaw * Math.PI) / 180;
  const ph = (clamp(pitch, 10, 60) * Math.PI) / 180;
  const cos = Math.cos(th);
  const sin = Math.sin(th);
  const k = Math.max(1, Math.min(availW / Math.SQRT2, availH / (Math.cos(ph) + Math.SQRT2 * Math.sin(ph))));
  const cx = width / 2;
  const cy = padding + headroom + 1.5 * G + availH / 2;
  const project = ([x, y, z]: Vec3): { p: ScanPoint; depth: number } => {
    const X = x - 0.5;
    const Y = y - 0.5;
    const Z = z - 0.5;
    const xr = X * cos - Y * sin;
    const yr = X * sin + Y * cos;
    return { p: [cx + k * xr, cy - k * (Z * Math.cos(ph) + yr * Math.sin(ph))], depth: yr * Math.cos(ph) - Z * Math.sin(ph) };
  };
  const P = (v: Vec3): ScanPoint => project(v).p;
  // The back walls face away from the viewer: always the floor, and one wall of each side pair.
  const xb = sin >= 0 ? 1 : 0;
  const yb = cos >= 0 ? 1 : 0;
  const wallGrid: ScanPoint[][] = [];
  for (let g = 1; g < vol.grid; g++) {
    const f = g / vol.grid;
    wallGrid.push([P([f, 0, 0]), P([f, 1, 0])], [P([0, f, 0]), P([1, f, 0])]);
    wallGrid.push([P([xb, f, 0]), P([xb, f, 1])], [P([xb, 0, f]), P([xb, 1, f])]);
    wallGrid.push([P([f, yb, 0]), P([f, yb, 1])], [P([0, yb, f]), P([1, yb, f])]);
  }
  const corners: Vec3[] = [];
  for (const x of [0, 1]) for (const y of [0, 1]) for (const z of [0, 1]) corners.push([x, y, z]);
  const backEdges: ScanPoint[][] = [];
  const frontEdges: ScanPoint[][] = [];
  for (const a of corners) {
    for (const b of corners) {
      const diff = [0, 1, 2].filter(i => a[i] !== b[i]);
      if (diff.length !== 1 || a[diff[0]] > b[diff[0]]) continue;
      const onFloor = a[2] === 0 && b[2] === 0;
      if (onFloor) continue;
      const onBack = (a[0] === xb && b[0] === xb) || (a[1] === yb && b[1] === yb);
      (onBack ? backEdges : frontEdges).push([P(a), P(b)]);
    }
  }
  const floor = [P([0, 0, 0]), P([1, 0, 0]), P([1, 1, 0]), P([0, 1, 0])];
  const tier = volumePeakSet(points);
  const projected = points
    .map((pt, index): VolumeProjected => {
      const { p, depth } = project([pt.x, pt.y, pt.z]);
      return { ...pt, index, sx: p[0], sy: p[1], depth, peak: tier.has(index) };
    })
    .sort((a, b) => b.depth - a.depth || a.index - b.index);
  // Every point shadows the floor, so the floor maps the whole table; only the peak tier has stems and wall shadows.
  const stems: ScanPoint[][] = [];
  const floorShadows: ScanPoint[] = [];
  const wallShadows: ScanPoint[] = [];
  for (const pt of projected) {
    if (vol.shadows) floorShadows.push(P([pt.x, pt.y, 0]));
    if (!pt.peak) continue;
    if (vol.stems) stems.push([[pt.sx, pt.sy], P([pt.x, pt.y, 0])]);
    if (vol.shadows) wallShadows.push(P([xb, pt.y, pt.z]), P([pt.x, yb, pt.z]));
  }
  const sliceRing = slice === null ? null : [P([0, 0, slice]), P([1, 0, slice]), P([1, 1, slice]), P([0, 1, slice])];
  // Axis letters beside the middle of the front floor edges and above the far corner.
  const away = (p: ScanPoint, dist: number): ScanPoint => {
    const dx = p[0] - cx;
    const dy = p[1] - cy;
    const len = Math.hypot(dx, dy) || 1;
    return [p[0] + (dx / len) * dist, p[1] + (dy / len) * dist];
  };
  const xLabel = away(P([0.5, 1 - yb, 0]), 1.5 * G);
  const yLabel = away(P([1 - xb, 0.5, 0]), 1.5 * G);
  const zTop = P([xb, yb, 1]);
  const texts: ScanText[] = [
    { name: 'axis-x', x: xLabel[0], y: xLabel[1], text: 'X', align: 'center', ink: 'label' },
    { name: 'axis-y', x: yLabel[0], y: yLabel[1], text: 'Y', align: 'center', ink: 'label' },
    { name: 'axis-z', x: zTop[0], y: zTop[1] - G, text: 'Z', align: 'center', ink: 'label' },
  ];
  // Named axes read away from the cube, the z name with its range, all kept 2 px inside the box.
  if (ax) {
    const z = vol.domain.z;
    const lines = [...names, `${ax.z ?? 'Z'} ${compactScale([z[0], z[1]], vol.decimals).join('-')}`];
    texts.forEach((t, k) => {
      const align = k > 1 || Math.abs(t.x - cx) <= 4 ? 'center' : t.x > cx ? 'left' : 'right';
      texts[k] = textInside({ ...t, text: lines[k], align, y: clamp(t.y, 6, height - 6) }, width);
    });
  }
  const markers = projected
    .filter(p => p.label !== null)
    .sort((a, b) => a.index - b.index)
    .map((p): VolumePlacedMarker => ({ index: p.index, x: p.sx, y: p.sy, label: p.label ?? '', style: p.style }));
  return { module: 'volume', width, height, cx, cy, scale: k, yaw, pitch, wallGrid, floor, backEdges, frontEdges, points: projected, stems, floorShadows, wallShadows, slice: sliceRing, texts, markers };
}

/** Point size by value, px. */
export const volumePointSize = (value: number): number => 2 + Math.round(value * 2);

const squaresData = (pts: VolumeProjected[]): string =>
  pts
    .map(p => {
      const h = volumePointSize(p.value) / 2;
      return pathData([[p.sx - h, p.sy - h], [p.sx + h, p.sy - h], [p.sx + h, p.sy + h], [p.sx - h, p.sy + h]], true);
    })
    .join(' ');

const dots = (pts: ScanPoint[]): string => pts.map(([x, y]) => pathData([[x - 1, y - 1], [x + 1, y - 1], [x + 1, y + 1], [x - 1, y + 1]], true)).join(' ');

/**
 * Drawing layers in paint order: back-wall grids, floor, back edges, shadows and stems,
 * points far then near then the peak tier, the scan plane, and the dashed front edges on top.
 */
export function volumeArt(geo: VolumeGeometry): ScanArt {
  const far = geo.points.filter(p => !p.peak && p.depth > 0);
  const near = geo.points.filter(p => !p.peak && p.depth <= 0);
  const peaks = geo.points.filter(p => p.peak);
  const layers: ScanLayer[] = [
    { name: 'wall-grid', d: segData(geo.wallGrid), stroke: 'axis', width: 1, opacity: 0.6 },
    { name: 'floor', d: pathData(geo.floor, true), stroke: 'plinth', width: 1.5 },
    { name: 'back-edges', d: segData(geo.backEdges), stroke: 'front', width: 1 },
    { name: 'wall-shadows', d: dots(geo.wallShadows), fill: 'dots', opacity: 0.7 },
    { name: 'floor-shadows', d: dots(geo.floorShadows), fill: 'dots' },
    { name: 'stems', d: segData(geo.stems), stroke: 'axis', width: 1, opacity: 0.6 },
    { name: 'points-far', d: squaresData(far), fill: 'back' },
    { name: 'points-near', d: squaresData(near), fill: 'front' },
    { name: 'points-peak', d: squaresData(peaks), fill: 'scan', glow: 'soft' },
  ];
  if (geo.slice) layers.push({ name: 'scan-plane', d: pathData(geo.slice, true), stroke: 'scan', width: 1.5, glow: 'line' });
  layers.push({ name: 'front-edges', d: segData(geo.frontEdges), stroke: 'back', width: 1, dash: [3, 3] });
  return { width: geo.width, height: geo.height, layers: drawable(layers), texts: geo.texts, markers: geo.markers };
}
