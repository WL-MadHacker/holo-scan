import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as core from '../src/scan-core.ts';
import * as terrain from '../src/terrain.ts';
import { scanToSVG } from '../src/scan.ts';
import { presetById, presetsFor } from '../src/presets.ts';
import { assertClean } from './helpers.mjs';

const classic = presetById('classic').data;
const tiny = { heights: [[0, 1], [1, 0]] };

// SHA-1 of the terrain art as Holo Scan 2.0 drew it, taken before the 2.1 changes:
// data without "axes" must keep drawing byte for byte the same.
const TERRAIN_ART_SHA1 = {
  'classic 614x310': 'ea107a3b0281c6d7164dafc4a686308973b4f286',
  'classic 640x380': '42b9abe812c9b1f71f1545a3f37cbd9657cbec8d',
  'signal 614x310': 'cd0fff91c50a85257a9b96c9aec015e0a59f8807',
  'signal 640x380': '4dcc7f59a42414221c91905df1ed331c2350b2f1',
  'sector 614x310': 'd984f45ea4bdef05802101e06740b169435e853b',
  'sector 640x380': '75658a455ccd58f31d295fda325b522972a061e4',
  'dunes 614x310': '002f8b76330a9c7cd040fd79ab911a74c2f27325',
  'dunes 640x380': '1e0bf24b69a11dc473a58a9a26adcdbc91fdb54c',
  'ridges 614x310': 'bb1b75ef28fab6d54957d80c47e46ac9f777012f',
  'ridges 640x380': 'd200213d93553ec81e1d5d465b4cc4355e8d7e82',
  'classic svg 640x380': '37166c0cbab762d10cd87665453de3fad7696de1',
};
const sha1 = s => createHash('sha1').update(s).digest('hex');

test('terrain art without axes is byte for byte the 2.0 art', () => {
  const got = {};
  for (const p of presetsFor('terrain')) {
    for (const [w, h] of [[614, 310], [640, 380]]) {
      got[`${p.id} ${w}x${h}`] = sha1(JSON.stringify(terrain.terrainArt(terrain.layoutTerrain(terrain.normalizeTerrain(p.data), { width: w, height: h }))));
    }
  }
  got['classic svg 640x380'] = sha1(scanToSVG(classic, { width: 640, height: 380 }));
  assert.deepEqual(got, TERRAIN_ART_SHA1);
});

test('peaks source is deterministic and sized', () => {
  const a = terrain.heightsFromPeaks(classic.source);
  const b = terrain.heightsFromPeaks(classic.source);
  assert.equal(a.length, 22);
  assert.equal(a[0].length, 41);
  assert.deepEqual(a, b);
});

test('classic preset reproduces the original Figma height function', () => {
  // The original art indexed rows from the front (j); table row t = 21 - j.
  const orig = (i, j) => {
    const u = i / 40;
    const v = j / 21;
    const g2 = (cu, cv, su, sv) => Math.exp(-(((u - cu) ** 2) / su + ((v - cv) ** 2) / sv));
    return Math.max(0, g2(0.34, 0.56, 0.01, 0.035) + 0.58 * g2(0.7, 0.3, 0.016, 0.05) + 0.14 * g2(0.14, 0.22, 0.02, 0.03) + 0.022 * (Math.sin(u * 23 + v * 7) + Math.sin(u * 11 - v * 13)));
  };
  const h = terrain.heightsFromPeaks(classic.source);
  for (const [i, j] of [[14, 12], [28, 6], [0, 0], [40, 21], [20, 10], [7, 3]]) {
    assert.ok(Math.abs(h[21 - j][i] - orig(i, j)) < 1e-12, `cell ${i},${j}`);
  }
});

test('noise source: deterministic per seed, sized, ridged differs', () => {
  const s = { rows: 12, cols: 30, seed: 4, scale: 0.4, octaves: 3 };
  const a = terrain.heightsFromNoise(s);
  assert.deepEqual(a, terrain.heightsFromNoise(s));
  assert.equal(a.length, 12);
  assert.equal(a[0].length, 30);
  assert.notDeepEqual(a, terrain.heightsFromNoise({ ...s, seed: 5 }));
  assert.notDeepEqual(a, terrain.heightsFromNoise({ ...s, ridged: true }));
  assert.ok(a.flat().every(v => Number.isFinite(v) && v >= 0));
  const t = terrain.normalizeTerrain({ source: { type: 'noise', ...s } });
  assert.equal(t.rows, 12);
  assert.throws(() => terrain.heightsFromNoise({ octaves: 9 }), /source.octaves must be between 1 and 6/);
});

