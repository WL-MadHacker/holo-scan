import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseDelimited, autoScan } from '../src/auto.ts';
import * as core from '../src/scan-core.ts';
import * as scan from '../src/scan.ts';
import { presetById } from '../src/presets.ts';
import { assertClean, artPoints } from './helpers.mjs';

const sample = name => readFileSync(new URL(`../data/samples/${name}`, import.meta.url), 'utf8');
const SAMPLES = [
  ['listings-sample.csv', ['contour']],
  ['telemetry-sample.csv', ['terrain']],
  ['sales-sample.csv', ['terrain', 'bars']],
];
const DASHES = /[\u2012-\u2015]/;

/** Every point, label and flag of a view's art inside the box, flags clear of each other. */
function assertDrawsInside(data, w, h, where) {
  const art = scan.scanArt(scan.layoutScan(scan.normalizeScan(data), { width: w, height: h }));
  assert.ok(art.layers.length > 0, `${where}: no layers`);
  for (const [x, y] of artPoints(art)) assert.ok(x >= -0.6 && x <= w + 0.6 && y >= -0.6 && y <= h + 0.6, `${where}: point ${x}, ${y}`);
  for (const t of art.texts) {
    const half = (t.text.length * core.SCAN_MARKER.glyph) / 2;
    const left = t.align === 'left' ? t.x : t.align === 'right' ? t.x - 2 * half : t.x - half;
    assert.ok(left >= -0.6 && left + 2 * half <= w + 0.6 && t.y - 4 >= -0.6 && t.y + 4 <= h + 0.6, `${where}: text ${t.name} at ${t.x}, ${t.y}`);
  }
  const boxes = core.placeMarkers(art.markers, mk => mk.label.length * core.SCAN_MARKER.glyph, { width: w });
  boxes.forEach((b, i) => assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.w <= w + 0.01, `${where}: tag ${i} outside`));
  assertClean(art.markers, boxes, where);
}

/* --------------------------------------------------------------- parsing */

test('parseDelimited: quotes with delimiters, line breaks and doubled quotes; CRLF and a byte order mark', () => {
  const p = parseDelimited('\ufeffname,note,price\r\n"Smith, J","line one\r\nline two",5\r\n"say ""hi""" , x ,6\r\n');
  assert.deepEqual(p.header, ['name', 'note', 'price']);
  assert.deepEqual(p.rows, [['Smith, J', 'line one\r\nline two', '5'], ['say "hi"', 'x', '6']]);
  assert.equal(p.delimiter, ',');
  assert.equal(p.fixed, 0);
  assert.deepEqual(parseDelimited('a,b\r1,2\r3,4').rows, [['1', '2'], ['3', '4']], 'old Mac line ends');
});

test('parseDelimited: semicolon, tab and pipe; comments and blank lines skipped', () => {
  assert.equal(parseDelimited('a;b;c\n1,5;2;3\n4;5,25;6').delimiter, ';');
  assert.deepEqual(parseDelimited('a\tb\n1\t2').rows, [['1', '2']]);
  assert.equal(parseDelimited('a\tb\n1\t2').delimiter, '\t');
  assert.deepEqual(parseDelimited('a|b|c\n1|2|3').rows, [['1', '2', '3']]);
  const p = parseDelimited('# exported by hand\n\na,b\n   # an indented note\n1,2\n\n,\n3,4\n');
  assert.deepEqual(p.header, ['a', 'b']);
  assert.deepEqual(p.rows, [['1', '2'], ['3', '4']]);
});

test('parseDelimited: ragged rows are padded or cut and counted; numeric first rows are data', () => {
  const p = parseDelimited('a,b,c\n1,2\n1,2,3,4\n1,2,3');
  assert.deepEqual(p.rows, [['1', '2', ''], ['1', '2', '3'], ['1', '2', '3']]);
  assert.equal(p.fixed, 2);
  const bare = parseDelimited('1,2,3\n4,5,6');
  assert.deepEqual(bare.header, ['COL 1', 'COL 2', 'COL 3']);
  assert.equal(bare.rows.length, 2);
  assert.deepEqual(parseDelimited('x,,x\n1,2,3').header, ['x', 'COL 2', 'x 3'], 'blank and repeated headers get names');
});

