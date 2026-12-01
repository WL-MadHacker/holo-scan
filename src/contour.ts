/**
 * Contour Map module: the terrain data seen from above, as lines of equal height.
 *
 * Same data as Terrain Scan (heights or a source, domain, markers, scanRow, axes), plus:
 *   levels      how many lines (2 to 24, default 8), or a list of heights in data units
 *   majorEvery  every nth line is drawn bright (default 4; 0 for none)
 * Row 0, the back row of the terrain, is the top edge of the map, so the views line up.
 * The ground above two of the lines is tinted in 25 and 50 percent dither. With "axes" the
 * map names its axes and a key rail beside it reads the tints in data units.
 */
import { SCAN_MARKER, fail, isNum, isObject, isList, intIn, readName, pad2, pathData, segData, polyData, dotData, drawable, addText, compactValue } from './scan-core.ts';
import type { JsonObject, ScanArt, ScanLayer, ScanPoint, ScanText } from './scan-core.ts';
import { normalizeTerrain } from './terrain.ts';
import type { Terrain, TerrainMarker } from './terrain.ts';

const MAX_LEVELS = 24;
const MAP_TICK = 5; // tick length, px

export interface Contour extends Omit<Terrain, 'module'> {
  module: 'contour';
  /** Line heights on the 0..1 scale, lowest first. */
  levels: number[];
  majorEvery: number;
}

export interface ContourPath {
  points: ScanPoint[];
  closed: boolean;
}

export interface ContourLine {
  /** 1 for the lowest line. */
  index: number;
  /** Height on the 0..1 scale. */
  level: number;
  /** Height in data units. */
  value: number;
  major: boolean;
  paths: ContourPath[];
}

export interface ContourPlacedMarker extends TerrainMarker {
  x: number;
  y: number;
}

/** A contour map fitted into a box, in px. */
export interface ContourGeometry {
  module: 'contour';
  width: number;
  height: number;
  rows: number;
  cols: number;
  cell: number;
  frame: { x: number; y: number; w: number; h: number };
  lines: ContourLine[];
  gridDots: ScanPoint[];
  ticks: ScanPoint[][];
  scanLine: ScanPoint[] | null;
  texts: ScanText[];
  markers: ContourPlacedMarker[];
  /** The ground at or above the two tint lines (numbered from 1), as px polygons. */
  tints: { index: number; polys: ScanPoint[][] }[];
  /** With axes: the key rail's outline and level ticks, and its 25 and 50 percent bands. */
  key: { rail: ScanPoint[][]; bands: ScanPoint[][] } | null;
}

const evenLevels = (n: number): number[] => Array.from({ length: n }, (_, k) => (k + 1) / (n + 1));

function resolveLevels(spec: unknown, [lo, hi]: [number, number]): number[] {
  if (spec === undefined || spec === null) return evenLevels(8);
  if (isNum(spec)) return evenLevels(intIn(spec, 2, MAX_LEVELS, '"levels"'));
  if (!isList(spec)) fail('"levels" must be a count or a list of heights.');
  if (spec.length < 1 || spec.length > MAX_LEVELS) fail(`"levels" must list between 1 and ${MAX_LEVELS} heights.`);
  const out = spec.map((v, k) => {
    if (!isNum(v)) fail(`Level ${k + 1} is not a number.`);
    if (v <= lo || v >= hi) fail(`Level ${k + 1} (${v}) must be inside the domain, between ${lo} and ${hi}.`);
    return (v - lo) / (hi - lo);
  });
  for (let k = 1; k < out.length; k++) if (!(out[k] > out[k - 1])) fail('"levels" must go up, each higher than the one before.');
  return out;
}

/** Validate contour data: everything Terrain Scan checks, plus the levels. */
export function normalizeContour(input: unknown): Contour {
  const t = normalizeTerrain(input);
  const src: JsonObject = isObject(input) ? input : {};
  const majorEvery = src.majorEvery === undefined ? 4 : intIn(src.majorEvery, 0, MAX_LEVELS, '"majorEvery"');
  return { ...t, module: 'contour', name: readName(src.name, 'Contour map'), levels: resolveLevels(src.levels, t.domain), majorEvery };
}

