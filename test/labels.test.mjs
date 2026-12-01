// Holo Scan 2.1: axis names, row and column names, captions, and the labels they draw.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from '../src/scan-core.ts';
import * as terrain from '../src/terrain.ts';
import * as contour from '../src/contour.ts';
import * as bars from '../src/bar-grid.ts';
import * as radar from '../src/ring-scanner.ts';
import * as volume from '../src/volume-cube.ts';
import * as scan from '../src/scan.ts';
import { presetById } from '../src/presets.ts';
import { assertArtInside, assertClean, labelBox, boxesMeet } from './helpers.mjs';

const SIZES = [[640, 380], [614, 310], [400, 240], [1200, 400], [320, 320]];
const AXES12 = { x: 'LONGITUDE 12', y: 'LATITUDE ABC', z: 'PRICE $M 123' };
const ROW_NAMES = Array.from({ length: 12 }, (_, k) => `NEIGHBORHD ${String.fromCharCode(65 + k)}${k % 10}`);
const COLS4 = ['Single Family', 'Townhome', 'Condo', 'Multi-Family'];
const COLS8 = ['Single Family', 'Townhome', 'Condo', 'Multi-Family', 'Mobile Home', 'Land', 'Duplex', 'Farm Ranch'];
const wave = (r, c) => Array.from({ length: r }, (_, i) => Array.from({ length: c }, (_, j) => Math.round(50 + 40 * Math.sin(i * 0.7 + j * 1.3))));
const BARS4 = { module: 'bars', heights: wave(12, 4), axes: AXES12, rowLabels: ROW_NAMES, colLabels: COLS4, scanRow: 3, markers: { auto: 2, label: '{rowName}' } };
const BARS8 = { module: 'bars', heights: wave(12, 8), axes: AXES12, rowLabels: ROW_NAMES, colLabels: COLS8, markers: { auto: 2 } };
const tiny = { heights: [[0.1, 2], [3.8, 1]] };
const artOf = (data, w, h) => scan.scanArt(scan.layoutScan(scan.normalizeScan(data), { width: w, height: h }));
const named = (art, name) => art.texts.find(t => t.name === name);

/* ------------------------------------------------------------ the fields */

test('axes: folded to the HUD alphabet, absent names null, no names at all null', () => {
  assert.deepEqual(terrain.normalizeTerrain({ ...tiny, axes: { x: ' lon ', y: 'Latitude', z: 'Price $M' } }).axes, { x: 'LON', y: 'LATITUDE', z: 'PRICE $M' });
  assert.deepEqual(terrain.normalizeTerrain({ ...tiny, axes: { z: 'Caf\u00e9\u2014Gr\u00f6\u00dfe' } }).axes, { x: null, y: null, z: 'CAFE GROSSE' });
  assert.equal(core.foldName("O'Hare #2: r&d (50%) ~ x+y, z/w"), "O'HARE #2: R&D (50%) X+Y, Z/W");
  assert.equal(core.foldName('  tab\there\nnew   line  '), 'TAB HERE NEW LINE');
  assert.equal(terrain.normalizeTerrain({ ...tiny, axes: { x: '', y: '***', z: null } }).axes, null);
  assert.equal(terrain.normalizeTerrain({ ...tiny, axes: null }).axes, null);
  assert.equal(terrain.normalizeTerrain(tiny).axes, null);
  assert.equal(contour.normalizeContour({ ...tiny, axes: { y: 'lat' } }).axes.y, 'LAT');
  assert.equal(bars.normalizeBars({ ...tiny, axes: { x: 'type' } }).axes.x, 'TYPE');
  assert.equal(volume.normalizeVolume({ points: [{ x: 0, y: 0, z: 0 }], axes: { z: 'alt' } }).axes.z, 'ALT');
  assert.ok(!('axes' in radar.normalizeRadar({ axes: { x: 'BRG' }, contacts: [] })), 'the scope ignores axes');
});