test('parseDelimited: readable errors for empty text and too many columns', () => {
  assert.throws(() => parseDelimited(''), e => e instanceof core.ScanError && /empty/.test(e.message));
  assert.throws(() => parseDelimited('# only a comment\n\n'), /No rows found/);
  const wide = Array.from({ length: 65 }, (_, k) => `c${k}`).join(',');
  assert.throws(() => parseDelimited(`${wide}\n${wide}`), /65 columns; Holo Scan reads at most 64/);
});

/* ------------------------------------------------------------- profiling */

test('profiling: currency, thousands, percent, k and M, European decimals', () => {
  const r = autoScan('item;price;load;size;ratio\nA;$1,250,000;37.5%;1.5k;0,5\nB;$845,000;12%;2M;1,25\nC;$612,500;5%;3;2\nD;$99;50%;4k;3,5', { name: 'mixed.csv' });
  const col = name => r.columns.find(c => c.name === name);
  assert.deepEqual([col('price').kind, col('price').unit, col('price').min, col('price').max], ['number', '$', 99, 1250000]);
  assert.deepEqual([col('load').unit, col('load').min, col('load').max], ['%', 5, 50]);
  assert.deepEqual([col('size').min, col('size').max], [3, 2e6]);
  assert.deepEqual([col('ratio').min, col('ratio').max], [0.5, 3.5]);
  assert.equal(r.measure, 'price');
  assert.equal(col('price').role, 'measure');
});

test('profiling: dates, flags, ids and categories', () => {
  const rows = [
    ['AZ-10001', '2025-03-14', 'Yes', 'North', 'Oak St', '12', '2001'],
    ['AZ-10002', '2025-03-14T10:00:00Z', 'no', 'South', 'Elm St', '15', '1999'],
    ['AZ-10003', '2025/03/15', 'YES', 'North', 'Ash Ave', '9', '2010'],
    ['AZ-10004', 'Mar 2025', 'No', 'East', 'Fir Rd', '22', '1985'],
    ['AZ-10005', '2025-03-16T08:30:00+02:00', 'yes', 'South', 'Pine Ln', '18', '2020'],
  ];
  const r = autoScan(['code,listed,pool,area,street,price,year_built', ...rows.map(c => c.join(','))].join('\n'));
  const col = name => r.columns.find(c => c.name === name);
  assert.equal(col('code').kind, 'id');
  assert.equal(col('listed').kind, 'date');
  assert.equal(col('listed').role, 'time');
  assert.equal(col('listed').min, Date.UTC(2025, 2, 1));
  assert.equal(col('listed').max, Date.UTC(2025, 2, 16, 6, 30));
  assert.equal(col('pool').kind, 'bool');
  assert.deepEqual(col('pool').top.slice(0, 2), ['Yes', 'no']);
  assert.equal(col('area').kind, 'category');
  assert.deepEqual(col('area').top, ['North', 'South', 'East']);
  assert.equal(col('area').role, 'group');
  assert.equal(col('street').role, 'label');
  assert.equal(col('year_built').kind, 'number');
  assert.equal(col('year_built').role, 'time', 'a year column stays a number with the time role');
  assert.equal(col('price').role, 'measure');
  const skus = autoScan('sku,qty\n101,4\n102,9\n103,1');
  assert.equal(skus.columns[0].kind, 'id', 'unique numbers under an id header are ids');
  assert.equal(skus.measure, 'qty');
});

