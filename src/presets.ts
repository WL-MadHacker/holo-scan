/**
 * Ready-made datasets for every module, in the v1 format.
 * Classic peaks reproduces the original HUD-Retro Surface Plot exactly; the rest are
 * generated here or by the modules' sources, deterministically.
 */
import { mulberry32 } from './scan-core.ts';
import type { ScanModuleId } from './scan-core.ts';

export interface ScanPreset {
  id: string;
  module: ScanModuleId;
  label: string;
  title: string;
  code: string;
  data: Record<string, unknown>;
}

const r3 = (v: number): number => Math.round(v * 1000) / 1000;

/** 16 channels x 48 samples of signal level (dB), read as a ridgeline chart. */
function signalRidges(): number[][] {
  const rows = 16;
  const cols = 48;
  const rand = mulberry32(37);
  const out: number[][] = [];
  for (let r = 0; r < rows; r++) {
    const burst = 0.15 + (0.7 * ((r * 7) % 16)) / 15;
    const burst2 = (burst + 0.37) % 1;
    const amp = 18 + 30 * Math.abs(Math.sin(r * 1.7));
    const line: number[] = [];
    let walk = 0;
    for (let c = 0; c < cols; c++) {
      const u = c / (cols - 1);
      walk = walk * 0.85 + (rand() - 0.5) * 3;
      const v = 6 + walk + amp * Math.exp(-((u - burst) ** 2) / 0.004) + amp * 0.45 * Math.exp(-((u - burst2) ** 2) / 0.008);
      line.push(r3(Math.max(0, v)));
    }
    out.push(line);
  }
  return out;
}

/** A ringed crater with a central spike: a radial sensor sweep. */
function sectorSweep(): number[][] {
  const rows = 24;
  const cols = 48;
  const rand = mulberry32(11);
  const out: number[][] = [];
  for (let r = 0; r < rows; r++) {
    const y = (r / (rows - 1)) * 2 - 1;
    const line: number[] = [];
    for (let c = 0; c < cols; c++) {
      const x = (c / (cols - 1)) * 2 - 1;
      const d = Math.hypot(x, y * 1.15);
      const a = Math.atan2(y, x);
      const ring = Math.exp(-((d - 0.62) ** 2) / 0.012) * (0.55 + 0.45 * Math.cos(a * 3 + 0.6));
      const core = 0.9 * Math.exp(-(d * d) / 0.02);
      line.push(r3(ring + core + 0.05 * rand()));
    }
    out.push(line);
  }
  return out;
}

/** 8 x 12 city blocks of power draw (MW): a quiet grid with two hot districts. */
function districtLoad(): number[][] {
  const rows = 8;
  const cols = 12;
  const rand = mulberry32(53);
  const hot = [
    { r: 2, c: 8, amp: 62, s: 3.2 },
    { r: 5, c: 3, amp: 44, s: 2.4 },
  ];
  const out: number[][] = [];
  for (let r = 0; r < rows; r++) {
    const line: number[] = [];
    for (let c = 0; c < cols; c++) {
      let v = 14 + 16 * rand();
      for (const h of hot) v += h.amp * Math.exp(-((r - h.r) ** 2 + (c - h.c) ** 2) / h.s);
      line.push(Math.round(Math.min(100, v)));
    }
    out.push(line);
  }
  return out;
}

const CLASSIC_SOURCE = Object.freeze({
  type: 'peaks',
  rows: 22,
  cols: 41,
  ripple: 0.022,
  peaks: [
    { x: 0.34, y: 0.44, height: 1, spreadX: 0.01, spreadY: 0.035 },
    { x: 0.7, y: 0.7, height: 0.58, spreadX: 0.016, spreadY: 0.05 },
    { x: 0.14, y: 0.78, height: 0.14, spreadX: 0.02, spreadY: 0.03 },
  ],
});

const CLASSIC_MARKERS = [
  { row: 9, col: 14, label: 'PK-A 100.0', style: 'solid' },
  { row: 15, col: 28, label: 'PK-B 58.0', style: 'outline' },
];