test('axes: readable errors', () => {
  const t = axes => () => terrain.normalizeTerrain({ ...tiny, axes });
  assert.throws(t('LON'), { message: '"axes" must be an object like { "x": "LON", "y": "LAT", "z": "PRICE $M" }.' });
  assert.throws(t(['LON', 'LAT']), { message: '"axes" must be an object like { "x": "LON", "y": "LAT", "z": "PRICE $M" }.' });
  assert.throws(t({ x: 5 }), { message: 'axes.x must be text, for example "LON".' });
  assert.throws(t({ y: true }), { message: 'axes.y must be text, for example "LAT".' });
  assert.throws(t({ z: ['PRICE'] }), { message: 'axes.z must be text, for example "PRICE $M".' });
  assert.throws(t({ z: 'price per sqft1' }), { message: 'axes.z must be 12 characters or fewer (got 15).' });
  assert.throws(t({ x: 'LONGITUDE 123' }), core.ScanError);
  assert.throws(() => volume.normalizeVolume({ points: [{ x: 0, y: 0, z: 0 }], axes: 'XYZ' }), /"axes" must be an object/);
});

test('names shorten by whole words, then an initial', () => {
  const cases = [
    ['SAGUARO HEIGHTS', 'SAGUARO H.'],
    ['OLD MILL DISTRICT', 'OLD MILL D.'],
    ['PALO VERDE PARK', 'PALO VERDE'],
    ['SINGLE FAMILY', 'SINGLE F.'],
    ['MULTI-FAMILY', 'MULTI-FAMILY'],
    ['INTERNATIONAL', 'INTERNATION.'],
    ['TOWNHOME', 'TOWNHOME'],
  ];
  for (const [name, short] of cases) assert.equal(core.shortName(name, 12), short, name);
  assert.equal(core.shortName('SAGUARO HEIGHTS', 9), 'SAGUARO');
});

test('rowLabels and colLabels: one per bar after grouping, folded and shortened', () => {
  const grid = wave(8, 12);
  const b = bars.normalizeBars({ heights: grid, bars: { rows: 4, cols: 6 }, rowLabels: ['Saguaro Heights', 'old mill district', '', 'Palo Verde Park'], colLabels: ['a', 'b', 'single family', 'd', 'Multi-Family', 'f'] });
  assert.deepEqual(b.rowLabels, ['SAGUARO H.', 'OLD MILL D.', '02', 'PALO VERDE']);
  assert.deepEqual(b.colLabels, ['A', 'B', 'SINGLE F.', 'D', 'MULTI-FAMILY', 'F']);
  assert.equal(bars.normalizeBars({ heights: grid }).rowLabels, null);
  assert.throws(() => bars.normalizeBars({ heights: grid, rowLabels: ['A', 'B', 'C', 'D', 'E'] }), { message: '"rowLabels" has 5 names; the grid has 8 bar rows.' });
  assert.throws(() => bars.normalizeBars({ heights: grid, colLabels: ['A', 'B', 'C'] }), { message: '"colLabels" has 3 names; the grid has 12 bar columns.' });
  assert.throws(() => bars.normalizeBars({ heights: grid, bars: { rows: 4 }, rowLabels: 'A,B,C,D' }), { message: '"rowLabels" has 0 names; the grid has 4 bar rows.' });
  assert.throws(() => bars.normalizeBars({ heights: grid, bars: { rows: 4 }, rowLabels: ['A', 'B', 7, 'D'] }), { message: 'rowLabels entry 3 must be text.' });
  assert.throws(() => bars.normalizeBars({ heights: grid, bars: { cols: 2 }, colLabels: ['A', null] }), { message: 'colLabels entry 2 must be text.' });
  // Terrain and contour read the same data and leave the names alone.
  assert.ok(!('rowLabels' in terrain.normalizeTerrain({ ...tiny, rowLabels: [1] })));
  assert.ok(!('colLabels' in contour.normalizeContour({ ...tiny, colLabels: 'x' })));
});