test('profiling: HUD labels from headers', () => {
  const headers = ['price_per_sqft', 'squareFeet', 'days_on_market', 'number_of_rooms', 'average_rent (USD)', 'percent_done', 'Latitude', 'longitude', 'property_type', 'x'];
  const r = autoScan(`${headers.join(',')}\n${headers.map((_, k) => k + 1).join(',')}\n${headers.map((_, k) => k * 2 + 3).join(',')}`);
  assert.deepEqual(r.columns.map(c => c.label), ['$/SQFT', 'SQFT', 'DOM', 'NO OF ROOMS', 'AVG RENT', 'PCT DONE', 'LAT', 'LON', 'PROPERTY', 'X']);
  for (const c of r.columns) assert.ok(c.label.length <= 12 && c.label === c.label.toUpperCase(), c.label);
});

/* --------------------------------------------------------------- samples */

for (const [file, best] of SAMPLES) {
  test(`${file}: the expected best view, four or more views, all valid and drawn inside the box`, () => {
    const text = sample(file);
    assert.ok(text.startsWith('# Synthetic sample data for the Holo Scan demo. Invented values, not real records.'), `${file} starts with the synthetic note`);
    const r = autoScan(text, { name: file });
    assert.ok(best.includes(r.views[0].module), `${file}: best is ${r.views[0].module}`);
    assert.ok(r.views.length >= 4, `${file}: ${r.views.length} views`);
    assert.equal(r.skipped, 0);
    assert.ok(r.log.length >= 8 && r.log.length <= 14, `${file}: ${r.log.length} log lines`);
    for (const line of r.log) assert.ok(line.length <= 40 && line === line.toUpperCase(), `${file}: log "${line}"`);
    for (const c of r.columns) assert.ok(c.label.length <= 12 && c.label === c.label.toUpperCase() && c.top.length <= 8, `${file}: column ${c.name}`);
    assert.equal(new Set(r.views.map(v => v.module)).size, r.views.length, `${file}: one view per module`);
    for (const v of r.views) {
      const where = `${file} ${v.code} ${v.module}`;
      assert.equal(v.data.module, v.module, where);
      assert.equal(typeof v.data.name, 'string', where);
      assert.ok(v.title.length <= 24 && v.title === v.title.toUpperCase(), `${where}: title "${v.title}"`);
      assert.ok(/^[A-Z]+-\d\d$/.test(v.code) && v.code.length <= 8, `${where}: code`);
      assert.ok(v.notes.length > 0, `${where}: notes`);
      for (const n of v.notes) assert.ok(n.length <= 48 && n === n.toUpperCase(), `${where}: note "${n}"`);
      assert.equal(scan.normalizeScan(v.data).module, v.module, where);
      for (const [w, h] of [[640, 380], [1080, 1080]]) assertDrawsInside(v.data, w, h, `${where} ${w}x${h}`);
    }
    assert.ok(!DASHES.test(JSON.stringify(r)), `${file}: no em or en dashes in the output`);
  });
}