/**
 * Where the grid crosses `level` (0..1), by marching squares, joined into paths in
 * grid units (x = column, y = row). Saddle cells are split by the average of their
 * four corners. Open paths run edge to edge; closed paths are rings.
 */
export function contourPaths(heights: number[][], level: number): ContourPath[] {
  const R = heights.length;
  const C = heights[0].length;
  // Crossings are keyed by grid edge, so the two cells that share an edge share the point.
  const points = new Map<string, ScanPoint>();
  const ends = new Map<string, number[]>();
  const segs: [string, string][] = [];
  const crossH = (t: number, i: number): string => {
    const key = `h${t},${i}`;
    if (!points.has(key)) {
      const a = heights[t][i];
      points.set(key, [i + (level - a) / (heights[t][i + 1] - a), t]);
    }
    return key;
  };
  const crossV = (t: number, i: number): string => {
    const key = `v${t},${i}`;
    if (!points.has(key)) {
      const a = heights[t][i];
      points.set(key, [i, t + (level - a) / (heights[t + 1][i] - a)]);
    }
    return key;
  };
  const add = (p: string, q: string): void => {
    const k = segs.length;
    segs.push([p, q]);
    for (const e of [p, q]) {
      const list = ends.get(e);
      if (list) list.push(k);
      else ends.set(e, [k]);
    }
  };
  for (let t = 0; t < R - 1; t++) {
    for (let i = 0; i < C - 1; i++) {
      const tl = heights[t][i];
      const tr = heights[t][i + 1];
      const br = heights[t + 1][i + 1];
      const bl = heights[t + 1][i];
      const code = (tl >= level ? 8 : 0) | (tr >= level ? 4 : 0) | (br >= level ? 2 : 0) | (bl >= level ? 1 : 0);
      if (code === 0 || code === 15) continue;
      const centreHigh = (tl + tr + br + bl) / 4 >= level;
      switch (code) {
        case 1:
        case 14:
          add(crossV(t, i), crossH(t + 1, i));
          break;
        case 2:
        case 13:
          add(crossH(t + 1, i), crossV(t, i + 1));
          break;
        case 3:
        case 12:
          add(crossV(t, i), crossV(t, i + 1));
          break;
        case 4:
        case 11:
          add(crossH(t, i), crossV(t, i + 1));
          break;
        case 6:
        case 9:
          add(crossH(t, i), crossH(t + 1, i));
          break;
        case 7:
        case 8:
          add(crossV(t, i), crossH(t, i));
          break;
        case 5:
          if (centreHigh) {
            add(crossV(t, i), crossH(t, i));
            add(crossH(t + 1, i), crossV(t, i + 1));
          } else {
            add(crossH(t, i), crossV(t, i + 1));
            add(crossV(t, i), crossH(t + 1, i));
          }
          break;
        default:
          // 10: top left and bottom right are high
          if (centreHigh) {
            add(crossH(t, i), crossV(t, i + 1));
            add(crossV(t, i), crossH(t + 1, i));
          } else {
            add(crossV(t, i), crossH(t, i));
            add(crossH(t + 1, i), crossV(t, i + 1));
          }
      }
    }
  }
  // Each edge crossing joins at most two segments, so chains are simple paths or rings.
  const used = new Array<boolean>(segs.length).fill(false);
  const point = (key: string): ScanPoint => points.get(key) ?? [0, 0];
  const nextSeg = (edge: string): number => {
    for (const k of ends.get(edge) ?? []) if (!used[k]) return k;
    return -1;
  };
  const paths: ContourPath[] = [];
  const walk = (start: string, first: number): void => {
    const keys = [start];
    let edge = start;
    let k = first;
    while (k >= 0) {
      used[k] = true;
      edge = segs[k][0] === edge ? segs[k][1] : segs[k][0];
      keys.push(edge);
      k = nextSeg(edge);
    }
    const closed = keys.length > 2 && keys[keys.length - 1] === start;
    paths.push({ points: (closed ? keys.slice(0, -1) : keys).map(point), closed });
  };
  // Open paths start where an edge has a single segment, at the border of the grid.
  for (const [edge, list] of ends) if (list.length === 1 && !used[list[0]]) walk(edge, list[0]);
  for (let k = 0; k < segs.length; k++) if (!used[k]) walk(segs[k][0], k);
  return paths;
}

