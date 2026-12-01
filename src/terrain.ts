/**
 * Terrain Scan module: a height grid drawn as isometric ridgelines.
 *
 * Orientation: heights[0] is the back (far) row and the last row is the front,
 * like a table laid flat and seen from its bottom edge. Column 0 is the left edge.
 * Contour Map and Bar Grid read the same data, so one dataset gives three views.
 */
import { SCAN_SCHEMA_VERSION, SCAN_MAX_MARKERS, SCAN_MARKER, ISO_SKEW, fail, clamp, pad2, isNum, isObject, isList, num, positive, intIn, numberField, readName, fillLabel, labelTemplate, mulberry32, pathData, segData, dotData, readAxes, addText, textBox, dotsClear, compactValue } from './scan-core.ts';
import type { JsonObject, ScanArt, ScanAxes, ScanGlow, ScanLayer, ScanMarkerStyle, ScanPoint, ScanText } from './scan-core.ts';

export const TERRAIN_LIMITS = Object.freeze({ minRows: 2, maxRows: 64, minCols: 2, maxCols: 128, maxMarkers: SCAN_MAX_MARKERS });

// Layout, in column widths. Tuned to the original HUD-Retro Surface Plot.
const MARGIN = 1.5; // plinth margin around the grid, in cells
const AXIS = 1.08; // height axis length, as a multiple of full relief
const TICK = 5; // tick length, px
const FRONT_SHARE = 0.68; // share of rows, from the front, drawn bright
const DEFAULT_RELIEF = 0.4; // full height as a share of the plot height

export type TerrainRowRole = 'front' | 'back' | 'scan';

export interface TerrainMarker {
  row: number;
  col: number;
  style: ScanMarkerStyle;
  value: number;
  label: string;
}

/** A validated dataset: heights scaled to 0..1 plus everything needed to draw it. */
export interface Terrain {
  module: 'terrain';
  version: number;
  name: string;
  rows: number;
  cols: number;
  raw: number[][];
  heights: number[][];
  domain: [number, number];
  scanRow: number | null;
  relief: number;
  decimals: number;
  labelScale: number;
  markers: TerrainMarker[];
  options: { wallDots: boolean; plinthTicks: boolean; zAxis: boolean };
  /** Axis names from "axes", or null: without them the module draws exactly as Terrain Scan 2.0. */
  axes: ScanAxes | null;
}

export interface TerrainRowLine {
  row: number;
  depth: number;
  tier: 'front' | 'back';
  role: TerrainRowRole;
  glow: ScanGlow | null;
  ridge: ScanPoint[];
  polygon: ScanPoint[];
}

export interface TerrainPlacedMarker extends TerrainMarker {
  x: number;
  y: number;
}

/** A terrain fitted into a box, in px. */
export interface TerrainGeometry {
  module: 'terrain';
  width: number;
  height: number;
  rows: number;
  cols: number;
  dx: number;
  sx: number;
  sy: number;
  zPx: number;
  origin: ScanPoint;
  rowLines: TerrainRowLine[];
  wallDots: ScanPoint[];
  zAxis: { line: ScanPoint[]; ticks: ScanPoint[][] } | null;
  plinth: ScanPoint[];
  plinthTicks: ScanPoint[][];
  markers: TerrainPlacedMarker[];
  /** Axis names and height values; none without "axes". */
  texts: ScanText[];
}

/* ------------------------------------------------------------------ data */

/** A generated grid's rows and columns (default 22 by 41), checked against the limits. */
const sourceSize = (s: JsonObject): [number, number] => [intIn(s.rows ?? 22, TERRAIN_LIMITS.minRows, TERRAIN_LIMITS.maxRows, 'source.rows'), intIn(s.cols ?? 41, TERRAIN_LIMITS.minCols, TERRAIN_LIMITS.maxCols, 'source.cols')];