test('normalize scales to 0..1 and keeps raw values', () => {
  const t = terrain.normalizeTerrain({ heights: [[10, 20, 30], [40, 50, 60]] });
  assert.equal(t.module, 'terrain');
  assert.deepEqual(t.domain, [10, 60]);
  assert.equal(t.heights[0][0], 0);
  assert.equal(t.heights[1][2], 1);
  assert.equal(t.raw[1][1], 50);
  assert.equal(t.rows, 2);
  assert.equal(t.cols, 3);
});

test('a fixed domain clamps values outside it', () => {
  const t = terrain.normalizeTerrain({ heights: [[-5, 0], [5, 15]], domain: [0, 10] });
  assert.deepEqual(t.heights, [[0, 0], [0.5, 1]]);
});

test('flat data draws as a flat field', () => {
  const t = terrain.normalizeTerrain({ heights: [[3, 3], [3, 3]] });
  assert.ok(t.heights.flat().every(v => v === 0));
});

test('bad input gives readable errors', () => {
  assert.throws(() => terrain.normalizeTerrain(null), /must be an object/);
  assert.throws(() => terrain.normalizeTerrain({ heights: [[1, 2], [3]] }), /Row 2 has 1 values; expected 2/);
  assert.throws(() => terrain.normalizeTerrain({ heights: [[1, 'x'], [3, 4]] }), /Row 1, column 2 is not a number/);
  assert.throws(() => terrain.normalizeTerrain({ heights: [[1, 2]] }), /between 2 and 64 rows/);
  assert.throws(() => terrain.normalizeTerrain({ source: { type: 'wav' } }), /Unknown source type/);
  assert.throws(() => terrain.normalizeTerrain({}), /Add "heights"/);
  assert.throws(() => terrain.normalizeTerrain({ ...tiny, scanRow: 5 }), /"scanRow" must be between 0 and 1/);
  assert.throws(() => terrain.normalizeTerrain({ ...tiny, scanRow: 0.5 }), /"scanRow" must be a whole number/);
  assert.throws(() => terrain.normalizeTerrain({ ...tiny, markers: [{ row: 0, col: 9 }] }), /Marker 1 col must be between 0 and 1/);
  assert.throws(() => terrain.normalizeTerrain({ ...tiny, markers: 'top' }), /"markers" must be/);
  assert.throws(() => terrain.normalizeTerrain({ ...tiny, domain: [1, 1] }), /max must be greater/);
  assert.throws(() => terrain.normalizeTerrain({ ...tiny, relief: 'tall' }), /"relief" must be a number/);
  assert.throws(() => terrain.heightsFromPeaks({ rows: 200 }), /source.rows must be between 2 and 64/);
  assert.throws(() => terrain.normalizeTerrain(null), core.ScanError);
});

test('CSV: header row and mixed separators', () => {
  assert.deepEqual(terrain.heightsFromCSV('a,b,c\n1, 2, 3\n4;5;6\n7\t8 9\n'), [[1, 2, 3], [4, 5, 6], [7, 8, 9]]);
  assert.deepEqual(terrain.heightsFromCSV('# comment\n1 2\n3 4'), [[1, 2], [3, 4]]);
  assert.throws(() => terrain.heightsFromCSV('1,2\n3,x'), /CSV row 2, column 2 is not a number/);
  assert.throws(() => terrain.heightsFromCSV('   '), /empty/);
  const t = terrain.normalizeTerrain({ source: { type: 'csv', text: '0,1\n1,0' } });
  assert.equal(t.cols, 2);
});

test('explicit markers keep their labels; auto markers find the classic peaks', () => {
  const t = terrain.normalizeTerrain(classic);
  assert.deepEqual(t.markers.map(m => [m.row, m.col, m.label, m.style]), [[9, 14, 'PK-A 100.0', 'solid'], [15, 28, 'PK-B 58.0', 'outline']]);
  const auto = terrain.normalizeTerrain({ ...classic, markers: { auto: 2 } });
  assert.equal(auto.markers.length, 2);
  for (const [k, [row, col]] of [[9, 14], [15, 28]].entries()) {
    assert.ok(Math.abs(auto.markers[k].row - row) <= 1 && Math.abs(auto.markers[k].col - col) <= 1, `auto marker ${k}`);
  }
  assert.match(auto.markers[0].label, /^PK-A \d+\.\d$/);
  assert.equal(auto.markers[0].style, 'solid');
});

