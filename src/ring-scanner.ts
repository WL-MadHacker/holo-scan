/**
 * Ring Scanner module: a radar scope with range rings, a bearing scale, a sweep beam
 * and contacts drawn by shape, so their kinds stay readable in a single colour.
 *
 * Data:
 *   contacts  up to 64 of { id, bearing, range, kind, label, style }
 *             kind: contact (square), target (diamond), friend (ring) or unknown (triangle)
 *             label: a template with {id}, {bearing}, {range}, {kind} and {letter};
 *             each labelled contact gets a flag, 8 at most
 *   range     the outer ring, in data units (default: the farthest contact, rounded up)
 *   unit      a short unit for the outer ring label, for example "KM"
 *   rings     2 to 8 (default 4)
 *   heading   the bearing shown at the top, degrees (default 0, north up)
 *   sweep     the beam bearing in still frames, degrees (default 45)
 *   sectors   up to 8 of { from, to } bearings, shaded at the rim
 *   decimals  places for {range} and the ring labels (default 1)
 * Bearings are compass degrees: 0 north, 90 east, clockwise.
 */
import { SCAN_SCHEMA_VERSION, SCAN_MAX_MARKERS, SCAN_MARKER, fail, isNum, isObject, isList, intIn, numberField, readName, fillLabel, labelTemplate, pad2, polar, arcPoints, pathData, segData, polyData, dotData, drawable, compactValue } from './scan-core.ts';
import type { ScanArt, ScanLayer, ScanMarkerStyle, ScanPoint, ScanText } from './scan-core.ts';

export const RADAR_LIMITS = Object.freeze({ maxContacts: 64, maxSectors: 8, minRings: 2, maxRings: 8 });

const RADAR_MINOR = 4; // minor tick, px
const RADAR_MAJOR = 8; // major tick, px
const RADAR_TRAIL = 48; // degrees of afterglow behind the beam in still frames
const RADAR_RIM = 0.86; // inner edge of a sector band, as a share of the radius

export type RadarKind = 'contact' | 'target' | 'friend' | 'unknown';
const isRadarKind = (v: unknown): v is RadarKind => v === 'contact' || v === 'target' || v === 'friend' || v === 'unknown';

export interface RadarContact {
  id: string;
  bearing: number;
  range: number;
  kind: RadarKind;
  label: string | null;
  style: ScanMarkerStyle;
}

export interface RadarSector {
  from: number;
  to: number;
}

export interface RadarScan {
  module: 'radar';
  version: number;
  name: string;
  range: number;
  unit: string;
  rings: number;
  heading: number;
  sweep: number;
  decimals: number;
  contacts: RadarContact[];
  sectors: RadarSector[];
}

export const wrap360 = (deg: number): number => ((deg % 360) + 360) % 360;
const pad3 = (n: number): string => String(n).padStart(3, '0');

/** Round up to a tidy scale end: 1, 1.5, 2, 2.5, 3, 4, 5, 6 or 8 times a power of ten. */
function niceCeil(v: number): number {
  const p = 10 ** Math.floor(Math.log10(v));
  for (const s of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8]) if (s * p >= v - 1e-9) return s * p;
  return 10 * p;
}