test('{rowName} and {colName}: the names on bars, else the row number and column letter', () => {
  const grid = [[0, 1, 2, 3], [4, 5, 6, 7], [8, 9, 10, 11], [12, 13, 14, 15]];
  const label = [{ row: 3, col: 2, label: '{rowName}/{colName}/{row}/{col}' }];
  assert.equal(bars.normalizeBars({ heights: grid, markers: label, rowLabels: ['A', 'B', 'C', 'Saguaro Heights'], colLabels: ['W', 'X', 'Condo', 'Z'] }).markers[0].label, 'SAGUARO H./CONDO/03/02');
  assert.equal(bars.normalizeBars({ heights: grid, markers: label }).markers[0].label, '03/C/03/02');
  assert.equal(terrain.normalizeTerrain({ heights: grid, markers: label }).markers[0].label, '03/C/03/02');
  const wide = Array.from({ length: 2 }, () => Array.from({ length: 30 }, (_, c) => c));
  assert.equal(terrain.normalizeTerrain({ heights: wide, markers: [{ row: 0, col: 27, label: '{colName}' }] }).markers[0].label, '27');
});

/* -------------------------------------------------------------- captions */

test('captions: named axes on terrain and contour', () => {
  const cap = data => scan.scanCaption(scan.normalizeScan(data));
  const ax = { x: 'LON', y: 'LAT', z: 'PRICE $M' };
  assert.deepEqual(cap({ ...tiny, axes: ax }), { primary: 'SURFACE', secondary: 'MAX 3.8', axes: 'LON / LAT / PRICE $M 0.1-3.8' });
  assert.deepEqual(cap({ ...tiny, axes: ax, scanRow: 1 }), { primary: 'SURFACE', secondary: 'SCAN ROW 01', axes: 'LON / LAT / PRICE $M 0.1-3.8' });
  assert.equal(cap({ ...tiny, axes: { z: 'PRICE $M' } }).axes, 'X / Y / PRICE $M 0.1-3.8');
  assert.equal(cap({ ...tiny, axes: { x: 'LON' } }).axes, 'LON / Y / Z 0.1-3.8');
  assert.equal(cap({ ...tiny, axes: { x: 'LON' }, labelScale: 1000, decimals: 0 }).axes, 'LON / Y / Z 100-3800');
  assert.equal(cap({ ...tiny, axes: { x: 'LON' }, labelScale: 1000, decimals: 0 }).secondary, 'MAX 3800');
  // Over 36 characters, only the z part stays.
  assert.equal(cap({ ...tiny, axes: AXES12 }).axes, 'PRICE $M 123 0.1-3.8');
  assert.deepEqual(cap({ ...tiny, module: 'contour', axes: ax }), { primary: 'CONTOURS 8', secondary: 'MAX 3.8', axes: 'LON / LAT / PRICE $M 0.1-3.8' });
  // The largest raw value, even outside a fixed domain.
  assert.equal(cap({ heights: [[0, 5], [12, 1]], domain: [0, 10], axes: ax }).secondary, 'MAX 12.0');
});