test('label placeholders', () => {
  const t = terrain.normalizeTerrain({ heights: [[0, 2.5], [1, 0]], decimals: 2, labelScale: 10, markers: [{ row: 0, col: 1, label: '{letter}/{row}/{col}/{value}/{other}' }] });
  assert.equal(t.markers[0].label, 'A/00/01/25.00/{other}');
});

test('layout stays inside the box for every terrain preset and many sizes', () => {
  for (const [w, h] of [[614, 310], [824, 380], [320, 180], [1200, 400], [300, 600]]) {
    for (const preset of presetsFor('terrain')) {
      const g = terrain.layoutTerrain(terrain.normalizeTerrain(preset.data), { width: w, height: h });
      const pts = [...g.wallDots, ...g.plinth, ...g.rowLines.flatMap(r => r.polygon), ...(g.zAxis ? g.zAxis.line : []), ...g.plinthTicks.flat()];
      for (const [x, y] of pts) {
        assert.ok(x >= -0.01 && x <= w + 0.01, `${preset.id} ${w}x${h}: x ${x}`);
        assert.ok(y >= -0.01 && y <= h + 0.01, `${preset.id} ${w}x${h}: y ${y}`);
      }
    }
  }
});

test('terrain flags fit inside the box and never overlap', () => {
  const glyph = core.SCAN_MARKER.glyph;
  for (const [w, h] of [[614, 310], [824, 380], [400, 240], [1200, 400]]) {
    for (const preset of presetsFor('terrain')) {
      const g = terrain.layoutTerrain(terrain.normalizeTerrain(preset.data), { width: w, height: h });
      const boxes = core.placeMarkers(g.markers, mk => mk.label.length * glyph, { width: w });
      boxes.forEach((b, i) => {
        assert.ok(b.y >= 0 && b.x >= 0 && b.x + b.w <= w + 0.01, `${preset.id} ${w}x${h}: tag ${i} outside`);
        assert.ok(b.pole >= core.SCAN_MARKER.minPole - 1e-9, `${preset.id} ${w}x${h}: pole ${b.pole}`);
      });
      assertClean(g.markers, boxes, `${preset.id} ${w}x${h}`);
    }
  }
  // A flag on a full-height back-row peak in a short, wide box still fits.
  const spike = Array.from({ length: 10 }, (_, r) => Array.from({ length: 20 }, (_, c) => (r === 0 && c === 10 ? 1 : 0)));
  for (const [w, h] of [[640, 200], [900, 160], [400, 120]]) {
    const g = terrain.layoutTerrain(terrain.normalizeTerrain({ heights: spike, markers: [{ row: 0, col: 10, label: 'TOP' }] }), { width: w, height: h });
    const [b] = core.placeMarkers(g.markers, mk => mk.label.length * glyph, { width: w });
    assert.ok(b.y >= 0, `spike ${w}x${h}: tag top ${b.y}`);
    assert.ok(b.pole >= core.SCAN_MARKER.minPole - 1e-9, `spike ${w}x${h}: pole ${b.pole}`);
  }
  // Peaks close together, like the Signal ridges pair, and three almost on top of each other.
  for (const crowd of [
    [{ x: 253.4, y: 120 }, { x: 306, y: 112 }],
    [{ x: 200, y: 200 }, { x: 210, y: 205 }, { x: 205, y: 198 }],
    [{ x: 100, y: 150 }, { x: 140, y: 150 }, { x: 180, y: 150 }, { x: 220, y: 150 }],
  ]) {
    assertClean(crowd, core.placeMarkers(crowd, () => 96, { width: 600 }), `crowd of ${crowd.length}`);
  }
});