test('listings: geo views carry axes, labels and flags named after places', () => {
  const r = autoScan(sample('listings-sample.csv'), { name: 'listings-sample.csv' });
  assert.deepEqual(r.views.map(v => v.module), ['contour', 'terrain', 'radar', 'bars', 'volume']);
  assert.equal(r.measure, 'list_price');
  const role = name => r.columns.find(c => c.name === name).role;
  assert.deepEqual(['lat', 'lon', 'neighborhood', 'address', 'list_date', 'year_built', 'sqft'].map(role), ['lat', 'lon', 'group', 'label', 'time', 'time', 'dimension']);
  const [contour, terrain, radar, bars, volume] = r.views;
  assert.deepEqual(contour.data.axes, { x: 'LON', y: 'LAT', z: 'LIST PRICE' });
  assert.equal(contour.data.markers.length, 2);
  for (const mk of contour.data.markers) assert.match(mk.label, /^[A-Z ]+ \$\d+(\.\d+)?[KM]$/);
  assert.equal(terrain.data.scanRow, terrain.data.markers[0].row);
  assert.equal(radar.data.unit, 'MI');
  assert.ok(radar.data.contacts.length <= 64 && radar.data.contacts.filter(c => c.label).length <= 6);
  assert.ok(radar.notes.some(n => /^SQUARE SINGLE FAMILY/.test(n)) && radar.notes.some(n => /^RANGE \d+(\.\d+)? MI FROM CENTRE$/.test(n)));
  assert.equal(bars.data.rowLabels.length, 12);
  assert.deepEqual(bars.data.colLabels, ['SINGLE FAM', 'TOWNHOME', 'CONDO', 'MULTI-FAMILY']);
  assert.deepEqual(volume.data.axes, { x: 'SQFT', y: 'YEAR BUILT', z: 'LIST PRICE' });
  assert.equal(volume.data.points.length, 256);
  // The runner-up ($3.535M) sits beside the top point, so the second flag goes to the third-highest
  // home and says so: 3RD, not 2ND.
  const cubeFlags = volume.data.points.filter(p => p.label);
  assert.deepEqual(cubeFlags.map(p => p.label.split(' ')[0]).sort(), ['3RD', 'TOP']);
  const third = cubeFlags.find(p => p.label.startsWith('3RD '));
  assert.equal(volume.data.points.filter(p => p.z > third.z).length, 2);
  assert.deepEqual(r.log.slice(0, 2), ['READ LISTINGS-SAMPLE.CSV', '320 ROWS / 22 COLUMNS / 0 SKIPPED']);
  assert.ok(r.log.includes('GEO: LAT + LON') && r.log.includes('GROUP: NEIGHBORHOOD (12)') && r.log.includes('BEST: CONTOUR MAP'));
});

test('telemetry and sales: time views bin by hour and by month', () => {
  const t = autoScan(sample('telemetry-sample.csv'));
  assert.equal(t.measure, 'cpu_pct');
  const ridges = t.views[0].data;
  assert.equal(ridges.heights.length, 16);
  assert.equal(ridges.heights[0].length, 48);
  assert.match(ridges.markers[0].label, /^[A-Z]+-[A-Z]+-\d\d \d\dH \d+(\.\d+)?%$/);
  const teleBars = t.views.find(v => v.module === 'bars').data;
  assert.deepEqual(teleBars.colLabels.slice(0, 3), ['00H', '04H', '08H']);
  // Bars stand on zero: the domain runs from 0 to the highest bar, not from the lowest bar.
  assert.equal(teleBars.domain[0], 0);
  assert.equal(teleBars.domain[1], Math.max(...teleBars.heights.flat()));
  assert.ok(t.views.find(v => v.module === 'radar').notes.includes('BEARING: HOUR OF DAY'));
  const s = autoScan(sample('sales-sample.csv'));
  assert.equal(s.measure, 'revenue');
  assert.equal(s.views[0].data.heights.length, 10);
  assert.equal(s.views[0].data.heights[0].length, 36);
  assert.deepEqual(s.views.find(v => v.module === 'bars').data.colLabels.slice(0, 5), ['23Q1', '23Q2', '23Q3', '23Q4', '24Q1']);
  assert.ok(s.views.find(v => v.module === 'radar').notes.includes('BEARING: MONTH OF YEAR'));
});

/* --------------------------------------------------------------- options */

test('a measure override changes the measure and the views; an unknown one is refused readably', () => {
  const text = sample('listings-sample.csv');
  const base = autoScan(text);
  const sqft = autoScan(text, { measure: 'sqft' });
  assert.equal(sqft.measure, 'sqft');
  assert.equal(sqft.columns.find(c => c.name === 'sqft').role, 'measure');
  assert.equal(sqft.views[0].data.axes.z, 'SQFT');
  assert.notDeepEqual(sqft.views[0].data.heights, base.views[0].data.heights);
  assert.equal(autoScan(text, { measure: 'DOM' }).measure, 'days_on_market', 'a label works too');
  assert.throws(
    () => autoScan(text, { measure: 'nope' }),
    e => e instanceof core.ScanError && /No column of numbers is named "nope"\. Use one of: list_price, sold_price, sqft/.test(e.message),
  );
});