test('captions: bars with axes, row names or column names', () => {
  const cap = data => scan.scanCaption(scan.normalizeScan(data));
  const grid = [[10, 20], [30, 40], [50, 60]];
  const base = { module: 'bars', heights: grid, domain: [0, 100], decimals: 0 };
  const rows = ['North', 'Center', 'South'];
  assert.deepEqual(cap({ ...base, axes: { z: 'LOAD MW' } }), { primary: 'BARS 3X2', secondary: 'MAX 60', axes: 'COLS / ROWS / LOAD MW 0-100' });
  assert.deepEqual(cap({ ...base, axes: { x: 'TYPE', y: 'AREA', z: 'LOAD MW' }, scanRow: 1 }), { primary: 'BARS 3X2', secondary: 'SCAN ROW 01', axes: 'TYPE / AREA / LOAD MW 0-100' });
  assert.equal(cap({ ...base, axes: { z: 'LOAD MW' }, scanRow: 1, rowLabels: rows }).secondary, 'SCAN CENTER');
  assert.deepEqual(cap({ ...base, rowLabels: rows, scanRow: 2 }), { primary: 'BARS 3X2', secondary: 'SCAN SOUTH', axes: 'COLS / ROWS / Z 0-100' });
  assert.deepEqual(cap({ ...base, rowLabels: rows }), { primary: 'BARS 3X2', secondary: null, axes: 'COLS / ROWS / Z 0-100' });
  assert.deepEqual(cap({ ...base, colLabels: ['A', 'B'] }), { primary: 'BARS 3X2', secondary: null, axes: 'COLS / ROWS / Z 0-100' });
  assert.deepEqual(cap({ ...base, colLabels: ['A', 'B'], scanRow: 0 }).secondary, 'SCAN ROW 00');
  // Without the new fields, the 2.0 caption.
  assert.deepEqual(cap(base), { primary: 'BARS 3X2', secondary: null, axes: 'COLS A-B / ROWS 00-02 / Z 0-100' });
});

test('captions: volume with axes; the scope ignores them', () => {
  const cap = data => scan.scanCaption(scan.normalizeScan(data));
  const points = [{ x: 0, y: 0, z: 0.1, value: 2 }, { x: 1, y: 1, z: 3.8, value: 5 }];
  assert.deepEqual(cap({ module: 'volume', points, labelScale: 10, axes: { x: 'SQFT', z: 'PRICE $M' } }), { primary: 'POINTS 2', secondary: null, axes: 'SQFT / Y / PRICE $M 0.1-3.8' });
  assert.equal(cap({ module: 'volume', points, decimals: 2, axes: { x: 'SQFT' } }).axes, 'SQFT / Y / Z 0.10-3.80');
  assert.deepEqual(cap({ module: 'volume', points }), { primary: 'POINTS 2', secondary: null, axes: 'X 0.0-1.0 / Y 0.0-1.0 / Z 0.1-3.8' });
  const scope = presetById('perimeter').data;
  assert.deepEqual(cap({ ...scope, axes: AXES12 }), cap(scope));
});

/* ---------------------------------------------------------------- labels */

test('12-character axes stay inside the box and clear of each other at every size', () => {
  const sets = {
    terrain: { ...presetById('classic').data, axes: AXES12 },
    ridges: { ...presetById('ridges').data, axes: AXES12 },
    contour: { ...presetById('survey').data, axes: AXES12 },
    highland: { ...presetById('highland').data, axes: AXES12 },
    bars: { ...presetById('load').data, axes: AXES12 },
    bars4: BARS4,
    bars8: BARS8,
    volume: { ...presetById('clusters').data, axes: AXES12 },
    helix: { ...presetById('helix').data, axes: AXES12 },
  };
  for (const [id, data] of Object.entries(sets)) {
    for (const [w, h] of SIZES) {
      const art = artOf(data, w, h);
      assertArtInside(art, w, h, `${id} ${w}x${h}`);
      const boxes = core.placeMarkers(art.markers, mk => mk.label.length * 8, { width: w, avoid: core.keepClearRects(art) });
      boxes.forEach((b, i) => assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.w <= w + 0.01, `${id} ${w}x${h}: tag ${i} outside`));
      assertClean(art.markers, boxes, `${id} ${w}x${h}`);
    }
  }
});

