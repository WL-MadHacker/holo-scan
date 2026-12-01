/**
 * Bar Grid module: a grid of values as isometric bars, like a city block.
 *
 * Same data as Terrain Scan, plus "bars": { "rows", "cols", "aggregate" } to group a
 * large grid into fewer bars, by "mean" (the default) or "max". Without it, grids up
 * to 12 rows by 16 columns get one bar per value. scanRow and markers count bars.
 * Bar tops are shaded by value in 1-bit dither: empty, 25 percent, 50 percent, solid.
 *
 * Bars stand on half their cell, so the bars in one row never overlap: each row can
 * be drawn as a few layers, back row first, and the rows in front hide what they should.
 *
 * "rowLabels" (one per bar row, from the back) and "colLabels" (one per bar column) name the
 * bars in place of the row numbers and column letters; with "axes", a rail beside the height
 * axis reads the top shading in data units.
 */
import { SCAN_MARKER, ISO_SKEW, fail, clamp, isNum, isObject, isList, intIn, readName, pad2, pathData, segData, polyData, dotData, drawable, foldName, shortName, addText, textBox, dotsClear, compactScale } from './scan-core.ts';
import type { JsonObject, ScanArt, ScanFill, ScanLayer, ScanPoint, ScanText } from './scan-core.ts';
import { normalizeTerrain, resolveGridMarkers, scaleGrid } from './terrain.ts';
import type { Terrain, TerrainMarker, TerrainRowRole } from './terrain.ts';

export const BAR_LIMITS = Object.freeze({ maxRows: 24, maxCols: 24, defaultRows: 12, defaultCols: 16 });

const BAR_MARGIN = 0.6; // plinth margin around the bars, in cells
const BAR_AXIS = 1.08; // height axis length, as a multiple of full relief
const BAR_TICK = 5; // tick length, px
const BAR_FRONT_SHARE = 0.6; // share of rows, from the front, drawn bright
const BAR_SHARE = 0.5; // share of a cell each bar stands on, in both directions

export type BarShade = 'rowFill' | 'dither25' | 'dither50' | 'front';

export interface BarGrid extends Omit<Terrain, 'module'> {
  module: 'bars';
  aggregate: 'mean' | 'max';
  /** Size of the data grid before grouping. */
  sourceRows: number;
  sourceCols: number;
  /** Names of the bar rows (from the back) and columns, folded and cut to 12 characters, or null. */
  rowLabels: string[] | null;
  colLabels: string[] | null;
}

export interface BarBox {
  row: number;
  col: number;
  depth: number;
  value: number;
  tier: 'front' | 'back';
  role: TerrainRowRole;
  shade: BarShade;
  /** Outline of the whole bar, painted with the occluding fill. */
  silhouette: ScanPoint[];
  /** Inner edges: top front, front right and top right. */
  edges: ScanPoint[][];
  top: ScanPoint[];
}

export interface BarPlacedMarker extends TerrainMarker {
  x: number;
  y: number;
}

/** A bar grid fitted into a box, in px. Bars are in paint order: back row first, left to right. */
export interface BarGeometry {
  module: 'bars';
  width: number;
  height: number;
  rows: number;
  cols: number;
  dx: number;
  sx: number;
  sy: number;
  zPx: number;
  bars: BarBox[];
  plinth: ScanPoint[];
  plinthTicks: ScanPoint[][];
  wallDots: ScanPoint[];
  zAxis: { line: ScanPoint[]; ticks: ScanPoint[][] } | null;
  /** The height rail's 25 percent, 50 percent and solid quarters, with axes; else null. */
  zKey: ScanPoint[][] | null;
  /** Dotted leaders from the column ticks down to a staircase of column names. */
  leaders: ScanPoint[][];
  texts: ScanText[];
  markers: BarPlacedMarker[];
}

/** Group a grid into rows x cols blocks by mean or max. */
function groupGrid(grid: number[][], rows: number, cols: number, aggregate: 'mean' | 'max'): number[][] {
  const R = grid.length;
  const C = grid[0].length;
  const out: number[][] = [];
  for (let r = 0; r < rows; r++) {
    const rowFrom = Math.floor((r * R) / rows);
    const rowTo = Math.max(rowFrom + 1, Math.floor(((r + 1) * R) / rows));
    const line: number[] = [];
    for (let c = 0; c < cols; c++) {
      const colFrom = Math.floor((c * C) / cols);
      const colTo = Math.max(colFrom + 1, Math.floor(((c + 1) * C) / cols));
      let sum = 0;
      let n = 0;
      let max = -Infinity;
      for (let a = rowFrom; a < rowTo; a++) {
        for (let b = colFrom; b < colTo; b++) {
          sum += grid[a][b];
          n += 1;
          max = Math.max(max, grid[a][b]);
        }
      }
      line.push(aggregate === 'max' ? max : sum / n);
    }
    out.push(line);
  }
  return out;
}