test('maxRows reads the first rows and counts the rest as skipped', () => {
  const r = autoScan(sample('sales-sample.csv'), { maxRows: 400 });
  assert.equal(r.rows, 400);
  assert.equal(r.skipped, 1040);
  assert.ok(r.log.includes('400 ROWS / 7 COLUMNS / 1040 SKIPPED'));
});

/* ------------------------------------------------------------------ JSON */

test('JSON records: arrays, objects holding them, text or values; the union of keys in first-seen order', () => {
  const records = Array.from({ length: 24 }, (_, k) => ({ region: ['North', 'South', 'East', 'West'][k % 4], month: `2024-${String(1 + Math.floor(k / 4)).padStart(2, '0')}`, sales: 100 + ((k * 37) % 50), ...(k === 5 ? { note: 'late' } : {}) }));
  const a = autoScan(records);
  assert.deepEqual(a.columns.map(c => c.name), ['region', 'month', 'sales', 'note']);
  assert.equal(a.rows, 24);
  assert.equal(a.measure, 'sales');
  assert.ok(a.log.includes('FORMAT: JSON RECORDS'));
  assert.equal(JSON.stringify(autoScan(JSON.stringify({ meta: { by: 'hand' }, rows: records }))), JSON.stringify(a));
  for (const v of a.views) assert.equal(scan.normalizeScan(v.data).module, v.module);
  assert.throws(() => autoScan('{"rows": 3}'), /No table found in this JSON/);
  assert.throws(() => autoScan('[{"a": 1}, '), /looks like JSON but does not parse/);
});

test('a Holo Scan v1 dataset passes through as the only view', () => {
  const data = presetById('survey').data;
  for (const input of [data, JSON.stringify(data)]) {
    const r = autoScan(input, { name: 'survey.json' });
    assert.equal(r.views.length, 1);
    const [v] = r.views;
    assert.equal(v.module, 'contour');
    assert.equal(v.title, 'SURVEY CONTOURS');
    assert.equal(scan.normalizeScan(v.data).name, 'Survey contours');
    assert.ok(r.log.length >= 8 && r.log.every(l => l.length <= 40 && l === l.toUpperCase()));
  }
  assert.throws(() => autoScan({ module: 'radar', contacts: [{ range: 1 }] }), /Contact 1 needs a bearing/);
});

/* ------------------------------------------------------- other shapes */

test('tables without geo or time: numbers give a cube first, categories give bars first', () => {
  const rand = core.mulberry32(5);
  const lines = ['segment,width,depth,weight,score'];
  for (let k = 0; k < 120; k++) lines.push(`${['Alpha', 'Beta', 'Gamma', 'Delta'][k % 4]},${(10 + 90 * rand()).toFixed(1)},${(5 + 20 * rand()).toFixed(1)},${(1 + 9 * rand()).toFixed(2)},${Math.round(100 * rand())}`);
  const num = autoScan(lines.join('\n'));
  assert.equal(num.views[0].module, 'volume');
  assert.ok(num.views.length >= 4);
  const cat = autoScan(['team,status,points', ...Array.from({ length: 60 }, (_, k) => `${['Red', 'Blue', 'Gold'][k % 3]},${['Open', 'Closed'][k % 2]},${(k * 7) % 31}`)].join('\n'));
  assert.equal(cat.views[0].module, 'bars');
  assert.ok(cat.views.length >= 3 && !cat.views.some(v => v.module === 'volume'));
  for (const r of [num, cat]) for (const v of r.views) assertDrawsInside(v.data, 640, 380, `${v.code} ${v.module}`);
});

/* ----------------------------------------------- determinism and speed */

test('the same input gives the same output', () => {
  for (const [file] of SAMPLES) {
    const text = sample(file);
    assert.equal(JSON.stringify(autoScan(text, { name: file })), JSON.stringify(autoScan(text, { name: file })), file);
  }
});