test('terrain names its axes and prints the height scale; without axes nothing changes', () => {
  const t = terrain.normalizeTerrain({ ...presetById('classic').data, axes: { x: 'LON', y: 'LAT', z: 'PRICE $M' } });
  const g = terrain.layoutTerrain(t, { width: 640, height: 380 });
  const art = terrain.terrainArt(g);
  assert.deepEqual(art.texts.map(x => x.name), ['axis-x', 'axis-y', 'axis-z', 'z-max', 'z-mid', 'z-min']);
  assert.deepEqual(art.layers.map(l => l.name).slice(0, 4), ['wall-dots', 'z-axis', 'plinth', 'plinth-ticks'], 'no new vector layers');
  const [fl, fr, br, D] = g.plinth;
  const fmt = v => v.toFixed(1);
  const [lo, hi] = t.domain;
  assert.deepEqual(named(art, 'axis-x'), { name: 'axis-x', x: (fl[0] + fr[0]) / 2, y: fl[1] + 5 + 8, text: 'LON', align: 'center', ink: 'label' });
  const y = named(art, 'axis-y');
  const u = (y.y - fr[1]) / (br[1] - fr[1]);
  assert.ok([0.5, 0.4, 0.3, 0.2, 0.1, 0].some(k => Math.abs(k - u) < 1e-9), `axis-y on the right edge at u ${u}`);
  assert.ok(Math.abs(y.x - (fr[0] + (br[0] - fr[0]) * u + 12)) < 1e-9 && y.align === 'left');
  const z = named(art, 'axis-z');
  assert.ok(Math.abs(z.x - D[0]) < 1e-9 && Math.abs(z.y - (D[1] - 1.08 * g.zPx - 10)) < 1e-9 && z.align === 'center');
  assert.deepEqual(['z-max', 'z-mid', 'z-min'].map(n => [named(art, n).text, named(art, n).align, named(art, n).x]), [[fmt(hi), 'right', D[0] - 7], [fmt((lo + hi) / 2), 'right', D[0] - 7], [fmt(lo), 'right', D[0] - 7]]);
  assert.deepEqual(['z-max', 'z-mid', 'z-min'].map(n => named(art, n).y), [D[1] - g.zPx, D[1] - g.zPx / 2, D[1]]);
  // Room: 14 px over the height axis for its name, and the x name under the plinth inside the padding.
  assert.ok(g.zAxis.line[1][1] >= 8 + 14 - 1e-9, `height axis top ${g.zAxis.line[1][1]}`);
  assert.ok(named(art, 'axis-x').y + 4 <= 380 - 8 + 1e-9, 'x name inside the padding');
  // Wall dots keep 2 px from every label.
  for (const [x, yy] of g.wallDots) for (const tx of art.texts) assert.ok(!boxesMeet({ x: x - 3, y: yy - 3, w: 6, h: 6 }, labelBox(tx)), `dot ${x}, ${yy} near ${tx.name}`);
});

test('terrain: values move right of the axis, and the y name to the x line, when the edge has no room', () => {
  // Two rows across a narrow box: the plinth reaches the right edge and the height axis the left.
  const thin = { heights: Array.from({ length: 2 }, (_, r) => Array.from({ length: 64 }, (_, c) => (r + c) % 7)), axes: { x: 'TIME', y: 'CHANNEL', z: 'LEVEL DB' } };
  const g = terrain.layoutTerrain(terrain.normalizeTerrain(thin), { width: 320, height: 200 });
  const D = g.plinth[3];
  const values = g.texts.filter(t => /^z-(max|mid|min)$/.test(t.name));
  assert.ok(values.length >= 2, 'values kept');
  for (const t of values) assert.deepEqual([t.align, t.x], ['left', D[0] + 4], t.name);
  const y = g.texts.find(t => t.name === 'axis-y');
  const x = g.texts.find(t => t.name === 'axis-x');
  assert.deepEqual([y.align, y.x, y.y], ['right', 318, x.y]);
  assertArtInside(terrain.terrainArt(g), 320, 200, 'thin terrain');
});