/** Sum of soft peaks on a rows x cols grid. x and y run 0..1; y = 0 is the back row. */
export function heightsFromPeaks(source: unknown = {}): number[][] {
  const s: JsonObject = isObject(source) ? source : {};
  const [rows, cols] = sourceSize(s);
  const peaks = s.peaks ?? [];
  if (!isList(peaks)) fail('source.peaks must be a list.');
  const list = peaks.map((p, k) => {
    const peak: JsonObject = isObject(p) ? p : {};
    const x = peak.x;
    const y = peak.y;
    if (!isNum(x) || !isNum(y)) fail(`Peak ${k + 1} needs numeric x and y between 0 and 1.`);
    return { x, y, height: num(peak.height, 1), sx: positive(peak.spreadX, 0.02), sy: positive(peak.spreadY, 0.04) };
  });
  const amp = num(s.ripple, 0);
  const ph = num(s.phase, 0);
  const out: number[][] = [];
  for (let t = 0; t < rows; t++) {
    const y = t / (rows - 1);
    const v = 1 - y;
    const line: number[] = [];
    for (let i = 0; i < cols; i++) {
      const u = i / (cols - 1);
      let h = 0;
      for (const p of list) h += p.height * Math.exp(-(((u - p.x) ** 2) / p.sx + ((y - p.y) ** 2) / p.sy));
      if (amp) h += amp * (Math.sin(u * 23 + v * 7 + ph) + Math.sin(u * 11 - v * 13 + ph * 1.7));
      line.push(Math.max(0, h));
    }
    out.push(line);
  }
  return out;
}

const smoothstep = (t: number): number => t * t * (3 - 2 * t);

/**
 * Fractal value noise on a rows x cols grid: rolling hills, or sharp ranges with
 * ridged: true. scale is the size of the largest features as a share of the width;
 * falloff (0 to 0.5) fades the land to nothing over that share of each edge, so the
 * terrain ends in a shore instead of a cut. The same seed always gives the same terrain.
 */
export function heightsFromNoise(source: unknown = {}): number[][] {
  const s: JsonObject = isObject(source) ? source : {};
  const [rows, cols] = sourceSize(s);
  const seed = intIn(s.seed ?? 1, 0, 2147483647, 'source.seed');
  const scale = clamp(numberField(s.scale, 0.3, 'source.scale'), 0.02, 1);
  const octaves = intIn(s.octaves ?? 4, 1, 6, 'source.octaves');
  const falloff = clamp(numberField(s.falloff, 0, 'source.falloff'), 0, 0.5);
  const ridged = s.ridged === true;
  const edge = (t: number): number => (falloff > 0 ? smoothstep(Math.min(1, Math.min(t, 1 - t) / falloff)) : 1);
  const rand = mulberry32(seed);
  const out = Array.from({ length: rows }, () => new Array<number>(cols).fill(0));
  let amp = 1;
  for (let o = 0; o < octaves; o++) {
    const spacing = Math.max(0.75, (scale * (cols - 1)) / 2 ** o);
    const gw = Math.ceil((cols - 1) / spacing) + 2;
    const gh = Math.ceil((rows - 1) / spacing) + 2;
    const lattice = Array.from({ length: gw * gh }, () => rand());
    const at = (gx: number, gy: number): number => lattice[gy * gw + gx];
    for (let t = 0; t < rows; t++) {
      const fy = t / spacing;
      const y0 = Math.floor(fy);
      const ty = smoothstep(fy - y0);
      for (let i = 0; i < cols; i++) {
        const fx = i / spacing;
        const x0 = Math.floor(fx);
        const tx = smoothstep(fx - x0);
        const top = at(x0, y0) + (at(x0 + 1, y0) - at(x0, y0)) * tx;
        const bottom = at(x0, y0 + 1) + (at(x0 + 1, y0 + 1) - at(x0, y0 + 1)) * tx;
        const n = top + (bottom - top) * ty;
        out[t][i] += amp * (ridged ? (1 - Math.abs(2 * n - 1)) ** 2 : n);
      }
    }
    amp *= 0.5;
  }
  return out.map((row, t) => row.map((v, i) => v * edge(t / (rows - 1)) * edge(i / (cols - 1))));
}

/** Rows of numbers from CSV, TSV or space-separated text. A non-numeric first line is a header. */
export function heightsFromCSV(text: unknown): number[][] {
  if (typeof text !== 'string' || !text.trim()) fail('The CSV text is empty.');
  const lines = text
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l !== '' && !l.startsWith('#'));
  let rows = lines.map(line => line.split(/[,;\t]|\s+/).map(c => c.trim()).filter(c => c !== ''));
  if (rows.length > 0 && rows[0].some(c => !Number.isFinite(Number(c)))) rows = rows.slice(1);
  return rows.map((cells, r) =>
    cells.map((cell, c) => {
      const n = Number(cell);
      if (!Number.isFinite(n)) fail(`CSV row ${r + 1}, column ${c + 1} is not a number ("${cell.slice(0, 12)}").`);
      return n;
    }),
  );
}