/** Validate bar data: Terrain Scan's checks on the grid, then grouping, scan row and markers on the bars. */
export function normalizeBars(input: unknown): BarGrid {
  if (!isObject(input)) fail('Bar Grid data must be an object, for example { "heights": [[0, 1], [1, 0]] }.');
  const { markers, scanRow, ...rest } = input;
  const base = normalizeTerrain(rest);
  if (input.bars !== undefined && !isObject(input.bars)) fail('"bars" must be an object like { "rows": 8, "cols": 12 }.');
  const spec: JsonObject = isObject(input.bars) ? input.bars : {};
  const rows = spec.rows === undefined ? Math.min(base.rows, BAR_LIMITS.defaultRows) : intIn(spec.rows, 1, Math.min(base.rows, BAR_LIMITS.maxRows), 'bars.rows');
  const cols = spec.cols === undefined ? Math.min(base.cols, BAR_LIMITS.defaultCols) : intIn(spec.cols, 1, Math.min(base.cols, BAR_LIMITS.maxCols), 'bars.cols');
  const agg = spec.aggregate;
  const aggregate = agg === undefined || agg === 'mean' ? 'mean' : agg === 'max' ? 'max' : fail('bars.aggregate must be "mean" or "max".');
  const raw = groupGrid(base.raw, rows, cols, aggregate);
  const heights = scaleGrid(raw, base.domain);
  // One name per bar row or column, counted after grouping; an empty name keeps its number or letter.
  const names = (key: 'rowLabels' | 'colLabels', n: number, unit: string): string[] | null => {
    const v = input[key];
    if (v == null) return null;
    if (!isList(v) || v.length !== n) fail(`"${key}" has ${isList(v) ? v.length : 0} names; the grid has ${n} bar ${unit}s.`);
    return v.map((s, k) => (typeof s === 'string' ? shortName(foldName(s), 12) || (unit === 'row' ? pad2(k) : String.fromCharCode(65 + k)) : fail(`${key} entry ${k + 1} must be text.`)));
  };
  const rowLabels = names('rowLabels', rows, 'row');
  const colLabels = names('colLabels', cols, 'column');
  return {
    ...base,
    module: 'bars',
    name: readName(input.name, 'Bar grid'),
    rows,
    cols,
    raw,
    heights,
    scanRow: scanRow == null ? null : intIn(scanRow, 0, rows - 1, '"scanRow"'),
    markers: resolveGridMarkers(markers, raw, heights, { decimals: base.decimals, scale: base.labelScale }, '{letter} {value}', rowLabels, colLabels),
    aggregate,
    sourceRows: base.rows,
    sourceCols: base.cols,
    rowLabels,
    colLabels,
  };
}

const shadeFor = (v: number): BarShade => (v >= 0.75 ? 'front' : v >= 0.5 ? 'dither50' : v >= 0.25 ? 'dither25' : 'rowFill');

export interface BarLayoutOptions {
  width: number;
  height: number;
  padding?: number;
  /** Animated heights, same rows and columns as the bars. */
  heights?: number[][];
}

/**
 * Fit a bar grid into a width x height box, with column letters in front and row numbers on the
 * right, or the row and column names. Column names go under their columns when each fits its
 * pitch; else, for up to 6 columns, down a staircase of lines with dotted leaders; else the
 * letters stay and a key in the top left corner names them.
 */