test('contour with axes: names over and under the map, a key rail beside it, no index labels', () => {
  const c = contour.normalizeContour({ ...presetById('survey').data, axes: { x: 'LON', y: 'LAT', z: 'PRICE $M' } });
  const g = contour.layoutContour(c, { width: 640, height: 380 });
  const art = contour.contourArt(g);
  const { x, y, w, h } = g.frame;
  assert.ok(!art.texts.some(t => /^(x|y)-\d\d$/.test(t.name)), 'no index labels');
  assert.deepEqual(named(art, 'axis-y'), { name: 'axis-y', x, y: y - 12, text: 'LAT', align: 'left', ink: 'label' });
  assert.deepEqual(named(art, 'axis-x'), { name: 'axis-x', x: x + w, y: y + h + 5 + 8, text: 'LON', align: 'right', ink: 'label' });
  const title = named(art, 'key-title');
  assert.ok(title.text === 'PRICE $M' && title.y === y - 12 && title.x <= x + w + 16 && title.x + 64 <= 638);
  // The title clears the top key value (8 px text, centres 12 px apart: a 4 px gap).
  assert.ok(named(art, 'key-max').y - title.y >= 12 - 1e-9, 'key title clear of the top value');
  const keys = art.texts.filter(t => t.name.startsWith('key-') && t.name !== 'key-title');
  assert.ok(keys.length >= 2 && keys.every(t => t.align === 'left' && Math.abs(t.x - (x + w + 32)) < 1e-9));
  assert.equal(named(art, 'key-max').text, c.domain[1].toFixed(1));
  assert.equal(named(art, 'key-min').text, c.domain[0].toFixed(1));
  for (let i = 0; i < keys.length; i++) for (let k = i + 1; k < keys.length; k++) assert.ok(Math.abs(keys[i].y - keys[k].y) >= 10, 'key values 10 px apart');
  const names = art.layers.map(l => l.name);
  assert.deepEqual(names.slice(0, 8), ['grid-dots', 'tint-25', 'tint-50', 'ticks', 'frame', 'key-rail', 'key-25', 'key-50']);
  for (const n of ['key-rail', 'key-25', 'key-50', 'scan-line']) assert.equal(art.layers.find(l => l.name === n).keepClear, true, `${n} keeps flags clear`);
  const rail = art.layers.find(l => l.name === 'key-rail');
  assert.equal(rail.stroke, 'axis');
  assert.equal((rail.d.match(/M/g) || []).length, 1 + g.lines.length, 'outline and a tick per line');
  assert.deepEqual(['key-25', 'key-50'].map(n => art.layers.find(l => l.name === n).fill), ['dither25', 'dither50']);
  // Without axes: index labels and the 2.0 room.
  const plain = contour.layoutContour(contour.normalizeContour(presetById('survey').data), { width: 640, height: 380 });
  assert.ok(plain.texts.every(t => /^(x|y)-\d\d$/.test(t.name)) && plain.key === null);
  assert.ok(art.layers.length <= 60, `${art.layers.length} layers`);
});