function resolveHeights(input: JsonObject): unknown {
  if (input.heights !== undefined) return input.heights;
  const s = input.source;
  if (!isObject(s)) fail('Add "heights" (a list of rows of numbers) or a "source".');
  if (s.type === 'peaks') return heightsFromPeaks(s);
  if (s.type === 'noise') return heightsFromNoise(s);
  if (s.type === 'csv') return heightsFromCSV(s.text);
  return fail(`Unknown source type "${String(s.type)}". Use "peaks", "noise" or "csv".`);
}

/** Local maxima, highest first, at least minSeparation cells apart. */
export function findPeaks(heights: number[][], count = 2, minSeparation: number | null = null): { row: number; col: number }[] {
  const R = heights.length;
  const C = heights[0].length;
  const sep = minSeparation ?? Math.max(2, Math.round(Math.min(R, C) / 5));
  const cands: { row: number; col: number; h: number }[] = [];
  for (let r = 0; r < R; r++) {
    for (let c = 0; c < C; c++) {
      const h = heights[r][c];
      if (h <= 0.05) continue;
      // A peak has no higher neighbour; cells beyond the edge read as undefined, never higher.
      let top = true;
      for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) if ((heights[r + dr] || [])[c + dc] > h) top = false;
      if (top) cands.push({ row: r, col: c, h });
    }
  }
  cands.sort((a, b) => b.h - a.h || a.row - b.row || a.col - b.col);
  const picked: typeof cands = [];
  for (const cand of cands) {
    if (picked.length >= count) break;
    if (picked.every(p => Math.max(Math.abs(p.row - cand.row), Math.abs(p.col - cand.col)) >= sep)) picked.push(cand);
  }
  return picked.map(({ row, col }) => ({ row, col }));
}

interface GridMarkerSpec {
  row: number;
  col: number;
  template: string;
  style: ScanMarkerStyle;
}

/**
 * Markers on a grid of values: a list of { row, col, label, style }, or { auto: n, label }
 * for the n highest separate peaks. Labels fill {letter}, {value}, {row}, {col}, and
 * {rowName} and {colName}: the row and column names when given, else 03 and D.
 */
export function resolveGridMarkers(spec: unknown, raw: number[][], heights: number[][], fmt: { decimals: number; scale: number }, fallbackLabel: string, rowNames: string[] | null = null, colNames: string[] | null = null): TerrainMarker[] {
  if (spec == null || spec === false) return [];
  let list: GridMarkerSpec[];
  if (isList(spec)) {
    if (spec.length > TERRAIN_LIMITS.maxMarkers) fail(`Use at most ${TERRAIN_LIMITS.maxMarkers} markers.`);
    list = spec.map((m, k): GridMarkerSpec => {
      if (!isObject(m)) fail(`Marker ${k + 1} must be an object with row and col.`);
      const row = intIn(m.row, 0, raw.length - 1, `Marker ${k + 1} row`);
      const col = intIn(m.col, 0, raw[0].length - 1, `Marker ${k + 1} col`);
      const style = m.style === 'solid' || m.style === 'outline' ? m.style : k === 0 ? 'solid' : 'outline';
      return { row, col, template: labelTemplate(m.label, fallbackLabel), style };
    });
  } else if (isObject(spec) && spec.auto !== undefined) {
    const n = intIn(spec.auto, 0, TERRAIN_LIMITS.maxMarkers, 'markers.auto');
    const template = labelTemplate(spec.label, fallbackLabel);
    list = findPeaks(heights, n).map((p, k): GridMarkerSpec => ({ ...p, template, style: k === 0 ? 'solid' : 'outline' }));
  } else {
    fail('"markers" must be a list of { "row", "col", "label" } or { "auto": count }.');
  }
  return list.map((m, k) => {
    const value = raw[m.row][m.col] * fmt.scale;
    const row = pad2(m.row);
    const col = pad2(m.col);
    const fields = { letter: String.fromCharCode(65 + k), value: value.toFixed(fmt.decimals), row, col, rowName: rowNames ? rowNames[m.row] : row, colName: colNames ? colNames[m.col] : m.col < 26 ? String.fromCharCode(65 + m.col) : col };
    return { row: m.row, col: m.col, style: m.style, value, label: fillLabel(m.template, fields) };
  });
}

