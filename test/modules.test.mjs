import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from '../src/scan-core.ts';
import * as contour from '../src/contour.ts';
import * as bars from '../src/bar-grid.ts';
import * as radar from '../src/ring-scanner.ts';
import * as volume from '../src/volume-cube.ts';
import * as scan from '../src/scan.ts';
import { SCAN_PRESETS, presetById, presetsFor } from '../src/presets.ts';
import { heightsFromNoise as terrainOf } from '../src/terrain.ts';
import { assertClean, hueSat, artPoints } from './helpers.mjs';

const SIZES = [[640, 380], [614, 310], [400, 240], [1200, 400], [320, 320]];

/* -------------------------------------------------------------- registry */

test('every module has presets, and every preset validates, lays out and exports', () => {
  for (const m of scan.SCAN_MODULES) assert.ok(presetsFor(m.id).length >= 2, `${m.id} presets`);
  assert.equal(new Set(SCAN_PRESETS.map(p => p.id)).size, SCAN_PRESETS.length, 'preset ids are unique');
  for (const preset of SCAN_PRESETS) {
    const data = scan.normalizeScan(preset.data);
    assert.equal(data.module, preset.module, preset.id);
    const art = scan.scanArt(scan.layoutScan(data, { width: 640, height: 380 }));
    assert.ok(art.layers.length > 0, `${preset.id} layers`);
    for (const l of art.layers) assert.match(l.d, /^M[-\d. LZM]+$/, `${preset.id} ${l.name}`);
    assert.equal(new Set(art.layers.map(l => l.name)).size, art.layers.length, `${preset.id} layer names are unique`);
    const svg = scan.scanToSVG(preset.data, { width: 640, height: 380 });
    assert.ok(svg.startsWith('<svg') && svg.endsWith('</svg>'), `${preset.id} svg`);
    assert.equal((core.artLayersSVG(art).match(/<path /g) || []).length, art.layers.length, `${preset.id} import svg`);
  }
});

test('footer captions of every preset are the 2.0 captions', () => {
  const v20 = {
    classic: ['SURFACE', 'SCAN ROW 12', 'X 00-40 / Y 00-21 / Z 0.0-1.0'],
    signal: ['SURFACE', null, 'X 00-47 / Y 00-15 / Z 2.0-54.5'],
    sector: ['SURFACE', 'SCAN ROW 06', 'X 00-47 / Y 00-23 / Z 0.0-1.0'],
    dunes: ['SURFACE', null, 'X 00-47 / Y 00-23 / Z 0.0-1.2'],
    ridges: ['SURFACE', 'SCAN ROW 08', 'X 00-43 / Y 00-21 / Z 0.0-1.7'],
    survey: ['CONTOURS 9', 'SCAN ROW 12', 'X 00-40 / Y 00-21 / Z 0.0-1.0'],
    highland: ['CONTOURS 9', null, 'X 00-47 / Y 00-29 / Z 0.5-1.2'],
    load: ['BARS 8X12', 'SCAN ROW 03', 'COLS A-L / ROWS 00-07 / Z 0-100'],
    blocks: ['BARS 8X16', null, 'COLS A-P / ROWS 00-07 / Z 2.0-54.5'],
    perimeter: ['CONTACTS 10', 'BEAM 058', 'RANGE 2.0 KM / HDG 000'],
    intercept: ['CONTACTS 6', 'BEAM 300', 'RANGE 40.0 NM / HDG 030'],
    clusters: ['POINTS 160', null, 'X 0.0-1.0 / Y 0.0-1.0 / Z 0.0-1.0'],
    helix: ['POINTS 120', null, 'X 0.0-1.0 / Y 0.0-1.0 / Z 0.0-1.0'],
  };
  assert.deepEqual(Object.keys(v20), SCAN_PRESETS.map(p => p.id));
  for (const p of SCAN_PRESETS) {
    const [primary, secondary, axes] = v20[p.id];
    assert.deepEqual(scan.scanCaption(scan.normalizeScan(p.data)), { primary, secondary, axes }, p.id);
  }
});

test('footer captions: the Surface Plot wording, one precision per range, rows from the back', () => {
  const caption = id => scan.scanCaption(scan.normalizeScan(presetById(id).data));
  assert.deepEqual(caption('classic'), { primary: 'SURFACE', secondary: 'SCAN ROW 12', axes: 'X 00-40 / Y 00-21 / Z 0.0-1.0' });
  assert.deepEqual(caption('load'), { primary: 'BARS 8X12', secondary: 'SCAN ROW 03', axes: 'COLS A-L / ROWS 00-07 / Z 0-100' });
  assert.deepEqual(caption('perimeter'), { primary: 'CONTACTS 10', secondary: 'BEAM 058', axes: 'RANGE 2.0 KM / HDG 000' });
  assert.equal(caption('survey').primary, 'CONTOURS 9');
  assert.equal(caption('clusters').secondary, null);
});