/** Validate scope data. Throws ScanError with a readable message on bad input. */
export function normalizeRadar(input: unknown): RadarScan {
  if (!isObject(input)) fail('Ring Scanner data must be an object, for example { "contacts": [{ "bearing": 40, "range": 1.2 }] }.');
  const list = input.contacts ?? [];
  if (!isList(list)) fail('"contacts" must be a list.');
  if (list.length > RADAR_LIMITS.maxContacts) fail(`Use at most ${RADAR_LIMITS.maxContacts} contacts.`);
  const decimals = input.decimals === undefined ? 1 : intIn(input.decimals, 0, 4, '"decimals"');
  const parsed = list.map((c, k) => {
    if (!isObject(c)) fail(`Contact ${k + 1} must be an object with a bearing and a range.`);
    const { bearing, range, kind: kindIn, id: idIn, label: labelIn } = c;
    if (!isNum(bearing)) fail(`Contact ${k + 1} needs a bearing in degrees.`);
    if (!isNum(range) || range < 0) fail(`Contact ${k + 1} needs a range of 0 or more.`);
    const kind = kindIn === undefined ? 'contact' : isRadarKind(kindIn) ? kindIn : fail(`Contact ${k + 1} kind must be contact, target, friend or unknown.`);
    const id = typeof idIn === 'string' && idIn.trim() ? idIn.trim().slice(0, 12) : isNum(idIn) ? String(idIn) : `C${pad2(k + 1)}`;
    const style: ScanMarkerStyle = c.style === 'solid' || c.style === 'outline' ? c.style : kind === 'target' ? 'solid' : 'outline';
    const template = labelIn === undefined || labelIn === null || labelIn === false ? null : labelTemplate(labelIn, '{id}');
    return { id, bearing: wrap360(bearing), range, kind, style, template };
  });
  if (parsed.filter(p => p.template !== null).length > SCAN_MAX_MARKERS) fail(`Label at most ${SCAN_MAX_MARKERS} contacts; each label is a flag.`);
  const farthest = parsed.reduce((m, p) => Math.max(m, p.range), 0);
  const rangeIn = input.range;
  const range = rangeIn === undefined ? niceCeil(farthest > 0 ? farthest : 1) : isNum(rangeIn) && rangeIn > 0 ? rangeIn : fail('"range" must be a positive number.');
  const sectorsIn = input.sectors ?? [];
  if (!isList(sectorsIn)) fail('"sectors" must be a list of { "from", "to" } bearings.');
  if (sectorsIn.length > RADAR_LIMITS.maxSectors) fail(`Use at most ${RADAR_LIMITS.maxSectors} sectors.`);
  const sectors = sectorsIn.map((s, k): RadarSector => {
    const from = isObject(s) ? s.from : undefined;
    const to = isObject(s) ? s.to : undefined;
    if (!isNum(from) || !isNum(to)) fail(`Sector ${k + 1} needs numeric "from" and "to" bearings.`);
    return { from: wrap360(from), to: wrap360(to) };
  });
  const unitIn = input.unit;
  let letter = 0;
  const contacts = parsed.map(({ template, ...c }): RadarContact => {
    if (template === null) return { ...c, label: null };
    const fields = { id: c.id, bearing: pad3(Math.round(c.bearing) % 360), range: c.range.toFixed(decimals), kind: c.kind.toUpperCase(), letter: String.fromCharCode(65 + letter) };
    letter += 1;
    return { ...c, label: fillLabel(template, fields) };
  });
  return {
    module: 'radar',
    version: SCAN_SCHEMA_VERSION,
    name: readName(input.name, 'Ring scanner'),
    range,
    unit: typeof unitIn === 'string' ? unitIn.trim().toUpperCase().slice(0, 4) : '',
    rings: input.rings === undefined ? 4 : intIn(input.rings, RADAR_LIMITS.minRings, RADAR_LIMITS.maxRings, '"rings"'),
    heading: wrap360(numberField(input.heading, 0, '"heading"')),
    sweep: wrap360(numberField(input.sweep, 45, '"sweep"')),
    decimals,
    contacts,
    sectors,
  };
}

export interface RadarPlacedContact extends RadarContact {
  x: number;
  y: number;
  /** Screen angle, degrees clockwise from up. */
  angle: number;
}

export interface RadarPlacedMarker {
  id: string;
  x: number;
  y: number;
  label: string;
  style: ScanMarkerStyle;
}

/** A scope fitted into a box, in px. */
export interface RadarGeometry {
  module: 'radar';
  width: number;
  height: number;
  cx: number;
  cy: number;
  radius: number;
  heading: number;
  /** Beam bearing. */
  sweep: number;
  rings: { r: number; points: ScanPoint[]; outer: boolean }[];
  crosshair: ScanPoint[][];
  minorTicks: ScanPoint[][];
  majorTicks: ScanPoint[][];
  sectors: ScanPoint[][];
  beam: ScanPoint[];
  trail: { points: ScanPoint[]; opacity: number }[];
  contacts: RadarPlacedContact[];
  own: ScanPoint[];
  texts: ScanText[];
  markers: RadarPlacedMarker[];
}