test('bars: row names, a staircase of four column names with leaders, a rail beside the height axis', () => {
  const b = bars.normalizeBars(BARS4);
  for (const [w, h] of [[640, 380], [400, 240], [320, 320]]) {
    const g = bars.layoutBars(b, { width: w, height: h });
    const art = bars.barArt(g);
    const where = `${w}x${h}`;
    // Rows: every row 9 px apart or more, else every second; the scan row always, in scan ink.
    const rows = art.texts.filter(t => /^row-\d\d$/.test(t.name));
    const step = Math.ceil(9 / g.sy);
    const expect = [...Array(12).keys()].filter(t => t === 3 || (t % step === 0 && Math.abs(t - 3) * g.sy >= 9));
    assert.deepEqual(rows.map(t => Number(t.name.slice(4))), expect, `${where} labelled rows`);
    assert.deepEqual(rows.map(t => t.text), expect.map(t => b.rowLabels[t]));
    assert.deepEqual(rows.map(t => t.ink), expect.map(t => (t === 3 ? 'scan' : 'label')));
    for (let k = 1; k < rows.length; k++) assert.ok(rows[k].y - rows[k - 1].y >= 9 - 1e-9, `${where}: row names 9 px apart`);
    // Columns: the rightmost on the first line, 10 px apart, each left-aligned 3 px right of its tick.
    const cols = ['A', 'B', 'C', 'D'].map(L => named(art, `col-${L}`));
    assert.deepEqual(cols.map(t => t.text), ['SINGLE F.', 'TOWNHOME', 'CONDO', 'MULTI-FAMILY']);
    assert.ok(cols.every(t => t.align === 'left'));
    cols.forEach((t, i) => assert.ok(Math.abs(t.y - cols[3].y - 10 * (3 - i)) < 1e-9, `${where}: column ${i} line`));
    assert.equal(g.leaders.length, 4);
    g.leaders.forEach(([top, end], i) => {
      assert.ok(top[0] === end[0] && Math.abs(end[1] - cols[i].y) < 1e-9 && Math.abs(cols[i].x - 3 - top[0]) < 1e-9, `${where}: leader ${i}`);
      // A leader crosses only lines whose names start right of it.
      for (const other of cols) if (other.y < end[1] - 1e-9) assert.ok(other.x > top[0], `${where}: leader ${i} crosses ${other.text}`);
    });
    const leaders = art.layers.find(l => l.name === 'col-leaders');
    assert.deepEqual([leaders.stroke, leaders.width, leaders.dash], ['axis', 1, [1, 2]]);
    // Axis names: x on its own line under the staircase, y over the first row name.
    assert.ok(Math.abs(named(art, 'axis-x').y - (cols[0].y + 12)) < 1e-9 && Math.abs(named(art, 'axis-x').x - g.plinth[0][0]) < 1e-9);
    const row0 = art.texts.find(t => t.name === 'row-00');
    if (named(art, 'axis-y') && row0) assert.ok(Math.abs(named(art, 'axis-y').y - Math.min(row0.y - 10, g.plinth[2][1] - 6)) < 1e-9 && named(art, 'axis-y').x === row0.x);
    // The rail: three shaded quarters after the height axis, five values on quarter ticks.
    const names = art.layers.map(l => l.name);
    assert.deepEqual(names.slice(names.indexOf('z-axis'), names.indexOf('z-axis') + 4), ['z-axis', 'z-key-25', 'z-key-50', 'z-key-solid']);
    assert.deepEqual(['z-key-25', 'z-key-50', 'z-key-solid'].map(n => [art.layers.find(l => l.name === n).fill, art.layers.find(l => l.name === n).keepClear]), [['dither25', true], ['dither50', true], ['front', true]]);
    const D = g.plinth[3];
    const zs = art.texts.filter(t => /^z-\d+$/.test(t.name));
    assert.ok(zs.length >= 3 && zs.every(t => t.align === 'right' && Math.abs(t.x - (D[0] - 15)) < 1e-9), `${where}: rail values`);
    for (let k = 1; k < zs.length; k++) assert.ok(Math.abs(zs[k].y - zs[k - 1].y) >= 10);
    assert.equal(g.zAxis.ticks.length, 6, 'the rail outline and five quarter ticks');
    // Wall dots keep 2 px from labels and the rail column.
    const railBox = { x: D[0] - 8, y: D[1] - g.zPx, w: 8, h: g.zPx };
    for (const [x, y] of g.wallDots) {
      const dot = { x: x - 3, y: y - 3, w: 6, h: 6 };
      assert.ok(!boxesMeet(dot, railBox) && art.texts.every(t => !boxesMeet(dot, labelBox(t))), `${where}: dot ${x}, ${y}`);
    }
    assert.ok(art.layers.length <= 60, `${where}: ${art.layers.length} layers`);
  }
});