test('module field: terrain by default, unknown names refused', () => {
  assert.equal(scan.moduleOf({ heights: [[0, 1], [1, 0]] }), 'terrain');
  assert.equal(scan.normalizeScan({ heights: [[0, 1], [1, 0]] }).module, 'terrain');
  assert.equal(scan.moduleOf({ module: 'radar' }), 'radar');
  assert.throws(() => scan.moduleOf({ module: 'sonar' }), /Unknown module "sonar"/);
});

test('every preset draws inside its box at many sizes, flags included', () => {
  for (const preset of SCAN_PRESETS) {
    const data = scan.normalizeScan(preset.data);
    for (const [w, h] of SIZES) {
      const art = scan.scanArt(scan.layoutScan(data, { width: w, height: h }));
      for (const [x, y] of artPoints(art)) {
        assert.ok(x >= -0.6 && x <= w + 0.6 && y >= -0.6 && y <= h + 0.6, `${preset.id} ${w}x${h}: point ${x}, ${y}`);
      }
      for (const t of art.texts) {
        const half = (t.text.length * core.SCAN_MARKER.glyph) / 2;
        const left = t.align === 'left' ? t.x : t.align === 'right' ? t.x - 2 * half : t.x - half;
        assert.ok(left >= -0.6 && left + 2 * half <= w + 0.6 && t.y - 4 >= -0.6 && t.y + 4 <= h + 0.6, `${preset.id} ${w}x${h}: text ${t.name} at ${t.x}, ${t.y}`);
      }
      const boxes = core.placeMarkers(art.markers, mk => mk.label.length * core.SCAN_MARKER.glyph, { width: w });
      boxes.forEach((b, i) => assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.w <= w + 0.01, `${preset.id} ${w}x${h}: tag ${i} outside`));
      assertClean(art.markers, boxes, `${preset.id} ${w}x${h}`);
    }
  }
});

/* --------------------------------------------------------------- contour */

test('marching squares: a peak makes a closed ring, a ramp an open line, a saddle splits', () => {
  const peak = [
    [0, 0, 0, 0, 0],
    [0, 0.2, 0.4, 0.2, 0],
    [0, 0.4, 1, 0.4, 0],
    [0, 0.2, 0.4, 0.2, 0],
    [0, 0, 0, 0, 0],
  ];
  const ring = contour.contourPaths(peak, 0.5);
  assert.equal(ring.length, 1);
  assert.equal(ring[0].closed, true);
  assert.equal(ring[0].points.length, 4);
  for (const [x, y] of ring[0].points) assert.ok(Math.hypot(x - 2, y - 2) < 1, `ring point ${x}, ${y}`);
  const ramp = contour.contourPaths([[0, 0.5, 1], [0, 0.5, 1], [0, 0.5, 1]], 0.25);
  assert.equal(ramp.length, 1);
  assert.equal(ramp[0].closed, false);
  assert.deepEqual(ramp[0].points.map(([x]) => x), [0.5, 0.5, 0.5]);
  assert.equal(contour.contourPaths([[1, 0], [0, 1]], 0.5).length, 2);
  assert.equal(contour.contourPaths([[0, 0], [0, 0]], 0.5).length, 0);
});

test('contour levels: count, list in data units, and readable errors', () => {
  const base = { module: 'contour', heights: [[0, 10, 0], [10, 20, 10], [0, 10, 0]] };
  assert.equal(contour.normalizeContour(base).levels.length, 8);
  assert.deepEqual(contour.normalizeContour({ ...base, levels: [5, 15] }).levels, [0.25, 0.75]);
  assert.equal(contour.normalizeContour({ ...base, levels: 3 }).levels.length, 3);
  assert.throws(() => contour.normalizeContour({ ...base, levels: [5, 25] }), /must be inside the domain/);
  assert.throws(() => contour.normalizeContour({ ...base, levels: [15, 5] }), /must go up/);
  assert.throws(() => contour.normalizeContour({ ...base, levels: 40 }), /"levels" must be between 2 and 24/);
  const geo = contour.layoutContour(contour.normalizeContour({ ...base, levels: 4, majorEvery: 2 }), { width: 300, height: 200 });
  assert.deepEqual(geo.lines.map(l => l.major), [false, true, false, true]);
  assert.ok(geo.lines.every(l => l.paths.length >= 1));
});

test('contour map lines up with the terrain grid: row 0 on top', () => {
  const geo = contour.layoutContour(contour.normalizeContour(presetById('survey').data), { width: 640, height: 380 });
  const [a, b] = geo.markers;
  assert.ok(a.y < b.y, 'marker on row 9 sits above marker on row 15');
  assert.ok(Math.abs(a.x - (geo.frame.x + 14 * geo.cell)) < 1e-6);
  assert.ok(geo.scanLine && Math.abs(geo.scanLine[0][1] - (geo.frame.y + 12 * geo.cell)) < 1e-6);
});

/* ------------------------------------------------------------------ bars */