/** Read and check a height grid; returns the raw rows and the domain. */
export function readGrid(input: JsonObject): { grid: number[][]; domain: [number, number] } {
  const raw = resolveHeights(input);
  const { minRows, maxRows, minCols, maxCols } = TERRAIN_LIMITS;
  if (!isList(raw)) fail('"heights" must be a list of rows.');
  if (raw.length < minRows || raw.length > maxRows) fail(`Use between ${minRows} and ${maxRows} rows (got ${raw.length}).`);
  const first = raw[0];
  const cols = isList(first) ? first.length : 0;
  if (cols < minCols || cols > maxCols) fail(`Use between ${minCols} and ${maxCols} values per row (got ${cols}).`);
  let lo = Infinity;
  let hi = -Infinity;
  const grid = raw.map((row, r) => {
    if (!isList(row) || row.length !== cols) fail(`Row ${r + 1} has ${isList(row) ? row.length : 0} values; expected ${cols}.`);
    return row.map((v, c) => {
      if (!isNum(v)) fail(`Row ${r + 1}, column ${c + 1} is not a number.`);
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
      return v;
    });
  });
  if (input.domain !== undefined) {
    const d = input.domain;
    const [a, b] = isList(d) && d.length === 2 ? d : [];
    if (!isNum(a) || !isNum(b)) fail('"domain" must be [min, max].');
    if (!(b > a)) fail('"domain" max must be greater than min.');
    lo = a;
    hi = b;
  } else if (!(hi > lo)) {
    hi = lo + 1; // flat data draws as a flat field
  }
  return { grid, domain: [lo, hi] };
}

/** Scale values into 0..1 across the domain, clamping anything outside it. */
export const scaleGrid = (grid: number[][], [lo, hi]: [number, number]): number[][] => grid.map(row => row.map(v => clamp((v - lo) / (hi - lo), 0, 1)));

/**
 * Validate a dataset and resolve it into a terrain: heights scaled to 0..1,
 * markers placed and labelled, options filled in. Throws ScanError with a
 * readable message on bad input.
 */
export function normalizeTerrain(input: unknown): Terrain {
  if (!isObject(input)) fail('Terrain data must be an object, for example { "heights": [[0, 1], [1, 0]] }.');
  const { grid, domain } = readGrid(input);
  const heights = scaleGrid(grid, domain);
  const scanIn = input.scanRow;
  const scanRow = scanIn == null ? null : intIn(scanIn, 0, grid.length - 1, '"scanRow"');
  const decimals = input.decimals === undefined ? 1 : intIn(input.decimals, 0, 4, '"decimals"');
  const scale = numberField(input.labelScale, 1, '"labelScale"');
  const relief = clamp(numberField(input.relief, DEFAULT_RELIEF, '"relief"'), 0.1, 0.8);
  const opts: JsonObject = isObject(input.options) ? input.options : {};
  return {
    module: 'terrain',
    version: SCAN_SCHEMA_VERSION,
    name: readName(input.name, 'Terrain scan'),
    rows: grid.length,
    cols: grid[0].length,
    raw: grid,
    heights,
    domain,
    scanRow,
    relief,
    decimals,
    labelScale: scale,
    markers: resolveGridMarkers(input.markers, grid, heights, { decimals, scale }, 'PK-{letter} {value}'),
    options: { wallDots: opts.wallDots !== false, plinthTicks: opts.plinthTicks !== false, zAxis: opts.zAxis !== false },
    axes: readAxes(input.axes),
  };
}

/** Blend two height grids of the same size. t runs 0..1. */
export function lerpHeights(a: number[][], b: number[][], t: number): number[][] {
  if (a.length !== b.length || a[0].length !== b[0].length) fail('Heights to blend must have the same rows and columns.');
  const k = clamp(t, 0, 1);
  return a.map((row, r) => row.map((v, c) => v + (b[r][c] - v) * k));
}

/* -------------------------------------------------------------- geometry */

export interface TerrainLayoutOptions {
  width: number;
  height: number;
  padding?: number;
  /** Animated heights, same rows and columns as the terrain. */
  heights?: number[][];
}

/**
 * Fit a terrain into a width x height box. Pass `heights` to draw animated
 * values (same rows and columns as the terrain).
 * Returns everything in px, rows ordered back to front for painting.
 */