export const SCAN_PRESETS: ScanPreset[] = [
  {
    id: 'classic',
    module: 'terrain',
    label: 'Classic peaks',
    title: 'TERRAIN SCAN',
    code: 'ISO-01',
    data: { version: 1, module: 'terrain', name: 'Classic peaks', source: CLASSIC_SOURCE, scanRow: 12, markers: CLASSIC_MARKERS },
  },
  {
    id: 'signal',
    module: 'terrain',
    label: 'Signal ridges',
    title: 'SIGNAL RIDGES',
    code: 'CH-16',
    data: { version: 1, module: 'terrain', name: 'Signal ridges', heights: signalRidges(), relief: 0.5, decimals: 1, markers: { auto: 2, label: 'CH-{row} {value} DB' } },
  },
  {
    id: 'sector',
    module: 'terrain',
    label: 'Sector sweep',
    title: 'SECTOR SWEEP',
    code: 'SEC-07',
    data: { version: 1, module: 'terrain', name: 'Sector sweep', heights: sectorSweep(), scanRow: 6, labelScale: 100, decimals: 0, markers: { auto: 3, label: 'SEC-{letter} {value}' } },
  },
  {
    id: 'dunes',
    module: 'terrain',
    label: 'Dune sea',
    title: 'DUNE SEA',
    code: 'DUN-03',
    data: { version: 1, module: 'terrain', name: 'Dune sea', source: { type: 'noise', rows: 24, cols: 48, seed: 5, scale: 0.45, octaves: 3, falloff: 0.18 }, relief: 0.3, labelScale: 100, decimals: 0, markers: { auto: 1, label: 'CREST {value} M' } },
  },
  {
    id: 'ridges',
    module: 'terrain',
    label: 'Ridge range',
    title: 'RIDGE RANGE',
    code: 'RNG-21',
    data: { version: 1, module: 'terrain', name: 'Ridge range', source: { type: 'noise', rows: 22, cols: 44, seed: 21, scale: 0.4, octaves: 4, ridged: true, falloff: 0.15 }, relief: 0.5, scanRow: 8, labelScale: 1000, decimals: 0, markers: { auto: 2, label: 'RG-{letter} {value}' } },
  },
  {
    id: 'survey',
    module: 'contour',
    label: 'Survey contours',
    title: 'CONTOUR MAP',
    code: 'TOPO-01',
    data: { version: 1, module: 'contour', name: 'Survey contours', source: CLASSIC_SOURCE, levels: 9, majorEvery: 3, scanRow: 12, markers: CLASSIC_MARKERS },
  },
  {
    id: 'highland',
    module: 'contour',
    label: 'Highland survey',
    title: 'HIGHLAND SURVEY',
    code: 'TOPO-21',
    data: { version: 1, module: 'contour', name: 'Highland survey', source: { type: 'noise', rows: 30, cols: 48, seed: 21, scale: 0.6, octaves: 3 }, levels: 9, majorEvery: 3, markers: { auto: 2, label: 'SUMMIT {letter}' } },
  },
  {
    id: 'load',
    module: 'bars',
    label: 'District load',
    title: 'DISTRICT LOAD',
    code: 'PWR-12',
    data: { version: 1, module: 'bars', name: 'District load', heights: districtLoad(), domain: [0, 100], relief: 0.42, scanRow: 3, decimals: 0, markers: { auto: 2, label: 'D-{letter} {value} MW' } },
  },
  {
    id: 'blocks',
    module: 'bars',
    label: 'Signal blocks',
    title: 'SIGNAL BLOCKS',
    code: 'CH-08',
    data: { version: 1, module: 'bars', name: 'Signal blocks', heights: signalRidges(), relief: 0.45, bars: { rows: 8, cols: 16, aggregate: 'max' }, markers: { auto: 1, label: 'PEAK {value} DB' } },
  },
  {
    id: 'perimeter',
    module: 'radar',
    label: 'Perimeter sweep',
    title: 'PERIMETER',
    code: 'RDR-02',
    data: {
      version: 1,
      module: 'radar',
      name: 'Perimeter sweep',
      range: 2,
      unit: 'KM',
      rings: 4,
      sweep: 58,
      contacts: [
        { id: 'T1', bearing: 38, range: 1.42, kind: 'target', label: '{id} {range} KM' },
        { id: 'T2', bearing: 312, range: 0.86, kind: 'target', label: '{id} BRG {bearing}' },
        { id: 'U1', bearing: 96, range: 1.71, kind: 'unknown', label: '{id} UNKNOWN' },
        { id: 'F1', bearing: 182, range: 0.55, kind: 'friend' },
        { id: 'F2', bearing: 203, range: 0.74, kind: 'friend' },
        { bearing: 140, range: 1.1 },
        { bearing: 152, range: 1.26 },
        { bearing: 261, range: 1.58 },
        { bearing: 18, range: 0.34 },
        { bearing: 70, range: 0.96 },
      ],
      sectors: [{ from: 290, to: 335 }],
    },
  },
  {
    id: 'intercept',
    module: 'radar',
    label: 'Intercept',
    title: 'INTERCEPT',
    code: 'RDR-07',
    data: {
      version: 1,
      module: 'radar',
      name: 'Intercept',
      range: 40,
      unit: 'NM',
      rings: 5,
      heading: 30,
      sweep: 300,
      decimals: 0,
      contacts: [
        { id: 'BOGEY', bearing: 14, range: 28, kind: 'target', label: '{id} {range} NM' },
        { id: 'WING', bearing: 210, range: 4, kind: 'friend', label: '{id}' },
        { id: 'U3', bearing: 62, range: 33, kind: 'unknown' },
        { id: 'U4', bearing: 75, range: 36, kind: 'unknown' },
        { bearing: 330, range: 18 },
        { bearing: 120, range: 22 },
      ],
      sectors: [{ from: 350, to: 40 }],
    },
  },
  {
    id: 'clusters',
    module: 'volume',
    label: 'Cluster scan',
    title: 'CLUSTER SCAN',
    code: 'VOL-03',
    data: { version: 1, module: 'volume', name: 'Cluster scan', source: { type: 'clusters', seed: 7, count: 160 }, labelScale: 100, decimals: 0, markers: { auto: 2, label: 'CL-{letter} {value}' } },
  },
  {
    id: 'helix',
    module: 'volume',
    label: 'Helix probe',
    title: 'HELIX PROBE',
    code: 'VOL-09',
    data: { version: 1, module: 'volume', name: 'Helix probe', source: { type: 'helix', seed: 3, count: 120, turns: 2.5 }, yaw: 20, pitch: 24, labelScale: 1200, decimals: 0, markers: { auto: 1, label: 'ALT {value} M' } },
  },
];

export function presetById(id: string): ScanPreset | null {
  return SCAN_PRESETS.find(p => p.id === id) ?? null;
}

/** The presets for one module, in list order. */
export function presetsFor(module: ScanModuleId): ScanPreset[] {
  return SCAN_PRESETS.filter(p => p.module === module);
}