test('bars: grouping by mean or max, scan row and markers count bars', () => {
  const grid = Array.from({ length: 6 }, (_, r) => Array.from({ length: 8 }, (_, c) => r * 8 + c));
  const mean = bars.normalizeBars({ heights: grid, bars: { rows: 3, cols: 4 } });
  assert.equal(mean.rows, 3);
  assert.equal(mean.cols, 4);
  assert.equal(mean.raw[0][0], (0 + 1 + 8 + 9) / 4);
  const max = bars.normalizeBars({ heights: grid, bars: { rows: 3, cols: 4, aggregate: 'max' } });
  assert.equal(max.raw[2][3], 47);
  assert.equal(bars.normalizeBars({ heights: grid }).rows, 6);
  assert.equal(bars.normalizeBars({ heights: grid, scanRow: 2, bars: { rows: 3, cols: 4 } }).scanRow, 2);
  assert.throws(() => bars.normalizeBars({ heights: grid, scanRow: 4, bars: { rows: 3, cols: 4 } }), /"scanRow" must be between 0 and 2/);
  assert.throws(() => bars.normalizeBars({ heights: grid, bars: { rows: 9 } }), /bars.rows must be between 1 and 6/);
  assert.throws(() => bars.normalizeBars({ heights: grid, bars: { aggregate: 'sum' } }), /"mean" or "max"/);
  const flagged = bars.normalizeBars({ heights: grid, bars: { rows: 3, cols: 4 }, markers: [{ row: 2, col: 3, label: '{letter} {value}' }] });
  // Bar (2, 3) groups rows 4 and 5, columns 6 and 7: 38, 39, 46 and 47.
  assert.equal(flagged.markers[0].label, 'A 42.5');
});

test('bars in one row never overlap, so each row can be one layer', () => {
  for (const preset of presetsFor('bars')) {
    const geo = bars.layoutBars(bars.normalizeBars(preset.data), { width: 640, height: 380 });
    assert.equal(geo.bars.length, geo.rows * geo.cols);
    for (let t = 0; t < geo.rows; t++) {
      const row = geo.bars.filter(b => b.row === t).sort((a, b) => a.col - b.col);
      for (let i = 1; i < row.length; i++) {
        const right = Math.max(...row[i - 1].silhouette.map(p => p[0]));
        const left = Math.min(...row[i].silhouette.map(p => p[0]));
        assert.ok(right < left, `${preset.id} row ${t}: bars ${i - 1} and ${i} overlap`);
      }
    }
  }
});

test('bar tops are shaded by value in four dither steps', () => {
  const geo = bars.layoutBars(bars.normalizeBars({ heights: [[0, 0.3, 0.6, 1], [0, 0.3, 0.6, 1]], domain: [0, 1] }), { width: 400, height: 240 });
  assert.deepEqual(geo.bars.slice(0, 4).map(b => b.shade), ['rowFill', 'dither25', 'dither50', 'front']);
  const art = bars.barArt(geo);
  assert.ok(art.layers.some(l => l.fill === 'dither25') && art.layers.some(l => l.fill === 'dither50'));
  assert.ok(core.artToSVG(art).includes('id="hs-dither25"'));
});

/* ----------------------------------------------------------------- radar */

test('radar: compass bearings, heading turns the scope, range clamps at the rim', () => {
  const data = radar.normalizeRadar({ range: 2, contacts: [{ bearing: 0, range: 1 }, { bearing: 90, range: 2 }, { bearing: 180, range: 9 }] });
  const geo = radar.layoutRadar(data, { width: 400, height: 400 });
  const [n, e, s] = geo.contacts;
  assert.ok(Math.abs(n.x - geo.cx) < 1e-9 && Math.abs(n.y - (geo.cy - geo.radius / 2)) < 1e-9, 'north is up');
  assert.ok(Math.abs(e.x - (geo.cx + geo.radius)) < 1e-9 && Math.abs(e.y - geo.cy) < 1e-9, 'east is right');
  assert.ok(Math.abs(s.y - (geo.cy + geo.radius)) < 1e-9, 'beyond range sits on the rim');
  const turned = radar.layoutRadar(radar.normalizeRadar({ range: 2, heading: 90, contacts: [{ bearing: 90, range: 1 }] }), { width: 400, height: 400 });
  assert.ok(Math.abs(turned.contacts[0].x - turned.cx) < 1e-9 && turned.contacts[0].y < turned.cy, 'heading 90 puts east at the top');
  assert.equal(geo.texts.filter(t => t.name.startsWith('bearing-')).length, 12);
  assert.equal(geo.minorTicks.length + geo.majorTicks.length, 36);
});

test('radar: labels, defaults and readable errors', () => {
  const data = radar.normalizeRadar({ unit: 'km', contacts: [{ id: 'T1', bearing: 7.4, range: 1.35, kind: 'target', label: '{id} {bearing} {range} {kind} {letter}' }, { bearing: 365, range: 0.2 }] });
  assert.equal(data.contacts[0].label, 'T1 007 1.4 TARGET A');
  assert.equal(data.contacts[0].style, 'solid');
  assert.equal(data.contacts[1].bearing, 5);
  assert.equal(data.contacts[1].id, 'C02');
  assert.equal(data.range, 1.5);
  assert.equal(data.unit, 'KM');
  assert.throws(() => radar.normalizeRadar({ contacts: [{ range: 1 }] }), /Contact 1 needs a bearing/);
  assert.throws(() => radar.normalizeRadar({ contacts: [{ bearing: 1, range: -1 }] }), /range of 0 or more/);
  assert.throws(() => radar.normalizeRadar({ contacts: [{ bearing: 1, range: 1, kind: 'ship' }] }), /kind must be/);
  const many = Array.from({ length: 9 }, (_, k) => ({ bearing: k * 10, range: 1, label: 'X' }));
  assert.throws(() => radar.normalizeRadar({ contacts: many }), /Label at most 8 contacts/);
  assert.throws(() => radar.normalizeRadar({ range: 0 }), /"range" must be a positive number/);
});