export function layoutBars(grid: BarGrid, { width, height, padding = 8, heights = grid.heights }: BarLayoutOptions): BarGeometry {
  if (!isNum(width) || !isNum(height) || width <= 0 || height <= 0) fail('Layout needs a positive width and height.');
  const R = grid.rows;
  const C = grid.cols;
  const m = BAR_MARGIN;
  const G = SCAN_MARKER.glyph;
  const ax = grid.axes;
  // Row names, or null; column names, or none.
  const rn = grid.rowLabels;
  const cn = grid.colLabels ?? [];
  const [lo, hi] = grid.domain;
  // With axes, a rail beside the height axis: values at its five quarter ticks.
  const rail = ax !== null && grid.options.zAxis;
  // Quarter steps of 10 or more read as whole numbers (958, not 957.5); 10,000 and up on one K/M/B scale.
  const railValues = rail ? [0, 1, 2, 3, 4].map(q => (lo + (q / 4) * (hi - lo)) * grid.labelScale) : [];
  const railTop = railValues.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  const railStep = railValues.length > 1 ? Math.abs(railValues[1] - railValues[0]) : 0;
  const zText: string[] = railTop < 1e4 && railStep >= 10 ? railValues.map(v => v.toFixed(0)) : compactScale(railValues, grid.decimals);
  const head = ax && ax.z && rail ? 14 : 0;
  const labelW = BAR_TICK + 3 + G * (rn ? Math.max(...rn.map(s => s.length)) : 2);
  const unitsW = C + 2 * m + (R + 2 * m) * ISO_SKEW.x;
  const unitsH = (R + 2 * m) * ISO_SKEW.y;
  // Room for a flag on the tallest back bar, from the box alone so animation cannot shift it.
  const needTop = SCAN_MARKER.tagHeight + SCAN_MARKER.minPole + 2;
  const zWide = G * Math.max(...zText.map(s => s.length));
  // The plot's scale and place for `low` px more at the bottom and `lx` px more on the left. Rail
  // values that would start left of 2 px lay it out once more, with twice the shortfall on the left
  // (centring moves the plot half as far as the reserve grows).
  const place = (low: number, lx = 0): { dx: number; top: number; left: number; zPx: number } => {
    const availW = Math.max(1, width - 2 * padding - labelW - lx);
    const availH = Math.max(1, height - 2 * padding - (BAR_TICK + 4 + G) - low);
    const zPx = grid.relief * availH;
    const fit = (headroom: number): { dx: number; top: number } => {
      const dx = Math.max(0.25, Math.min(availW / unitsW, (availH - headroom - BAR_AXIS * zPx) / unitsH));
      const usedH = unitsH * dx + BAR_AXIS * zPx;
      return { dx, top: padding + headroom + Math.max(0, (availH - headroom - usedH) / 2) };
    };
    const barTop = (f: { dx: number; top: number }): number => f.top + (m + 0.25) * ISO_SKEW.y * f.dx + (BAR_AXIS - 1) * zPx;
    let box = fit(head);
    if (grid.markers.length > 0 && barTop(box) < needTop) {
      let a = head;
      let b = availH * 0.4;
      for (let k = 0; k < 24; k++) {
        const mid = (a + b) / 2;
        if (barTop(fit(mid)) < needTop) a = mid;
        else b = mid;
      }
      box = fit(b);
    }
    const left = padding + lx + (availW - unitsW * box.dx) / 2;
    const need = 17 + zWide - left - (R + 2 * m) * ISO_SKEW.x * box.dx;
    return !lx && need > 0 ? place(low, 2 * need) : { ...box, left, zPx };
  };
  const low = ax && ax.x ? 12 : 0;
  const plain = place(low);
  const st = place(low + 10 * (C - 1));
  // 0: letters, 1: names under their columns, 2: a staircase of names, 3: letters and a key.
  const mode = !cn.length ? 0 : cn.every(s => G * s.length + 4 <= plain.dx) ? 1 : C <= 6 && cn.every((s, i) => st.left + (m + i + 0.5) * st.dx + 3 + G * s.length <= width - 2) ? 2 : 3;
  const { dx, top, left, zPx } = mode === 2 ? st : plain;
  const sx = ISO_SKEW.x * dx;
  const sy = ISO_SKEW.y * dx;
  const x0 = left + m * dx + m * sx;
  const y0 = top + (R + m) * sy + BAR_AXIS * zPx;
  const P = (x: number, j: number, h = 0): ScanPoint => [x0 + x * dx + j * sx, y0 - j * sy - h * zPx];

  const g = (1 - BAR_SHARE) / 2;
  const frontCut = Math.round(R * BAR_FRONT_SHARE);
  const bars: BarBox[] = [];
  for (let t = 0; t < R; t++) {
    const j = R - 1 - t;
    const tier = j < frontCut ? 'front' : 'back';
    const role = t === grid.scanRow ? 'scan' : tier;
    for (let i = 0; i < C; i++) {
      const h = clamp(heights[t][i], 0, 1);
      const xa = i + g;
      const xb = i + 1 - g;
      const ja = j + g;
      const jb = j + 1 - g;
      const A = P(xa, ja);
      const B = P(xb, ja);
      const Cc = P(xb, jb);
      const D = P(xb, jb, h);
      const E = P(xa, jb, h);
      const F = P(xa, ja, h);
      const Gt = P(xb, ja, h);
      bars.push({ row: t, col: i, depth: j, value: h, tier, role, shade: shadeFor(h), silhouette: [A, B, Cc, D, E, F], edges: [[F, Gt], [Gt, B], [Gt, D]], top: [F, Gt, D, E] });
    }
  }

  const colStep = mode === 1 || mode === 2 ? 1 : Math.max(1, Math.ceil((G + 4) / dx));
  const rowStep = Math.max(1, Math.ceil((G + 2) / sy));
  const levels = [1, 2, 3, 4, 5, 6].map(k => (k / 6) * zPx);
  const plinth = [P(-m, -m), P(C + m, -m), P(C + m, R + m), P(-m, R + m)];
  const plinthTicks: ScanPoint[][] = [];
  const wallDots: ScanPoint[] = [];
  const texts: ScanText[] = [];
  const leaders: ScanPoint[][] = [];
  const put = (name: string, x: number, y: number, text: string, align: ScanText['align'] = 'left'): boolean => addText(texts, { name, x, y, text, align, ink: 'label' }, width, height);
  const line0 = plinth[0][1] + BAR_TICK + 4 + G / 2;
  for (let i = 0; i < C; i += colStep) {
    const p = P(i + 0.5, -m);
    const letter = String.fromCharCode(65 + i);
    if (grid.options.plinthTicks) plinthTicks.push([p, [p[0], p[1] + BAR_TICK]]);
    // The staircase puts the rightmost column on the first line, so no leader crosses a name.
    const y = line0 + (mode === 2 ? 10 * (C - 1 - i) : 0);
    if (mode === 2) leaders.push([[p[0], p[1] + BAR_TICK + 2], [p[0], y]]);
    texts.push({ name: `col-${letter}`, x: p[0] + (mode === 2 ? 3 : 0), y, text: mode === 1 || mode === 2 ? cn[i] : letter, align: mode === 2 ? 'left' : 'center', ink: 'label' });
    if (grid.options.wallDots) {
      const [x, wy] = P(i + 0.5, R + m);
      for (const z of levels) wallDots.push([x, wy - z]);
    }
  }
  // Row names: every row 9 px apart or more, else every second; the scan row always, in scan ink.
  const s = grid.scanRow;
  const step = Math.ceil(9 / sy);
  for (let t = 0; t < R; t++) {
    const [x, y] = P(C + m, R - 1 - t + 0.5);
    if (rn ? t === s || (t % step === 0 && (s === null || Math.abs(t - s) * sy >= 9)) : t % rowStep === 0) {
      texts.push({ name: `row-${pad2(t)}`, x: x + BAR_TICK + 3, y, text: rn ? rn[t] : pad2(t), align: 'left', ink: rn && t === s ? 'scan' : 'label' });
    }
    // The rows title, 10 px over the first row's spot.
    if (!t && ax && ax.y) put('axis-y', x + BAR_TICK + 3, Math.min(y - 10, P(0, R + m)[1] - 6), ax.y);
    if (t % rowStep) continue;
    if (grid.options.plinthTicks) plinthTicks.push([[x, y], [x + BAR_TICK, y]]);
    const [wx, wy] = P(-m, R - 1 - t + 0.5);
    for (let k = 0; grid.options.wallDots && k < 6; k++) wallDots.push([wx, wy - levels[k]]);
  }
  const D = plinth[3];
  const [cx, cy] = D;
  const zTop = cy - BAR_AXIS * zPx;
  const key = Math.max(2, padding);
  cn.forEach((name, i) => {
    const L = String.fromCharCode(65 + i);
    if (mode === 3) put(`col-key-${L}`, key, key + 4 + 10 * i, `${L} ${name}`);
  });
  if (ax && ax.x) put('axis-x', plinth[0][0], line0 + (mode === 2 ? 10 * (C - 1) : 0) + 12, ax.x);
  // The rail: an 8 px column flush left of the height axis, its quarters shaded like the bar tops.
  const ry = (q: number): number => cy - q * zPx;
  const band = (a: number, b: number): ScanPoint[] => [[cx, ry(a)], [cx - 8, ry(a)], [cx - 8, ry(b)], [cx, ry(b)]];
  const ticks = rail ? [band(0, 1)] : levels.map((z): ScanPoint[] => [[cx - 4, cy - z], [cx, cy - z]]);
  if (ax && ax.z && rail) put('z-title', cx, zTop - 6, ax.z, 'center');
  let last = Infinity;
  zText.forEach((text, q) => {
    const y = ry(q / 4);
    ticks.push([[cx - 12, y], [cx - 8, y]]);
    if (Math.abs(y - last) >= 10 && put(`z-${q * 25}`, cx - 15, y, text, 'right')) last = y;
  });
  const markers = grid.markers.map((mk): BarPlacedMarker => {
    const [x, y] = P(mk.col + 0.5, R - 1 - mk.row + 0.5, clamp(heights[mk.row][mk.col], 0, 1));
    return { ...mk, x, y };
  });
  // Wall dots near a label or the rail column go, so neither reads through them.
  const clear = texts.map(t => textBox(t));
  if (rail) clear.push({ x: cx - 8, y: ry(1), w: 8, h: zPx });
  return {
    module: 'bars',
    width,
    height,
    rows: R,
    cols: C,
    dx,
    sx,
    sy,
    zPx,
    bars,
    plinth,
    plinthTicks,
    wallDots: dotsClear(wallDots, clear),
    zAxis: grid.options.zAxis ? { line: [D, [cx, zTop]], ticks } : null,
    zKey: rail ? [band(0.25, 0.5), band(0.5, 0.75), band(0.75, 1)] : null,
    leaders,
    texts,
    markers,
  };
}