/**
 * The ground at or above `level` as clockwise polygons in grid units, for one nonzero fill.
 * Runs of cells high at all four corners merge into rectangles; every other cell is cut at
 * the crossings contourPaths finds, by its own formulas, so a tint sits exactly under its
 * line. Saddles follow its centre rule: a high centre joins the two high corners, a low one
 * leaves them as two triangles.
 */
export function contourRegion(heights: number[][], level: number): ScanPoint[][] {
  const out: ScanPoint[][] = [];
  const C = heights[0].length;
  for (let t = 0; t + 1 < heights.length; t++) {
    const a = heights[t];
    const b = heights[t + 1];
    let run = -1;
    for (let i = 0; i < C; i++) {
      // Corners clockwise on screen: top left, top right, bottom right, bottom left.
      const v = [a[i], a[i + 1], b[i + 1], b[i]];
      const up = v.map(z => z >= level);
      if (i < C - 1 && up.every(u => u)) {
        if (run < 0) run = i;
        continue;
      }
      if (run >= 0) out.push([[run, t], [i, t], [i, t + 1], [run, t + 1]]);
      run = -1;
      if (i === C - 1) break;
      const p: ScanPoint[] = [[i, t], [i + 1, t], [i + 1, t + 1], [i, t + 1]];
      // Edge k joins corners k and k + 1. Measured from its left or top corner u, as contourPaths does.
      const cut = (k: number): ScanPoint => {
        const u = k < 2 ? k : (k + 1) % 4;
        const e = k < 2 ? k + 1 : k;
        const f = (level - v[u]) / (v[e] - v[u]);
        return [p[u][0] + f * (p[e][0] - p[u][0]), p[u][1] + f * (p[e][1] - p[u][1])];
      };
      if (up[0] === up[2] && up[1] === up[3] && up[0] !== up[1] && (v[0] + v[1] + v[2] + v[3]) / 4 < level) {
        for (let k = 0; k < 4; k++) if (up[k]) out.push([cut((k + 3) % 4), p[k], cut(k)]);
        continue;
      }
      const poly: ScanPoint[] = [];
      for (let k = 0; k < 4; k++) {
        if (up[k]) poly.push(p[k]);
        if (up[k] !== up[(k + 1) % 4]) poly.push(cut(k));
      }
      if (poly.length > 0) out.push(poly);
    }
  }
  return out;
}

/** The two tint lines, numbered from 1: the first two major lines, else a third and two thirds of the way up. */
function tintLines(c: Contour): [number, number] {
  const n = c.levels.length;
  const m = c.majorEvery;
  if (m > 0 && 2 * m <= n) return [m, 2 * m];
  const t1 = Math.max(1, Math.round(n / 3));
  return [t1, Math.min(n, Math.max(t1 + 1, Math.round((2 * n) / 3)))];
}

export interface ContourLayoutOptions {
  width: number;
  height: number;
  padding?: number;
  /** Animated heights, same rows and columns as the data. */
  heights?: number[][];
}

/**
 * Fit a contour map into a width x height box, with tick labels on the left and bottom edges,
 * or, when the data names axes, the axis names over and under the map and a key rail beside it.
 */