test('radar ring labels never collide, even in a small scope', () => {
  for (const id of ['perimeter', 'intercept']) {
    for (const [w, h] of [[420, 250], [320, 200], [900, 600]]) {
      const geo = radar.layoutRadar(radar.normalizeRadar(presetById(id).data), { width: w, height: h });
      const spans = geo.texts.filter(t => t.name.startsWith('range-')).map(t => [t.x, t.x + t.text.length * core.SCAN_MARKER.glyph]).sort((a, b) => a[0] - b[0]);
      assert.ok(spans.length >= 1, `${id} ${w}x${h}: the outer ring keeps its label`);
      for (let k = 1; k < spans.length; k++) {
        assert.ok(spans[k][0] >= spans[k - 1][1] + core.SCAN_MARKER.glyph - 1e-9, `${id} ${w}x${h}: labels ${k - 1} and ${k} touch`);
        assert.ok(spans[k][1] <= geo.cx - 6 + 1e-9, `${id} ${w}x${h}: label ${k} reaches the centre`);
      }
    }
  }
});

test('radar: ranges of 10,000 or more read compact on the rings and in the caption', () => {
  // The sales sample maps revenue to range: 150000.0 on the rim read as a run of zeros.
  const data = radar.normalizeRadar({ range: 150000, unit: '$', contacts: [{ bearing: 0, range: 14600 }, { bearing: 90, range: 120000 }] });
  const rings = radar.layoutRadar(data, { width: 640, height: 380 }).texts.filter(t => t.name.startsWith('range-')).map(t => t.text);
  assert.equal(rings[0], '150K $', 'the outer ring');
  for (const s of rings.slice(1)) assert.ok(['37.5K', '75K', '113K'].includes(s), s);
  assert.equal(scan.scanCaption(data).axes, 'RANGE 150K $ / HDG 000');
  assert.equal(scan.scanCaption(radar.normalizeRadar({ range: 2500, contacts: [] })).axes, 'RANGE 2500 / HDG 000', 'below 10,000 as before');
});

test('noise falloff fades the edges to zero', () => {
  const h = terrainOf({ type: 'noise', rows: 10, cols: 20, seed: 3, falloff: 0.2 });
  for (const v of [...h[0], ...h[9], ...h.map(r => r[0]), ...h.map(r => r[19])]) assert.equal(v, 0);
  assert.ok(h[5][10] > 0);
});

test('radar art: every kind has its own glyph layer, the beam follows the sweep', () => {
  const geo = radar.layoutRadar(radar.normalizeRadar(presetById('perimeter').data), { width: 640, height: 380, sweep: 120 });
  const names = radar.radarArt(geo).layers.map(l => l.name);
  for (const name of ['sectors', 'rings', 'ring-outer', 'ticks-major', 'beam', 'friends', 'unknowns', 'contacts', 'targets', 'own-ship']) assert.ok(names.includes(name), name);
  const [cx, cy] = geo.beam[0];
  const [bx, by] = geo.beam[1];
  assert.ok(Math.abs(Math.atan2(bx - cx, cy - by) * (180 / Math.PI) - 120) < 1e-6, 'beam at bearing 120');
});

/* ---------------------------------------------------------------- volume */

test('volume sources are deterministic and sized; points can come as data', () => {
  const a = volume.normalizeVolume({ source: { type: 'clusters', seed: 2, count: 50 } });
  assert.equal(a.points.length, 50);
  assert.deepEqual(a.points, volume.normalizeVolume({ source: { type: 'clusters', seed: 2, count: 50 } }).points);
  assert.ok(a.points.every(p => [p.x, p.y, p.z, p.value].every(v => v >= 0 && v <= 1)));
  assert.equal(volume.normalizeVolume({ source: { type: 'helix', count: 30 } }).points.length, 30);
  const own = volume.normalizeVolume({ points: [{ x: 10, y: 0, z: 5 }, { x: 20, y: 10, z: 15, label: 'TOP {z}' }] });
  assert.deepEqual([own.points[0].x, own.points[1].x, own.points[1].z], [0, 1, 1]);
  assert.equal(own.points[0].raw, 5, 'value defaults to z');
  assert.equal(own.points[1].label, 'TOP 15.0');
  assert.throws(() => volume.normalizeVolume({ points: [{ x: 1, y: 2 }] }), /needs numeric x, y and z/);
  assert.throws(() => volume.normalizeVolume({ source: { type: 'cloud' } }), /Use "clusters" or "helix"/);
  assert.throws(() => volume.normalizeVolume({}), /Add "points"/);
  assert.throws(() => volume.normalizeVolume({ points: [{ x: 0, y: 0, z: 0 }], domain: { x: [1, 0] } }), /domain.x must be/);
});