test('5000 rows by 30 columns map in under 300 ms', () => {
  const rand = core.mulberry32(99);
  const header = ['id', 'lat', 'lon', 'zone', 'kind', 'listed'];
  for (let k = header.length; k < 30; k++) header.push(`metric_${k}`);
  const lines = [header.join(',')];
  for (let i = 0; i < 5000; i++) {
    const cells = [`R-${10000 + i}`, (40 + rand()).toFixed(5), (-75 - rand()).toFixed(5), `Z${Math.floor(rand() * 12)}`, ['A', 'B', 'C'][i % 3], new Date(Date.UTC(2024, 0, 1) + Math.floor(rand() * 365) * 86400000).toISOString().slice(0, 10)];
    for (let k = cells.length; k < 30; k++) cells.push((rand() * 1000 * k).toFixed(2));
    lines.push(cells.join(','));
  }
  const text = lines.join('\n');
  const cold = performance.now();
  autoScan(text);
  const coldMs = performance.now() - cold;
  const t0 = performance.now();
  const r = autoScan(text);
  const ms = performance.now() - t0;
  assert.equal(r.rows, 5000);
  assert.equal(r.columns.length, 30);
  assert.ok(r.views.length >= 4);
  assert.ok(ms < 300, `took ${ms.toFixed(0)} ms (first run ${coldMs.toFixed(0)} ms)`);
});

/* ------------------------------------------------- messy real-world tables */

const rows = (k, f) => Array.from({ length: k }, (_, i) => f(i));
const col = (r, name) => r.columns.find(c => c.name === name);

test('European tables: 1.234,56 and 1.234 read as thousands in a decimal-comma column; accents fold (ZURICH, not Z RICH)', () => {
  const towns = ['München', 'Köln', 'Zürich', 'Genève'];
  const r = autoScan(['Stadt;Preis;Fläche', ...rows(24, i => `${towns[i % 4]};${(150000 + i * 23456.78).toLocaleString('de-DE', { minimumFractionDigits: 2 })};${i % 2 ? '1.250' : `${40 + i},5`}`)].join('\n'));
  assert.deepEqual([col(r, 'Preis').min, col(r, 'Preis').max], [150000, 689505.94]);
  assert.equal(col(r, 'Fläche').max, 1250, 'a dot groups thousands once the column writes decimal commas');
  assert.equal(col(r, 'Fläche').label, 'FLACHE');
  const text = JSON.stringify(r.views);
  assert.ok(text.includes('ZURICH') && text.includes('MUNCHEN') && !/Z RICH|M NCHEN/.test(text), 'names keep their letters');
  assert.equal(autoScan('a,b\nx,"1.234,5"\ny,"2.000.000"\nz,"3"').columns[1].max, 2e6, 'unambiguous European cells read right in any column');
});

test('dates: US, day-first, dotted, Excel dd-mmm-yyyy and AM or PM all read as time', () => {
  const t = (cells, k = 0) => autoScan(['when,store,sales', ...cells.map((c, i) => `${c},${'ABC'[i % 3]},${100 + i}`)].join('\n')).columns[k];
  const us = t(['11/17/2026', '1/2/2026', '12/31/2025', '3/4/2026']);
  assert.deepEqual([us.kind, us.min, us.max], ['date', Date.UTC(2025, 11, 31), Date.UTC(2026, 10, 17)]);
  assert.equal(t(['17/11/2026', '05/11/2026', '01/02/2026', '30/01/2026']).max, Date.UTC(2026, 10, 17), 'a day above 12 makes the column day first');
  assert.equal(t(['17.11.2026', '05.11.2026', '01.02.2026', '30.01.2026']).min, Date.UTC(2026, 0, 30), 'dotted dates are day first');
  assert.equal(t(['17-Nov-2026', '2-Jan-2026', '9-Mar-2026', '30-Sep-2026']).max, Date.UTC(2026, 10, 17));
  assert.equal(t(['11/17/2026 2:30 PM', '11/17/2026 12:05 AM', '11/18/2026 9:00 am', '11/18/2026 11:59 PM']).max, Date.UTC(2026, 10, 18, 23, 59));
  // Dates with no time of day never get the hour clock, which would put every contact at north.
  const daily = autoScan(['day,sales', ...rows(90, i => `2026-0${1 + Math.floor(i / 30)}-${String(1 + (i % 28)).padStart(2, '0')},${100 + ((i * 37) % 50)}`)].join('\n'));
  const scope = daily.views.find(v => v.module === 'radar');
  assert.ok(scope.notes.includes('BEARING: TIME, START AT NORTH'));
  assert.ok(new Set(scope.data.contacts.map(c => c.bearing)).size > 30);
});