export function layoutTerrain(terrain: Terrain, { width, height, padding = 8, heights = terrain.heights }: TerrainLayoutOptions): TerrainGeometry {
  if (!isNum(width) || !isNum(height) || width <= 0 || height <= 0) fail('Layout needs a positive width and height.');
  const R = terrain.rows;
  const C = terrain.cols;
  const m = MARGIN;
  const availW = Math.max(1, width - 2 * padding);
  const availH = Math.max(1, height - 2 * padding);
  const zPx = terrain.relief * availH;
  const unitsW = C - 1 + 2 * m + (R - 1 + 2 * m) * ISO_SKEW.x;
  const unitsH = (R - 1 + 2 * m) * ISO_SKEW.y;
  // Axis names keep 14 px over the height axis for its name and 12 px under the plinth for the x name.
  const ax = terrain.axes;
  const zOn = terrain.options.zAxis;
  const head = ax && ax.z && zOn ? 14 : 0;
  const low = ax && ax.x ? 12 : 0;
  // Fit the grid below `headroom` px kept free at the top.
  const fit = (headroom: number): { dx: number; top: number } => {
    const dx = Math.max(0.25, Math.min(availW / unitsW, (availH - low - headroom - AXIS * zPx - TICK) / unitsH));
    const usedH = unitsH * dx + AXIS * zPx + TICK;
    return { dx, top: padding + headroom + Math.max(0, (availH - low - headroom - usedH) / 2) };
  };
  // Keep room for a flag only when one on the tallest back-row peak would leave the top
  // edge. This depends on the box and grid, never the heights, so animation cannot shift it.
  const needTop = SCAN_MARKER.tagHeight + SCAN_MARKER.minPole + 2;
  const peakTop = (f: { dx: number; top: number }): number => f.top + m * ISO_SKEW.y * f.dx + (AXIS - 1) * zPx;
  let box = fit(head);
  if (terrain.markers.length > 0 && peakTop(box) < needTop) {
    let lo = head;
    let hi = availH * 0.4;
    for (let k = 0; k < 24; k++) {
      const mid = (lo + hi) / 2;
      if (peakTop(fit(mid)) < needTop) lo = mid;
      else hi = mid;
    }
    box = fit(hi);
  }
  const { dx, top } = box;
  const sx = ISO_SKEW.x * dx;
  const sy = ISO_SKEW.y * dx;
  const usedW = unitsW * dx;
  const left = padding + (availW - usedW) / 2;
  const x0 = left + m * dx + m * sx;
  const y0 = top + (R - 1 + m) * sy + AXIS * zPx;
  const P = (i: number, j: number, h = 0): ScanPoint => [x0 + i * dx + j * sx, y0 - j * sy - h * zPx];

  const frontCut = Math.round(R * FRONT_SHARE);
  const rowLines: TerrainRowLine[] = [];
  for (let t = 0; t < R; t++) {
    const j = R - 1 - t;
    const ridge = heights[t].map((h, i) => P(i, j, h));
    // tier is the row's brightness band; role adds the data's fixed scan row on top of it.
    const tier = j < frontCut ? 'front' : 'back';
    const role = t === terrain.scanRow ? 'scan' : tier;
    const glow = role === 'scan' ? 'line' : tier === 'front' && j % 2 === 0 ? 'soft' : null;
    rowLines.push({ row: t, depth: j, tier, role, glow, ridge, polygon: [P(0, j), ...ridge, P(C - 1, j)] });
  }

  const colStep = Math.max(1, Math.round((C - 1) / 10));
  const rowStep = Math.max(1, Math.round((R - 1) / 7));
  const levels = [1, 2, 3, 4, 5, 6].map(k => (k / 6) * zPx);
  const back = R - 1 + m;
  const side = -m;
  const right = C - 1 + m;
  const wallDots: ScanPoint[] = [];
  if (terrain.options.wallDots) {
    for (let i = 0; i <= C - 1; i += colStep) {
      const [x, y] = P(i, back);
      for (const z of levels) wallDots.push([x, y - z]);
    }
    for (let j = 0; j <= R - 1; j += rowStep) {
      const [x, y] = P(side, j);
      for (const z of levels) wallDots.push([x, y - z]);
    }
  }
  const D = P(side, back);
  const zAxis: TerrainGeometry['zAxis'] = terrain.options.zAxis
    ? { line: [D, [D[0], D[1] - AXIS * zPx]], ticks: levels.map((z): ScanPoint[] => [[D[0] - 4, D[1] - z], [D[0], D[1] - z]]) }
    : null;
  const plinth = [P(side, side), P(right, side), P(right, back), D];
  const plinthTicks: ScanPoint[][] = [];
  if (terrain.options.plinthTicks) {
    for (let i = 0; i <= C - 1; i += colStep) {
      const p = P(i, side);
      plinthTicks.push([p, [p[0], p[1] + TICK]]);
    }
    for (let j = 0; j <= R - 1; j += rowStep) {
      const p = P(right, j);
      plinthTicks.push([p, [p[0] + TICK, p[1]]]);
    }
  }
  const markers = terrain.markers.map((mk): TerrainPlacedMarker => {
    const [x, y] = P(mk.col, R - 1 - mk.row, heights[mk.row][mk.col]);
    return { ...mk, x, y };
  });
  // Axis names: x under the front edge, y beside the right edge, z over the height axis with
  // its top, middle and foot values. Each is left out where it would leave the box or touch another.
  const texts: ScanText[] = [];
  // Centred names slide sideways to fit the width; the others fit where they are or are left out.
  const put = (name: string, x: number, y: number, text: string, align: ScanText['align']): boolean =>
    addText(texts, { name, x: align === 'center' ? clamp(x, 2 + 4 * text.length, width - 2 - 4 * text.length) : x, y, text, align, ink: 'label' }, width, height);
  if (ax) {
    const fmt = (v: number): string => compactValue(v * terrain.labelScale, terrain.decimals);
    const [lo, hi] = terrain.domain;
    const [fl, fr, br] = plinth;
    const xLine = fl[1] + TICK + 8;
    const yName = ax.y;
    if (ax.x) put('axis-x', (fl[0] + fr[0]) / 2, xLine, ax.x, 'center');
    // Along the right edge from its middle toward the front, else right-aligned on the x line.
    if (yName && ![0.5, 0.4, 0.3, 0.2, 0.1, 0].some(u => put('axis-y', fr[0] + (br[0] - fr[0]) * u + 12, fr[1] + (br[1] - fr[1]) * u, yName, 'left'))) put('axis-y', width - 2, xLine, yName, 'right');
    if (zAxis) {
      if (ax.z) put('axis-z', D[0], D[1] - AXIS * zPx - 10, ax.z, 'center');
      const vals = [hi, (lo + hi) / 2, lo].map(fmt);
      const right = D[0] - 7 - Math.max(...vals.map(s => s.length)) * SCAN_MARKER.glyph >= 2;
      let last = Infinity;
      ['z-max', 'z-mid', 'z-min'].forEach((name, k) => {
        const y = D[1] - ((2 - k) / 2) * zPx;
        if (Math.abs(y - last) >= 10 && put(name, right ? D[0] - 7 : D[0] + 4, y, vals[k], right ? 'right' : 'left')) last = y;
      });
    }
  }
  const dots = dotsClear(wallDots, texts.map(t => textBox(t)));
  return { module: 'terrain', width, height, rows: R, cols: C, dx, sx, sy, zPx, origin: [x0, y0], rowLines, wallDots: dots, zAxis, plinth, plinthTicks, markers, texts };
}

/** Drawing layers in paint order: wall dots, height axis, plinth and its ticks, then rows back to front. */
export function terrainArt(geo: TerrainGeometry): ScanArt {
  const layers: ScanLayer[] = [];
  if (geo.wallDots.length > 0) layers.push({ name: 'wall-dots', d: dotData(geo.wallDots), fill: 'dots' });
  if (geo.zAxis) layers.push({ name: 'z-axis', d: segData([geo.zAxis.line, ...geo.zAxis.ticks]), stroke: 'axis', width: 1 });
  layers.push({ name: 'plinth', d: pathData(geo.plinth, true), stroke: 'plinth', width: 1.5 });
  if (geo.plinthTicks.length > 0) layers.push({ name: 'plinth-ticks', d: segData(geo.plinthTicks), stroke: 'plinth', width: 1 });
  for (const row of geo.rowLines) {
    layers.push({ name: `row-${pad2(row.row)}`, d: pathData(row.polygon, true), fill: 'rowFill', stroke: row.role, width: row.role === 'scan' ? 2 : 1.5, glow: row.glow, join: 'round', item: row.row });
  }
  return { width: geo.width, height: geo.height, layers, texts: geo.texts, markers: geo.markers };
}