test('volume flags: auto picks separate high points', () => {
  const v = volume.normalizeVolume(presetById('clusters').data);
  const flagged = v.points.filter(p => p.label !== null);
  assert.equal(flagged.length, 2);
  assert.ok(Math.hypot(flagged[0].x - flagged[1].x, flagged[0].y - flagged[1].y, flagged[0].z - flagged[1].z) > 0.18);
  assert.match(flagged[0].label ?? '', /^CL-[AB] \d+$/);
});

test('volume layout: back walls follow the yaw, the scale ignores it, points run far to near', () => {
  const v = volume.normalizeVolume(presetById('clusters').data);
  const a = volume.layoutVolume(v, { width: 640, height: 380, yaw: 35 });
  const b = volume.layoutVolume(v, { width: 640, height: 380, yaw: 125 });
  assert.equal(a.scale, b.scale);
  assert.equal(a.frontEdges.length, 3);
  assert.equal(a.backEdges.length, 5);
  for (let k = 1; k < a.points.length; k++) assert.ok(a.points[k - 1].depth >= a.points[k].depth);
  assert.notDeepEqual(a.frontEdges, b.frontEdges);
  const sliced = volume.layoutVolume(v, { width: 640, height: 380, slice: 0.5 });
  assert.ok(volume.volumeArt(sliced).layers.some(l => l.name === 'scan-plane'));
  assert.ok(!volume.volumeArt(a).layers.some(l => l.name === 'scan-plane'));
});

/* ---------------------------------------------------------------- themes */