export function layoutContour(contour: Contour, { width, height, padding = 8, heights = contour.heights }: ContourLayoutOptions): ContourGeometry {
  if (!isNum(width) || !isNum(height) || width <= 0 || height <= 0) fail('Layout needs a positive width and height.');
  const R = contour.rows;
  const C = contour.cols;
  const G = SCAN_MARKER.glyph;
  const ax = contour.axes;
  const [lo, hi] = contour.domain;
  const [t1, t2] = tintLines(contour);
  const at = (k: number): number => contour.levels[k - 1];
  // Key values top to bottom: max, min, then the two tint lines, in data units.
  const keyLevels = [1, 0, at(t2), at(t1)];
  const keyText = ax ? keyLevels.map(v => compactValue((lo + v * (hi - lo)) * contour.labelScale, contour.decimals)) : [];
  const left = ax ? padding + MAP_TICK + 2 : padding + 2 * G + 4 + MAP_TICK;
  const right = ax ? padding + 34 + G * Math.max(...keyText.map(s => s.length)) : padding + 2;
  const top = padding + Math.max(contour.markers.length > 0 ? SCAN_MARKER.tagHeight + SCAN_MARKER.minPole + 2 : 2, ax ? 18 : 0);
  const bottom = padding + MAP_TICK + 4 + G;
  const availW = Math.max(1, width - left - right);
  const availH = Math.max(1, height - top - bottom);
  const cell = Math.max(0.25, Math.min(availW / (C - 1), availH / (R - 1)));
  const w = cell * (C - 1);
  const h = cell * (R - 1);
  const fx = left + (availW - w) / 2;
  const fy = top + (availH - h) / 2;
  const P = (x: number, y: number): ScanPoint => [fx + x * cell, fy + y * cell];
  const lines = contour.levels.map(
    (level, k): ContourLine => ({
      index: k + 1,
      level,
      value: lo + level * (hi - lo),
      major: contour.majorEvery > 0 && (k + 1) % contour.majorEvery === 0,
      paths: contourPaths(heights, level).map(p => ({ closed: p.closed, points: p.points.map(([x, y]) => P(x, y)) })),
    }),
  );
  // Ticks about every tenth column and seventh row, never closer than their labels need.
  const colStep = Math.max(1, Math.round((C - 1) / 10), Math.ceil((2 * G + 6) / cell));
  const rowStep = Math.max(1, Math.round((R - 1) / 7), Math.ceil((G + 4) / cell));
  const ticks: ScanPoint[][] = [];
  const gridDots: ScanPoint[] = [];
  const texts: ScanText[] = [];
  for (let i = 0; i <= C - 1; i += colStep) {
    const [x, y] = P(i, R - 1);
    ticks.push([[x, y], [x, y + MAP_TICK]]);
    if (!ax) texts.push({ name: `x-${pad2(i)}`, x, y: y + MAP_TICK + 4 + G / 2, text: pad2(i), align: 'center', ink: 'label' });
  }
  for (let t = 0; t <= R - 1; t += rowStep) {
    const [x, y] = P(0, t);
    ticks.push([[x, y], [x - MAP_TICK, y]]);
    if (!ax) texts.push({ name: `y-${pad2(t)}`, x: x - MAP_TICK - 3, y, text: pad2(t), align: 'right', ink: 'label' });
  }
  for (let i = colStep; i < C - 1; i += colStep) for (let t = rowStep; t < R - 1; t += rowStep) gridDots.push(P(i, t));
  const scanLine = contour.scanRow === null ? null : [P(0, contour.scanRow), P(C - 1, contour.scanRow)];
  const markers = contour.markers.map((mk): ContourPlacedMarker => {
    const [x, y] = P(mk.col, mk.row);
    return { ...mk, x, y };
  });
  const tints = [t1, t2].map(index => ({ index, polys: contourRegion(heights, at(index)).map(poly => poly.map(([x, y]) => P(x, y))) }));
  // With axes: y name over the map's left end, x name under its right end, and the key rail:
  // an 8 px column 16 px right of the map, from the lowest value at the bottom to the highest.
  let key: ContourGeometry['key'] = null;
  if (ax) {
    const put = (name: string, x: number, y: number, text: string, align: ScanText['align'] = 'left'): boolean => addText(texts, { name, x, y, text, align, ink: 'label' }, width, height);
    const kx = fx + w + 16;
    const ky = (v: number): number => fy + h - v * h;
    // Clockwise from the bottom left corner, so the outline closes back on it.
    const band = (a: number, b: number): ScanPoint[] => [[kx, ky(a)], [kx, ky(b)], [kx + 8, ky(b)], [kx + 8, ky(a)]];
    if (ax.y) put('axis-y', fx, fy - 12, ax.y);
    if (ax.x) put('axis-x', fx + w, fy + h + MAP_TICK + 8, ax.x, 'right');
    const kept: number[] = [];
    keyText.forEach((text, k) => {
      const y = ky(keyLevels[k]);
      if (kept.every(o => Math.abs(o - y) >= 10) && put(`key-${['max', 'min', 't2', 't1'][k]}`, kx + 16, y, text)) kept.push(y);
    });
    const zName = ax.z ?? 'Z';
    put('key-title', Math.min(kx, width - 2 - G * zName.length), fy - 12, zName);
    key = { rail: [[...band(0, 1), [kx, fy + h]], ...lines.map((l): ScanPoint[] => [[kx + 8, ky(l.level)], [kx + 12, ky(l.level)]])], bands: [band(at(t1), at(t2)), band(at(t2), 1)] };
  }
  return { module: 'contour', width, height, rows: R, cols: C, cell, frame: { x: fx, y: fy, w, h }, lines, gridDots, ticks, scanLine, texts, markers, tints, key };
}

