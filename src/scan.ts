/**
 * Holo Scan modules in one place: read any dataset by its "module" field, lay it out
 * and turn it into ScanArt or SVG. "module" defaults to "terrain", so Terrain Scan
 * data from before the other modules existed still reads as it did.
 */
import { fail, isObject, pad2, artToSVG, compactValue } from './scan-core.ts';
import type { ScanArt, ScanModuleId, ScanSvgOptions, ScanThemeInput } from './scan-core.ts';
import { normalizeTerrain, layoutTerrain, terrainArt } from './terrain.ts';
import type { Terrain, TerrainGeometry } from './terrain.ts';
import { normalizeContour, layoutContour, contourArt } from './contour.ts';
import type { Contour, ContourGeometry } from './contour.ts';
import { normalizeBars, layoutBars, barArt } from './bar-grid.ts';
import type { BarGrid, BarGeometry } from './bar-grid.ts';
import { normalizeRadar, layoutRadar, radarArt } from './ring-scanner.ts';
import type { RadarScan, RadarGeometry } from './ring-scanner.ts';
import { normalizeVolume, layoutVolume, volumeArt } from './volume-cube.ts';
import type { VolumeScan, VolumeGeometry } from './volume-cube.ts';

export type ScanData = Terrain | Contour | BarGrid | RadarScan | VolumeScan;
export type ScanGeometry = TerrainGeometry | ContourGeometry | BarGeometry | RadarGeometry | VolumeGeometry;

export interface ScanModuleInfo {
  id: ScanModuleId;
  name: string;
  title: string;
  code: string;
  note: string;
}

export const SCAN_MODULES: readonly ScanModuleInfo[] = Object.freeze([
  { id: 'terrain', name: 'Terrain Scan', title: 'TERRAIN SCAN', code: 'ISO-01', note: 'A height grid as isometric ridgelines.' },
  { id: 'contour', name: 'Contour Map', title: 'CONTOUR MAP', code: 'TOPO-01', note: 'The same grid seen from above, as lines of equal height.' },
  { id: 'bars', name: 'Bar Grid', title: 'BAR GRID', code: 'BLK-01', note: 'The same grid as isometric bars with dithered tops.' },
  { id: 'radar', name: 'Ring Scanner', title: 'RING SCANNER', code: 'RDR-01', note: 'Contacts on a radar scope, told apart by shape.' },
  { id: 'volume', name: 'Volume Cube', title: 'VOLUME CUBE', code: 'VOL-01', note: 'Points in a wireframe box with wall shadows.' },
]);

export function moduleInfo(id: ScanModuleId): ScanModuleInfo {
  return SCAN_MODULES.find(m => m.id === id) ?? SCAN_MODULES[0];
}

const isModuleId = (v: unknown): v is ScanModuleId => SCAN_MODULES.some(m => m.id === v);

/** The module a dataset is for: its "module" field, or terrain when there is none. */
export function moduleOf(input: unknown): ScanModuleId {
  if (!isObject(input)) return 'terrain';
  const m = input.module;
  if (m === undefined || m === null) return 'terrain';
  return isModuleId(m) ? m : fail(`Unknown module "${typeof m === 'string' ? m : JSON.stringify(m)}". Use ${SCAN_MODULES.map(x => x.id).join(', ')}.`);
}

/** Validate a dataset for whichever module it names. */
export function normalizeScan(input: unknown): ScanData {
  switch (moduleOf(input)) {
    case 'contour':
      return normalizeContour(input);
    case 'bars':
      return normalizeBars(input);
    case 'radar':
      return normalizeRadar(input);
    case 'volume':
      return normalizeVolume(input);
    default:
      return normalizeTerrain(input);
  }
}

export interface ScanBox {
  width: number;
  height: number;
  padding?: number;
}

/** Fit any module's data into a box, as a still frame. */
export function layoutScan(data: ScanData, box: ScanBox): ScanGeometry {
  switch (data.module) {
    case 'terrain':
      return layoutTerrain(data, box);
    case 'contour':
      return layoutContour(data, box);
    case 'bars':
      return layoutBars(data, box);
    case 'radar':
      return layoutRadar(data, box);
    default:
      return layoutVolume(data, box);
  }
}