test('eight schemes, each a single hue; LCD Positive is reflective', () => {
  const ids = Object.keys(core.SCAN_THEMES);
  assert.deepEqual(ids, ['iceMono', 'phosphorMono', 'amberMono', 'vfdTeal', 'nightRed', 'uvViolet', 'p4White', 'lcdPositive']);
  for (const [id, theme] of Object.entries(core.SCAN_THEMES)) {
    const colours = Object.entries(theme).filter(([, v]) => typeof v === 'string' && v.startsWith('#'));
    for (const [, v] of colours) assert.match(v, /^#[0-9A-F]{6}$/, `${id}: ${v}`);
    const hues = colours.map(([, v]) => hueSat(v)).filter(c => c.s >= 0.15).map(c => c.h);
    for (const h of hues) {
      const gap = Math.abs(((h - hues[0] + 540) % 360) - 180);
      assert.ok(gap <= 12, `${id}: hue ${h.toFixed(1)} is ${gap.toFixed(1)} degrees from ${hues[0].toFixed(1)}`);
    }
  }
  assert.ok(Object.values(core.SCAN_THEMES).every(t => t.lit === (t.name !== 'LCD Positive')));
  // The ramps behind the schemes are single-hue too, every step, as the Figma variables hold them.
  for (const [id, ramp] of Object.entries(core.SCAN_RAMPS)) {
    const hues = Object.values(ramp).map(hueSat).filter(c => c.s >= 0.15).map(c => c.h);
    for (const h of hues) assert.ok(Math.abs(((h - hues[0] + 540) % 360) - 180) <= 12, `${id} ramp: hue ${h.toFixed(1)} against ${hues[0].toFixed(1)}`);
    assert.deepEqual(Object.keys(ramp), ['100', '200', '300', '400', '500', '600', '700', '800', '900', 'halo', '950'].sort((a, b) => (a === 'halo' ? 1 : b === 'halo' ? -1 : Number(a) - Number(b))), `${id} ramp steps`);
  }
  assert.equal(core.SCAN_THEMES.iceMono.front, core.SCAN_RAMPS.iceMono[400]);
  assert.ok(Object.values(core.SCAN_THEMES.p4White).every(v => typeof v !== 'string' || !v.startsWith('#') || hueSat(v).s === 0), 'P4 White has no hue');
});

test('static SVG: level and upright glowing lines keep a filter region they fit in', () => {
  // A region in the layer's own units is as thin as a level line, so the glow hid the survey scan
  // line, the intercept beam (sweep 300, heading 30: due left) and flat front rows.
  const wide = /<filter id="hs-(soft|line)-wide" filterUnits="userSpaceOnUse" x="0" y="0" width="640" height="380">/g;
  for (const [id, layer] of [['survey', 'M 33 216.9 L 630 216.9'], ['intercept', null], ['dunes', null]]) {
    const svg = scan.scanToSVG(presetById(id).data, { width: 640, height: 380 });
    assert.equal((svg.match(wide) || []).length, 2, `${id}: the wide regions are defined`);
    assert.ok(/filter="url\(#hs-(soft|line)-wide\)"/.test(svg), `${id}: a thin layer uses one`);
    if (layer) assert.ok(svg.includes(`<path d="${layer}" fill="none" stroke="#F2F7FF" stroke-width="1.5" filter="url(#hs-line-wide)"/>`), `${id}: the scan line`);
  }
  // Layers with height keep their own region, and a plain module defines no wide one.
  const classic = scan.scanToSVG(presetById('classic').data, { width: 640, height: 380 });
  assert.ok(!classic.includes('-wide') && classic.includes('filter="url(#hs-line)"'));
  assert.ok(!scan.scanToSVG(presetById('survey').data, { width: 640, height: 380 }, 'lcdPositive').includes('<filter'), 'no glow, no filters');
});

test('themes resolve by name or as partial objects; reflective schemes draw no glow', () => {
  const ice = core.resolveTheme('iceMono');
  assert.equal(ice.front, '#9CC6FF');
  assert.equal(ice.background, '#05080D');
  assert.equal(core.resolveTheme({ front: '#FFFFFF' }).back, '#4B88DD');
  assert.throws(() => core.resolveTheme('neon'), /Unknown theme/);
  assert.deepEqual(core.hexToRgb01('#FF0080'), { r: 1, g: 0, b: 128 / 255 });
  const art = scan.scanArt(scan.layoutScan(scan.normalizeScan(presetById('classic').data), { width: 640, height: 380 }));
  assert.ok(core.artToSVG(art, 'vfdTeal').includes('<filter'));
  assert.ok(!core.artToSVG(art, 'lcdPositive').includes('<filter'));
});

/* ------------------------------------------------------------ 2.1: tints */

const shoelace = poly => poly.reduce((s, [x, y], k) => s + x * poly[(k + 1) % poly.length][1] - poly[(k + 1) % poly.length][0] * y, 0);

test('contour tints: the ground over two lines, clockwise, cut exactly where the lines run', () => {
  const rand = core.mulberry32(9);
  const grid = Array.from({ length: 9 }, () => Array.from({ length: 13 }, () => rand()));
  for (const level of [0.2, 0.5, 0.8]) {
    const polys = contour.contourRegion(grid, level);
    assert.ok(polys.length > 0, `region at ${level}`);
    const onLine = new Set(contour.contourPaths(grid, level).flatMap(p => p.points.map(([x, y]) => `${x},${y}`)));
    for (const poly of polys) {
      assert.ok(shoelace(poly) > 0, 'clockwise on screen');
      for (const [x, y] of poly) {
        assert.ok(x >= 0 && x <= 12 && y >= 0 && y <= 8, `inside the grid: ${x}, ${y}`);
        // A vertex is a grid corner at or above the level, or a crossing of the line itself.
        if (Number.isInteger(x) && Number.isInteger(y) && grid[y][x] >= level) continue;
        assert.ok(onLine.has(`${x},${y}`), `vertex ${x}, ${y} sits on the level ${level} line`);
      }
    }
  }
  // Full cells merge along the row; saddles follow contourPaths' centre rule.
  assert.deepEqual(contour.contourRegion([[1, 1, 1], [1, 1, 1]], 0.5), [[[0, 0], [2, 0], [2, 1], [0, 1]]]);
  assert.equal(contour.contourRegion([[1, 0], [0, 1]], 0.5).length, 1, 'a high centre joins the two high corners');
  assert.equal(contour.contourRegion([[1, 0], [0, 1]], 0.6).length, 2, 'a low centre leaves two triangles');
  assert.deepEqual(contour.contourRegion([[0, 0], [0, 0]], 0.5), []);
});

test('survey tints: two layers after the grid dots, on the first two major lines, inside the frame', () => {
  const geo = contour.layoutContour(contour.normalizeContour(presetById('survey').data), { width: 640, height: 380 });
  const art = contour.contourArt(geo);
  const names = art.layers.map(l => l.name);
  assert.deepEqual(names.slice(0, 4), ['grid-dots', 'tint-25', 'tint-50', 'ticks']);
  const [t25, t50] = ['tint-25', 'tint-50'].map(n => art.layers.find(l => l.name === n));
  assert.deepEqual([t25.fill, t25.item, t25.stroke, t25.glow], ['dither25', 2, undefined, undefined], 'levels 9, majors every 3: lines 3 and 6');
  assert.deepEqual([t50.fill, t50.item], ['dither50', 5]);
  const { x, y, w, h } = geo.frame;
  for (const l of [t25, t50]) {
    const pts = artPoints({ layers: [l] });
    assert.ok(pts.length > 0, `${l.name} is not empty`);
    for (const [px, py] of pts) assert.ok(px >= x - 0.06 && px <= x + w + 0.06 && py >= y - 0.06 && py <= y + h + 0.06, `${l.name} point ${px}, ${py}`);
  }
  // Without two majors, a third and two thirds of the way up.
  const even = contour.layoutContour(contour.normalizeContour({ ...presetById('survey').data, levels: 9, majorEvery: 0 }), { width: 640, height: 380 });
  assert.deepEqual(even.tints.map(t => t.index), [3, 6]);
  const few = contour.layoutContour(contour.normalizeContour({ ...presetById('survey').data, levels: 2, majorEvery: 4 }), { width: 640, height: 380 });
  assert.deepEqual(few.tints.map(t => t.index), [1, 2]);
});

/* ------------------------------------------------------- 2.1: peak tier */

test('volume peak tier: the top values by rank plus flagged points; stems and wall shadows for the tier only', () => {
  const v = volume.normalizeVolume(presetById('clusters').data);
  const tier = volume.volumePeakSet(v.points);
  const top = v.points.map((_p, i) => i).sort((a, b) => v.points[b].value - v.points[a].value || a - b).slice(0, 19);
  const flaggedOutside = v.points.map((p, i) => (p.label !== null && !top.includes(i) ? i : -1)).filter(i => i >= 0);
  assert.equal(tier.size, 19 + flaggedOutside.length);
  for (const i of top) assert.ok(tier.has(i));
  v.points.forEach((p, i) => p.label !== null && assert.ok(tier.has(i), `flagged point ${i}`));
  const geo = volume.layoutVolume(v, { width: 640, height: 380 });
  assert.equal(geo.stems.length, tier.size);
  assert.equal(geo.wallShadows.length, 2 * tier.size);
  assert.equal(geo.floorShadows.length, 160, 'the floor maps every point');
  const art = volume.volumeArt(geo);
  assert.deepEqual(art.layers.map(l => l.name), ['wall-grid', 'floor', 'back-edges', 'wall-shadows', 'floor-shadows', 'stems', 'points-far', 'points-near', 'points-peak', 'front-edges']);
  assert.equal((art.layers.find(l => l.name === 'points-peak').d.match(/M/g) || []).length, tier.size);
  // Up to 8 points all are peaks; else 12 percent, 8 at least and 32 at most, plus flags.
  const tierOf = count => volume.volumePeakSet(volume.normalizeVolume({ source: { type: 'helix', count } }).points).size;
  assert.equal(volume.volumePeakSet(volume.normalizeVolume({ points: Array.from({ length: 6 }, (_, k) => ({ x: k, y: 0, z: k })) }).points).size, 6);
  assert.deepEqual([tierOf(9), tierOf(40), tierOf(100), tierOf(256)], [8, 8, 12, 31]);
});

/* ------------------------------------------------------- 2.1: keep-clear */

const tagsOf = (art, avoid) => core.placeMarkers(art.markers, mk => mk.label.length * core.SCAN_MARKER.glyph, { width: art.width, avoid });
const presetArt = (id, w = 640, h = 380) => scan.scanArt(scan.layoutScan(scan.normalizeScan(presetById(id).data), { width: w, height: h }));
const meets = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

test('keep-clear: labels and keepClear layers become rectangles flags avoid', () => {
  const art = presetArt('survey');
  const rects = core.keepClearRects(art);
  assert.equal(rects.length, art.texts.length + 1, 'every label and the scan line');
  const t = art.texts[0];
  const b = core.textBox(t, 1);
  assert.deepEqual([rects[0].w, rects[0].h, b.w, b.h], [t.text.length * 8 + 2, 10, t.text.length * 8 + 2, 10]);
  const line = rects[rects.length - 1];
  const [x0, y0, x1] = art.layers.find(l => l.name === 'scan-line').d.match(/-?[\d.]+/g).map(Number);
  assert.deepEqual([line.x, line.y, line.w, line.h].map(v => Math.round(v * 10) / 10), [x0 - 2, y0 - 2, Math.round((x1 - x0 + 4) * 10) / 10, 4]);
});

test('keep-clear: survey flags clear the scan line, perimeter flags clear the 300 label, classic flags unchanged', () => {
  const survey = presetArt('survey');
  const band = core.keepClearRects(survey).pop();
  for (const [i, box] of tagsOf(survey, core.keepClearRects(survey)).entries()) assert.ok(!meets(box, band), `survey tag ${i} crosses the scan line`);
  const perimeter = presetArt('perimeter');
  const label300 = core.textBox(perimeter.texts.find(t => t.name === 'bearing-300'));
  for (const [i, box] of tagsOf(perimeter, core.keepClearRects(perimeter)).entries()) assert.ok(!meets(box, label300), `perimeter tag ${i} covers 300`);
  const classic = presetArt('classic');
  assert.deepEqual(core.keepClearRects(classic), []);
  assert.deepEqual(tagsOf(classic, core.keepClearRects(classic)), tagsOf(classic));
  assert.deepEqual(tagsOf(classic, []), core.placeMarkers(classic.markers, mk => mk.label.length * 8, { width: 640 }));
});

test('keep-clear never costs a clean flag layout', () => {
  for (const preset of SCAN_PRESETS) {
    for (const [w, h] of SIZES) {
      const art = presetArt(preset.id, w, h);
      const boxes = tagsOf(art, core.keepClearRects(art));
      boxes.forEach((b, i) => assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.w <= w + 0.01, `${preset.id} ${w}x${h}: tag ${i} outside`));
      assertClean(art.markers, boxes, `${preset.id} ${w}x${h} keep-clear`);
    }
  }
  // Ridge range with long axis names in a small box: dodging the z name would put the two tags
  // on each other, so they keep their plain spots.
  const ridges = scan.scanArt(scan.layoutScan(scan.normalizeScan({ ...presetById('ridges').data, axes: { x: 'LONGITUDE 12', y: 'LATITUDE ABC', z: 'PRICE $M 123' } }), { width: 400, height: 240 }));
  const dodged = tagsOf(ridges, core.keepClearRects(ridges));
  assertClean(ridges.markers, dodged, 'ridges 400x240');
  assert.deepEqual(dodged, tagsOf(ridges));
});