test('numbers: N/A, dashes and #N/A count as empty; (1,234) and a minus sign are negatives; zip codes group', () => {
  const r = autoScan(['region,sales,cost,delta,acct', ...rows(30, i => `${['North', 'South', 'East'][i % 3]},${i % 3 ? 100 + i : 'N/A'},${i % 4 ? 50 + i : '#N/A'},${i % 5 ? '−' : '-'}${i},${i % 2 ? `"(${i},000)"` : `${i}`}`)].join('\n'));
  assert.deepEqual(['sales', 'cost', 'delta', 'acct'].map(n => col(r, n).kind), ['number', 'number', 'number', 'number']);
  assert.deepEqual([col(r, 'delta').min, col(r, 'acct').min, col(r, 'acct').max], [-29, -29000, 28]);
  const zips = autoScan(['zip,price,sqft', ...rows(40, i => `${['02134', '02139', '85001', '85004'][i % 4]},${200000 + ((i * 7919) % 41) * 5000},${900 + i * 20}`)].join('\n'));
  assert.deepEqual([col(zips, 'zip').kind, col(zips, 'zip').role, col(zips, 'zip').top[0]], ['category', 'group', '02134']);
  assert.ok(!zips.views.some(v => v.data.axes && v.data.axes.x === 'ZIP'), 'a zip code is never an axis of numbers');
});

test('geo: swapped columns, rows at 0, 0 and out-of-range rows', () => {
  const rand = core.mulberry32(3);
  const table = (fn) => ['name,lat,lon,price', ...rows(60, i => fn(i, 33.4 + rand() * 0.3, -112.1 + rand() * 0.3, 200000 + Math.round(rand() * 800000)))].join('\n');
  const swapped = autoScan(table((i, la, lo, p) => `P${i},${lo.toFixed(5)},${la.toFixed(5)},${p}`));
  assert.equal(swapped.views[0].module, 'contour');
  assert.ok(swapped.log.includes('GEO: LAT + LON, SWAPPED'));
  assert.equal(col(swapped, 'lon').role, 'lat');
  const island = autoScan(table((i, la, lo, p) => (i < 2 ? `P${i},0,0,${p}` : i === 2 ? `P${i},999,${lo},${p}` : `P${i},${la.toFixed(5)},${lo.toFixed(5)},${p}`)));
  assert.equal(island.views[0].module, 'contour');
  assert.ok(island.views[0].notes.includes('57 ROWS ON 40 X 30 GRID'), island.views[0].notes.join(' | '));
});