/** Layers, labels and flags for any module's geometry. */
export function scanArt(geo: ScanGeometry): ScanArt {
  switch (geo.module) {
    case 'terrain':
      return terrainArt(geo);
    case 'contour':
      return contourArt(geo);
    case 'bars':
      return barArt(geo);
    case 'radar':
      return radarArt(geo);
    default:
      return volumeArt(geo);
  }
}

/** A module footer's three captions: what is drawn, the highlighted part (or none), and the axes or scale. */
export interface ScanCaption {
  primary: string;
  secondary: string | null;
  axes: string;
}

const tidy = (v: number): string => (Math.abs(v) >= 1e4 ? compactValue(v, 0) : Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1));
/** lo-hi with one precision for both ends, set by the larger: 0-100, 0.0-1.0. */
const spanText = ([lo, hi]: [number, number]): string => {
  const places = Math.max(Math.abs(lo), Math.abs(hi)) >= 100 ? 0 : 1;
  return `${lo.toFixed(places)}-${hi.toFixed(places)}`;
};
const bearingText = (n: number): string => String(Math.round(n) % 360).padStart(3, '0');
/** Named axes: 'LON / LAT / PRICE $M 0.1-3.8', or only the z part when the whole runs over 36 characters. */
const namedAxes = (x: string, y: string, z: string): string => (`${x} / ${y} / ${z}`.length > 36 ? z : `${x} / ${y} / ${z}`);

/**
 * Footer captions for any dataset, in the HUD's uppercase style. Rows count from the back, as in
 * the data. Named axes (and, on bars, row or column names) read in data units, with the highest value.
 */
export function scanCaption(data: ScanData): ScanCaption {
  if (data.module === 'radar') {
    return { primary: `CONTACTS ${data.contacts.length}`, secondary: `BEAM ${bearingText(data.sweep)}`, axes: `RANGE ${tidy(data.range)}${data.unit ? ` ${data.unit}` : ''} / HDG ${bearingText(data.heading)}` };
  }
  const ax = data.axes;
  const fmt = (v: number): string => compactValue(v * data.labelScale, data.decimals);
  if (data.module === 'volume') {
    const d = data.domain;
    const primary = `POINTS ${data.points.length}`;
    return {
      primary,
      // No MAX here: the point value (size and peak rank) has no name on screen, so a bare MAX of it
      // would read as a wrong z value; the named z range already gives the extent.
      secondary: null,
      axes: ax ? namedAxes(ax.x ?? 'X', ax.y ?? 'Y', `${ax.z ?? 'Z'} ${compactValue(d.z[0], data.decimals)}-${compactValue(d.z[1], data.decimals)}`) : `X ${spanText(d.x)} / Y ${spanText(d.y)} / Z ${spanText(d.z)}`,
    };
  }
  const bars = data.module === 'bars';
  const rows = bars ? data.rowLabels : null;
  const primary = bars ? `BARS ${data.rows}X${data.cols}` : data.module === 'terrain' ? 'SURFACE' : `CONTOURS ${data.levels.length}`;
  const scan = data.scanRow === null ? null : `SCAN ROW ${pad2(data.scanRow)}`;
  if (!ax && !rows && !(bars && data.colLabels)) {
    return { primary, secondary: scan, axes: `${bars ? `COLS A-${String.fromCharCode(64 + data.cols)}` : `X 00-${pad2(data.cols - 1)}`} / ${bars ? 'ROWS' : 'Y'} 00-${pad2(data.rows - 1)} / Z ${spanText(data.domain)}` };
  }
  const [lo, hi] = data.domain;
  return {
    primary,
    secondary: rows && data.scanRow !== null ? `SCAN ${rows[data.scanRow]}` : (scan ?? (ax ? `MAX ${fmt(data.raw.reduce((m, row) => Math.max(m, ...row), -Infinity))}` : null)),
    axes: namedAxes((ax && ax.x) ?? (bars ? 'COLS' : 'X'), (ax && ax.y) ?? (bars ? 'ROWS' : 'Y'), `${(ax && ax.z) ?? 'Z'} ${fmt(lo)}-${fmt(hi)}`),
  };
}

/** Finished SVG of any dataset in a box: validate, lay out, draw. */
export function scanToSVG(input: unknown, box: ScanBox, theme?: ScanThemeInput, options?: ScanSvgOptions): string {
  return artToSVG(scanArt(layoutScan(normalizeScan(input), box)), theme, options);
}