test('keep-clear: two tags move together to clear a label, and still never meet', () => {
  // Tag 1's first spot is on the label; its clear spot a step up needs tag 0 to flip left first.
  const cases = [
    { markers: [{ x: 140, y: 170 }, { x: 190, y: 190 }], widths: [72, 48], avoid: [{ x: 160, y: 150, w: 40, h: 8 }, { x: 60, y: 30, w: 32, h: 8 }, { x: 60, y: 100, w: 48, h: 8 }] },
    { markers: [{ x: 340, y: 130 }, { x: 310, y: 150 }], widths: [56, 64], avoid: [{ x: 340, y: 140, w: 56, h: 8 }, { x: 200, y: 120, w: 24, h: 8 }] },
  ];
  for (const [k, { markers, widths, avoid }] of cases.entries()) {
    const boxes = core.placeMarkers(markers, (_mk, i) => widths[i], { width: 400, avoid });
    assertClean(markers, boxes, `case ${k}`);
    boxes.forEach((b, i) => assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.w <= 400 && avoid.every(r => !meets(b, r)), `case ${k}: tag ${i} on a label`));
  }
  // Without labels to dodge, the plain spots are unchanged.
  assert.deepEqual(core.placeMarkers(cases[0].markers, (_mk, i) => cases[0].widths[i], { width: 400 }).map(b => [b.side, b.level]), [['right', 0], ['right', 0]]);
});