export interface RadarLayoutOptions {
  width: number;
  height: number;
  padding?: number;
  /** Beam bearing, degrees: animation passes the moving beam. */
  sweep?: number;
  /** Animated contacts, for example blended between two scans. */
  contacts?: RadarContact[];
}

/** Closed polygon of a circle. */
const circle = (cx: number, cy: number, r: number): ScanPoint[] => arcPoints(cx, cy, r, 0, 360).slice(0, -1);

/** Fit a scope into a width x height box, bearing labels around the rim. */
export function layoutRadar(scan: RadarScan, { width, height, padding = 8, sweep = scan.sweep, contacts = scan.contacts }: RadarLayoutOptions): RadarGeometry {
  if (!isNum(width) || !isNum(height) || width <= 0 || height <= 0) fail('Layout needs a positive width and height.');
  const G = SCAN_MARKER.glyph;
  const sideRoom = RADAR_MAJOR + 4 + 3 * G;
  const vertRoom = RADAR_MAJOR + 4 + G;
  const radius = Math.max(8, Math.min(width - 2 * padding - 2 * sideRoom, height - 2 * padding - 2 * vertRoom) / 2);
  const cx = width / 2;
  const cy = height / 2;
  const head = scan.heading;
  const rings = Array.from({ length: scan.rings }, (_, k) => {
    const r = (radius * (k + 1)) / scan.rings;
    return { r, points: circle(cx, cy, r), outer: k === scan.rings - 1 };
  });
  const crosshair = [0, 90].map((a): ScanPoint[] => [polar(cx, cy, radius, a), polar(cx, cy, radius, a + 180)]);
  const minorTicks: ScanPoint[][] = [];
  const majorTicks: ScanPoint[][] = [];
  const texts: ScanText[] = [];
  for (let b = 0; b < 360; b += 10) {
    const a = b - head;
    const major = b % 30 === 0;
    (major ? majorTicks : minorTicks).push([polar(cx, cy, radius, a), polar(cx, cy, radius + (major ? RADAR_MAJOR : RADAR_MINOR), a)]);
    if (major) {
      const rad = (a * Math.PI) / 180;
      const [x, y] = polar(cx, cy, radius + RADAR_MAJOR + 4 + Math.abs(Math.sin(rad)) * 1.5 * G + Math.abs(Math.cos(rad)) * (G / 2), a);
      texts.push({ name: `bearing-${pad3(b)}`, x, y, text: pad3(b), align: 'center', ink: 'label' });
    }
  }
  // Ring values sit on the left arm of the crosshair, outer ring first. A label that would
  // touch the one outside it, or reach the own-ship mark, is left out.
  let taken = -Infinity;
  for (const { r, outer } of rings.slice().reverse()) {
    const value = (scan.range * r) / radius;
    const text = `${compactValue(value, scan.decimals)}${outer && scan.unit ? ` ${scan.unit}` : ''}`;
    const x = cx - r + 3;
    const right = x + text.length * G;
    if (!outer && (x < taken + G || right > cx - 6)) continue;
    taken = right;
    texts.push({ name: `range-${pad2(Math.round((r / radius) * scan.rings))}`, x, y: cy - 6, text, align: 'left', ink: 'label' });
  }
  const sectors = scan.sectors.map(s => {
    const to = s.to > s.from ? s.to : s.to + 360;
    const outerArc = arcPoints(cx, cy, radius, s.from - head, to - head);
    const innerArc = arcPoints(cx, cy, radius * RADAR_RIM, s.from - head, to - head).reverse();
    return [...outerArc, ...innerArc];
  });
  const beamAngle = sweep - head;
  const centre: ScanPoint = [cx, cy];
  const slice = RADAR_TRAIL / 4;
  const trail = [0.22, 0.14, 0.08, 0.04].map((opacity, q) => ({ opacity, points: [centre, ...arcPoints(cx, cy, radius, beamAngle - (q + 1) * slice, beamAngle - q * slice)] }));
  const placed = contacts.map((c): RadarPlacedContact => {
    const angle = c.bearing - head;
    const [x, y] = polar(cx, cy, radius * Math.min(1, c.range / scan.range), angle);
    return { ...c, x, y, angle };
  });
  const markers = placed.filter(c => c.label !== null).map((c): RadarPlacedMarker => ({ id: c.id, x: c.x, y: c.y, label: c.label ?? '', style: c.style }));
  return {
    module: 'radar',
    width,
    height,
    cx,
    cy,
    radius,
    heading: head,
    sweep,
    rings,
    crosshair,
    minorTicks,
    majorTicks,
    sectors,
    beam: [centre, polar(cx, cy, radius, beamAngle)],
    trail,
    contacts: placed,
    own: [[cx, cy - 5], [cx + 4, cy + 4], [cx, cy + 2], [cx - 4, cy + 4]],
    texts,
    markers,
  };
}