/** Path data for one contour line: open paths as polylines, rings closed. */
export const contourData = (line: ContourLine): string => line.paths.map(p => pathData(p.points, p.closed)).join(' ');

/**
 * Drawing layers in paint order: grid dots, the two tints (item: their line), ticks and frame,
 * the key rail with its bands, lines from low to high, scan line, marker pins.
 */
export function contourArt(geo: ContourGeometry): ScanArt {
  const { x, y, w, h } = geo.frame;
  const [t25, t50] = geo.tints;
  const layers: ScanLayer[] = [
    { name: 'grid-dots', d: dotData(geo.gridDots), fill: 'dots' },
    { name: 'tint-25', d: polyData(t25.polys), fill: 'dither25', item: t25.index - 1 },
    { name: 'tint-50', d: polyData(t50.polys), fill: 'dither50', item: t50.index - 1 },
    { name: 'ticks', d: segData(geo.ticks), stroke: 'plinth', width: 1 },
    { name: 'frame', d: pathData([[x, y], [x + w, y], [x + w, y + h], [x, y + h]], true), stroke: 'plinth', width: 1.5 },
  ];
  if (geo.key) {
    layers.push(
      { name: 'key-rail', d: segData(geo.key.rail), stroke: 'axis', width: 1, keepClear: true },
      { name: 'key-25', d: pathData(geo.key.bands[0], true), fill: 'dither25', keepClear: true },
      { name: 'key-50', d: pathData(geo.key.bands[1], true), fill: 'dither50', keepClear: true },
    );
  }
  for (const line of geo.lines) {
    layers.push({ name: `level-${pad2(line.index)}`, d: contourData(line), stroke: line.major ? 'front' : 'back', width: line.major ? 1.5 : 1, glow: line.major ? 'soft' : null, join: 'round', item: line.index - 1 });
  }
  if (geo.scanLine) layers.push({ name: 'scan-line', d: pathData(geo.scanLine), stroke: 'scan', width: 1.5, glow: 'line', keepClear: true });
  layers.push({ name: 'pins', d: dotData(geo.markers.map((mk): ScanPoint => [mk.x, mk.y]), 4), fill: 'tagSolid' });
  return { width: geo.width, height: geo.height, layers: drawable(layers), texts: geo.texts, markers: geo.markers };
}