/* --------------------------------------------------------- 2.1: renderer */

test('the renderer draws every module through its draw-in, sweep, glow and reduced motion', async () => {
  // A stub 2D context that refuses NaN coordinates, odd dashes and colours.
  const colour = /^(#[0-9A-Fa-f]{6}|rgb\(\d+,\d+,\d+\)|rgba\([\d.]+,[\d.]+,[\d.]+,[\d.e-]+\))$/;
  const problems = [];
  const stub = () => {
    const t = {
      imageSmoothingEnabled: true,
      createPattern: () => ({ setTransform() {} }),
      createConicGradient: () => ({ addColorStop() {} }),
      measureText: s => ({ width: s.length * 8 }),
      setLineDash: d => d.every(v => Number.isFinite(v) && v >= 0) || problems.push(`dash ${d}`),
    };
    for (const k of ['moveTo', 'lineTo', 'fillRect']) t[k] = (...a) => a.every(Number.isFinite) || problems.push(`${k} ${a}`);
    return new Proxy(t, {
      get: (o, k) => (k in o ? o[k] : typeof k === 'string' ? () => {} : undefined),
      set: (o, k, v) => {
        if ((k === 'fillStyle' || k === 'strokeStyle' || k === 'shadowColor') && typeof v === 'string' && !colour.test(v)) problems.push(`${String(k)} ${v}`);
        o[k] = v;
        return true;
      },
    });
  };
  const saved = { Path2D: globalThis.Path2D, DOMMatrix: globalThis.DOMMatrix, OffscreenCanvas: globalThis.OffscreenCanvas };
  globalThis.Path2D = class {};
  globalThis.DOMMatrix = class {};
  globalThis.OffscreenCanvas = class {
    getContext() {
      return stub();
    }
  };
  try {
    const { createScan } = await import('../src/scan-canvas.ts');
    const named = { x: 'LONGITUDE 12', y: 'LATITUDE ABC', z: 'PRICE $M 123' };
    const datasets = [
      ...SCAN_PRESETS.map(p => p.data),
      { ...presetById('survey').data, axes: named },
      { ...presetById('classic').data, axes: named },
      { module: 'bars', heights: [[1, 5, 3, 2], [4, 2, 6, 1], [2, 7, 1, 3]], axes: named, rowLabels: ['A', 'B', 'C'], colLabels: ['N', 'S', 'E', 'W'], scanRow: 1, markers: { auto: 1 } },
    ];
    for (const data of datasets) {
      for (const mode of ['sweep', 'fixed', 'off']) {
        for (const [glow, reducedMotion] of [[true, false], [false, true]]) {
          const canvas = { getContext: stub, width: 0, height: 0 };
          const s = createScan(canvas, { data, autoStart: false, autoResize: false, width: 640, height: 380, pixelRatio: 1.5, glow, reducedMotion, scan: { mode } });
          for (let k = 0; k < 14; k++) s.update(0.15);
          s.dispose();
        }
      }
    }
  } finally {
    Object.assign(globalThis, saved);
  }
  assert.deepEqual(problems.slice(0, 5), []);
});