/** Contact glyphs by kind, as closed shapes around each point. */
export const RADAR_GLYPHS: Readonly<Record<RadarKind, (x: number, y: number) => ScanPoint[]>> = Object.freeze({
  contact: (x: number, y: number): ScanPoint[] => [[x - 2, y - 2], [x + 2, y - 2], [x + 2, y + 2], [x - 2, y + 2]],
  target: (x: number, y: number): ScanPoint[] => [[x, y - 5], [x + 5, y], [x, y + 5], [x - 5, y]],
  friend: (x: number, y: number): ScanPoint[] => Array.from({ length: 10 }, (_, k): ScanPoint => polar(x, y, 3.5, k * 36)),
  unknown: (x: number, y: number): ScanPoint[] => [[x, y - 4.5], [x + 4, y + 3], [x - 4, y + 3]],
});

const glyphData = (contacts: RadarPlacedContact[], kind: RadarKind): string => polyData(contacts.filter(c => c.kind === kind).map(c => RADAR_GLYPHS[kind](c.x, c.y)));

/**
 * Drawing layers in paint order: sectors, rings, crosshair, ticks, the beam's afterglow
 * and beam, contacts by kind, then the own-ship mark at the centre.
 */
export function radarArt(geo: RadarGeometry): ScanArt {
  const inner = geo.rings.filter(r => !r.outer).map(r => r.points);
  const outer = geo.rings.filter(r => r.outer).map(r => r.points);
  const layers: ScanLayer[] = [
    { name: 'sectors', d: polyData(geo.sectors), fill: 'dither25', stroke: 'back', width: 1 },
    { name: 'rings', d: polyData(inner), stroke: 'back', width: 1 },
    { name: 'ring-outer', d: polyData(outer), stroke: 'plinth', width: 1.5 },
    { name: 'crosshair', d: segData(geo.crosshair), stroke: 'axis', width: 1, dash: [2, 3] },
    { name: 'ticks-minor', d: segData(geo.minorTicks), stroke: 'axis', width: 1 },
    { name: 'ticks-major', d: segData(geo.majorTicks), stroke: 'plinth', width: 1 },
    ...geo.trail.map((t, q): ScanLayer => ({ name: `beam-trail-${q + 1}`, d: pathData(t.points, true), fill: 'scan', opacity: t.opacity })),
    { name: 'beam', d: pathData(geo.beam), stroke: 'scan', width: 1.5, glow: 'line' },
    { name: 'friends', d: glyphData(geo.contacts, 'friend'), stroke: 'front', width: 1 },
    { name: 'unknowns', d: glyphData(geo.contacts, 'unknown'), stroke: 'front', width: 1, join: 'round' },
    { name: 'contacts', d: glyphData(geo.contacts, 'contact'), fill: 'front' },
    { name: 'targets', d: glyphData(geo.contacts, 'target'), stroke: 'scan', width: 1.5, glow: 'line', join: 'round' },
    { name: 'target-dots', d: dotData(geo.contacts.filter(c => c.kind === 'target').map((c): ScanPoint => [c.x, c.y]), 2), fill: 'scan' },
    { name: 'own-ship', d: pathData(geo.own, true), fill: 'plinth' },
  ];
  return { width: geo.width, height: geo.height, layers: drawable(layers), texts: geo.texts, markers: geo.markers };
}