test('bars: eight column names keep the letters and list a key in the top left corner', () => {
  const art = artOf(BARS8, 640, 380);
  for (const L of 'ABCDEFGH') {
    const key = named(art, `col-key-${L}`);
    assert.ok(key && key.align === 'left' && key.x === 8, `key ${L}`);
  }
  assert.equal(named(art, 'col-key-A').text, 'A SINGLE F.');
  assert.equal(named(art, 'col-key-H').text, 'H FARM RANCH');
  assert.ok(art.texts.filter(t => /^col-[A-H]$/.test(t.name)).every(t => t.text === t.name.slice(4) && t.align === 'center'));
  assert.ok(!art.layers.some(l => l.name === 'col-leaders'));
  // Names that fit their pitch sit under their columns instead.
  const wide = artOf({ module: 'bars', heights: wave(3, 4), colLabels: ['N', 'S', 'E', 'W'] }, 640, 380);
  assert.deepEqual(['A', 'B', 'C', 'D'].map(L => [named(wide, `col-${L}`).text, named(wide, `col-${L}`).align]), [['N', 'center'], ['S', 'center'], ['E', 'center'], ['W', 'center']]);
});

test('bars without the new fields draw as 2.0 did', () => {
  for (const id of ['load', 'blocks']) {
    const art = artOf(presetById(id).data, 640, 380);
    const names = art.layers.map(l => l.name);
    assert.ok(!names.some(n => n.startsWith('z-key') || n === 'col-leaders'), id);
    assert.ok(art.texts.every(t => /^(row-\d\d|col-[A-Z])$/.test(t.name)), id);
  }
});

test('bars: rail values that would leave the box move the plot right', () => {
  const flat = { module: 'bars', heights: [Array.from({ length: 24 }, (_, c) => 1000 + c * 37), Array.from({ length: 24 }, (_, c) => 2000 - c * 11)], axes: { z: 'REVENUE' }, decimals: 1 };
  for (const [w, h] of [[320, 200], [400, 240]]) {
    const art = artOf(flat, w, h);
    assertArtInside(art, w, h, `flat ${w}x${h}`);
    assert.ok(art.texts.some(t => t.name === 'z-0') && art.texts.some(t => t.name === 'z-100'), `${w}x${h}: the rail keeps its ends`);
  }
});

test('volume names its axes away from the cube, the z name with its range', () => {
  const v = volume.normalizeVolume({ ...presetById('clusters').data, axes: { x: 'SQFT', y: 'YEAR BUILT', z: 'PRICE $M' }, decimals: 1 });
  const g = volume.layoutVolume(v, { width: 640, height: 380 });
  const [x, y, z] = g.texts;
  assert.deepEqual([x.name, x.text, y.name, y.text, z.name, z.text], ['axis-x', 'SQFT', 'axis-y', 'YEAR BUILT', 'axis-z', 'PRICE $M 0.0-1.0']);
  for (const t of [x, y]) assert.equal(t.align, t.x > g.cx + 4 ? 'left' : t.x < g.cx - 4 ? 'right' : 'center', t.name);
  assert.equal(z.align, 'center');
  const plain = volume.layoutVolume(volume.normalizeVolume(presetById('clusters').data), { width: 640, height: 380 });
  assert.deepEqual(plain.texts.map(t => [t.text, t.align]), [['X', 'center'], ['Y', 'center'], ['Z', 'center']]);
  // The names take room beside the cube, which a narrow box pays for in scale.
  const narrow = (data) => volume.layoutVolume(volume.normalizeVolume(data), { width: 320, height: 320 }).scale;
  assert.ok(narrow({ ...presetById('clusters').data, axes: { x: 'SQFT', y: 'YEAR BUILT' } }) < narrow(presetById('clusters').data), 'room for the names');
  const missing = volume.layoutVolume(volume.normalizeVolume({ ...presetById('helix').data, axes: { z: 'ALT' } }), { width: 640, height: 380 });
  assert.deepEqual(missing.texts.map(t => t.text), ['X', 'Y', 'ALT 0-1'], 'Helix probe prints no decimals');
});

test('compactScale: a range or rail reads on one scale once it reaches 10,000', () => {
  assert.deepEqual(core.compactScale([1300, 112600], 1), ['1.3K', '113K']);
  assert.deepEqual(core.compactScale([0, 619000, 1240000, 1860000, 2480000], 1), ['0', '619K', '1.24M', '1.86M', '2.48M']);
  assert.deepEqual(core.compactScale([16.3, 99], 1), ['16.3', '99.0']);
});