test('classic layout matches the original projection', () => {
  const g = terrain.layoutTerrain(terrain.normalizeTerrain(classic), { width: 614, height: 310 });
  assert.ok(Math.abs(g.dx - 9.5) / 9.5 < 0.03, `dx ${g.dx}`);
  assert.deepEqual(g.rowLines.map(r => r.row), [...Array(22).keys()]);
  assert.equal(g.rowLines[12].role, 'scan');
  assert.equal(g.rowLines.filter(r => r.role === 'front').length, 14);
  assert.equal(g.rowLines.filter(r => r.role === 'back').length, 7);
  assert.equal(g.wallDots.length, (11 + 8) * 6);
  // Flag anchors in the hand-built Surface Plot component (plot 614 x 310).
  const original = [[263, 85.8], [348, 171.5]];
  g.markers.forEach((mk, i) => {
    assert.ok(Math.hypot(mk.x - original[i][0], mk.y - original[i][1]) < 5, `marker ${i} at ${mk.x}, ${mk.y}`);
  });
});

test('flag room depends on the box, not the animated heights', () => {
  const spike = Array.from({ length: 10 }, (_, r) => Array.from({ length: 20 }, (_, c) => (r === 0 && c === 10 ? 1 : 0)));
  const t = terrain.normalizeTerrain({ heights: spike, markers: [{ row: 0, col: 10 }] });
  const zero = spike.map(row => row.map(() => 0));
  const risen = terrain.layoutTerrain(t, { width: 640, height: 200 });
  const flat = terrain.layoutTerrain(t, { width: 640, height: 200, heights: zero });
  assert.deepEqual([flat.dx, ...flat.origin], [risen.dx, ...risen.origin]);
});

test('options switch parts off', () => {
  const g = terrain.layoutTerrain(terrain.normalizeTerrain({ ...tiny, options: { wallDots: false, zAxis: false, plinthTicks: false } }), { width: 200, height: 120 });
  assert.equal(g.wallDots.length, 0);
  assert.equal(g.zAxis, null);
  assert.equal(g.plinthTicks.length, 0);
  assert.equal(terrain.terrainArt(g).layers.length, 1 + 2);
});

test('animated heights override the terrain heights', () => {
  const t = terrain.normalizeTerrain(tiny);
  const flat = terrain.layoutTerrain(t, { width: 200, height: 120, heights: [[0, 0], [0, 0]] });
  const full = terrain.layoutTerrain(t, { width: 200, height: 120 });
  assert.notDeepEqual(flat.rowLines[0].ridge, full.rowLines[0].ridge);
});

test('layers use only M, L and Z, carry the 1.0 roles and match the import SVG', () => {
  const g = terrain.layoutTerrain(terrain.normalizeTerrain(classic), { width: 614, height: 310 });
  const art = terrain.terrainArt(g);
  assert.equal(art.layers.length, 4 + 22);
  assert.deepEqual(art.layers.slice(0, 4).map(l => l.name), ['wall-dots', 'z-axis', 'plinth', 'plinth-ticks']);
  for (const l of art.layers) assert.match(l.d, /^M[-\d. LZM]+$/);
  // The roles the Figma bindings were matched against in 1.0.
  assert.deepEqual(art.layers.slice(0, 4).map(l => [l.fill ?? null, l.stroke ?? null, l.width ?? null]), [['dots', null, null], [null, 'axis', 1], [null, 'plinth', 1.5], [null, 'plinth', 1]]);
  assert.deepEqual([art.layers[4 + 12].stroke, art.layers[4 + 12].width, art.layers[4 + 12].glow], ['scan', 2, 'line']);
  assert.equal((core.artLayersSVG(art).match(/<path /g) || []).length, art.layers.length);
});

test('themed SVG carries rows, glow and markers', () => {
  const g = terrain.layoutTerrain(terrain.normalizeTerrain(classic), { width: 614, height: 310 });
  const art = terrain.terrainArt(g);
  const svg = core.artToSVG(art, 'iceMono');
  assert.ok(svg.startsWith('<svg') && svg.endsWith('</svg>'));
  assert.ok(svg.includes('PK-A 100.0'));
  assert.ok(svg.includes('url(#hs-line)'));
  assert.ok(svg.includes('#05080D'));
  assert.ok(!core.artToSVG(art, 'amberMono', { markers: false }).includes('PK-A'));
});

test('lerp and marker placement', () => {
  assert.deepEqual(terrain.lerpHeights([[0, 1]], [[1, 0]], 0.25), [[0.25, 0.75]]);
  assert.throws(() => terrain.lerpHeights([[0]], [[0, 1]], 0.5), /same rows and columns/);
  const box = core.markerBox({ x: 50, y: 40 }, 40);
  assert.equal(box.pole, 22);
  assert.equal(box.y, 2);
  assert.equal(core.markerBox({ x: 50, y: 200 }, 40).pole, 28);
});