const TOP_LAYERS: readonly { shade: BarShade; fill: ScanFill; suffix: string }[] = [
  { shade: 'dither25', fill: 'dither25', suffix: 'tops-25' },
  { shade: 'dither50', fill: 'dither50', suffix: 'tops-50' },
  { shade: 'front', fill: 'front', suffix: 'tops-solid' },
];

/**
 * Drawing layers in paint order: wall dots, height axis and its rail quarters, plinth and ticks,
 * column leaders, then each row back to front as its bar bodies followed by its shaded tops.
 */
export function barArt(geo: BarGeometry): ScanArt {
  const layers: ScanLayer[] = [];
  const zKey = geo.zKey;
  if (geo.wallDots.length > 0) layers.push({ name: 'wall-dots', d: dotData(geo.wallDots), fill: 'dots' });
  if (geo.zAxis) layers.push({ name: 'z-axis', d: segData([geo.zAxis.line, ...geo.zAxis.ticks]), stroke: 'axis', width: 1 });
  if (zKey) TOP_LAYERS.forEach((top, k) => layers.push({ name: `z-key-${top.suffix.slice(5)}`, d: pathData(zKey[k], true), fill: top.fill, keepClear: true }));
  layers.push({ name: 'plinth', d: pathData(geo.plinth, true), stroke: 'plinth', width: 1.5 });
  if (geo.plinthTicks.length > 0) layers.push({ name: 'plinth-ticks', d: segData(geo.plinthTicks), stroke: 'plinth', width: 1 });
  layers.push({ name: 'col-leaders', d: segData(geo.leaders), stroke: 'axis', width: 1, dash: [1, 2] });
  for (let t = 0; t < geo.rows; t++) {
    const row = geo.bars.filter(b => b.row === t);
    if (row.length === 0) continue;
    const role = row[0].role;
    const width = role === 'scan' ? 1.5 : 1;
    const glow = role === 'scan' ? 'line' : null;
    const edges: ScanPoint[][] = [];
    for (const b of row) edges.push(...b.edges);
    const bodies = `${polyData(row.map(b => b.silhouette))} ${segData(edges)}`;
    layers.push({ name: `row-${pad2(t)}`, d: bodies, fill: 'rowFill', stroke: role, width, glow, join: 'round', item: t });
    for (const top of TOP_LAYERS) {
      const faces = row.filter(b => b.shade === top.shade).map(b => b.top);
      if (faces.length > 0) layers.push({ name: `row-${pad2(t)}-${top.suffix}`, d: polyData(faces), fill: top.fill, stroke: role, width, join: 'round', item: t });
    }
  }
  return { width: geo.width, height: geo.height, layers: drawable(layers), texts: geo.texts, markers: geo.markers };
}