test('Excel exports: a sep= line, a title above the header, dashes in the file name', () => {
  const sep = autoScan(['sep=;', 'region;sales;cost', ...rows(20, i => `${'NSE'[i % 3]};${100 + i};${50 + (i % 9)}`)].join('\n'));
  assert.deepEqual(sep.columns.map(c => c.name), ['region', 'sales', 'cost']);
  const titled = autoScan(['Sales Report Q3 2026', 'Generated 2026-11-17,,,', '', 'region,month,sales,cost', ...rows(30, i => `${['North', 'South', 'East'][i % 3]},2026-0${1 + (i % 9)},${100 + i},${50 + (i % 9)}`)].join('\n'), { name: 'sales – Q3 — final.csv' });
  assert.deepEqual(titled.columns.map(c => c.name), ['region', 'month', 'sales', 'cost']);
  assert.equal(titled.rows, 30);
  assert.equal(titled.log[0], 'READ SALES - Q3 - FINAL.CSV');
  assert.ok(!DASHES.test(JSON.stringify([titled.log, titled.views])), 'no em or en dashes in the log, notes or data names');
  assert.deepEqual(parseDelimited('a 3,a,a\n1,2,3').header, ['a 3', 'a', 'a 3 3'], 'made-up names stay unique');
  const used = parseDelimited(['price,area,,,,,', ...rows(5, i => `${i + 1},${i * 2},,,,,`)].join('\n'));
  assert.deepEqual([used.header.slice(0, 2), used.rows.length], [['price', 'area'], 5], 'trailing empty columns keep the header');
  assert.deepEqual(parseDelimited('Report\nname,price\nAda,1\nBo,2').header, ['name', 'price'], 'a title above a two-column table');
});

test('JSON: metadata beside the records, JSON Lines and a list of rows', () => {
  const recs = rows(20, i => ({ region: ['N', 'S', 'E'][i % 3], sales: 100 + i }));
  for (const input of [{ source: 'export.csv', rows: recs }, { points: recs }]) {
    const r = autoScan(JSON.stringify(input));
    assert.deepEqual([r.measure, r.rows, r.log.includes('FORMAT: JSON RECORDS')], ['sales', 20, true], JSON.stringify(Object.keys(input)));
  }
  assert.equal(autoScan(recs.map(r => JSON.stringify(r)).join('\n')).rows, 20, 'JSON Lines');
  const grid = autoScan(JSON.stringify([['region', 'sales'], ...recs.map(r => [r.region, r.sales])]));
  assert.deepEqual([grid.columns.map(c => c.name), grid.rows, grid.log.includes('FORMAT: JSON ROWS')], [['region', 'sales'], 20, true]);
});

test('time series without a group: flags read the series value in its own unit, not the 0 to 1 scale', () => {
  const r = autoScan(['date,cpu_pct,mem_gb,latency_ms', ...rows(96, i => `2026-11-${String(1 + Math.floor(i / 24)).padStart(2, '0')}T${String(i % 24).padStart(2, '0')}:00:00Z,${(20 + 60 * Math.abs(Math.sin(i / 8))).toFixed(1)}%,${(4 + (i % 9) * 0.5).toFixed(1)},${30 + ((i * 17) % 40)}`)].join('\n'));
  for (const v of r.views.filter(x => x.module === 'terrain' || x.module === 'bars')) {
    assert.equal(v.data.axes.z, 'SCALED');
    for (const mk of v.data.markers) assert.match(mk.label, /^(CPU PCT .*\d%|MEM GB .*\d|LATENCY MS .*\d)$/, mk.label);
    assert.ok(v.data.markers.some(mk => /\d\d(\.\d)?%$/.test(mk.label)), `${v.module}: a CPU flag in percent`);
  }
});

/* ---------------------------------------------------------------- errors */

test('readable errors: empty file, header only, no column of numbers', () => {
  assert.throws(() => autoScan(''), e => e instanceof core.ScanError && /The file is empty/.test(e.message));
  assert.throws(() => autoScan('  \n\n '), /The file is empty/);
  assert.throws(() => autoScan('a,b,c\n'), /header but no rows of values/);
  assert.throws(() => autoScan('name,colour\nAda,red\nBo,blue'), e => e instanceof core.ScanError && e.message === 'No column of numbers to plot. Add one, for example a price or a count.');
  assert.throws(() => autoScan('a,b,c\n1,2,3'), e => e instanceof core.ScanError && /^One row of values is too few to draw\./.test(e.message), 'nothing to draw is an error, not an empty result');
});
