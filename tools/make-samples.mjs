// Writes the three sample tables in data/samples/ that show off the Holo Scan auto-mapper.
// Every value is invented and comes from a seeded generator, so each run writes the same files.
//   listings-sample.csv   320 real-estate listings in a fictional metro laid over the Phoenix area
//   telemetry-sample.csv  48 hours of game server telemetry, every 15 minutes, 16 hosts
//   sales-sample.csv      3 years of monthly sales, 10 regions by 4 product lines
// Usage: node tools/make-samples.mjs
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'data', 'samples');
const NOTE = '# Synthetic sample data for the Holo Scan demo. Invented values, not real records.';

/** Small deterministic PRNG (mulberry32). */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A standard normal sample (Box-Muller). */
const gaussOf = rand => () => Math.sqrt(-2 * Math.log(Math.max(1e-9, rand()))) * Math.cos(2 * Math.PI * rand());
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const pick = (rand, list) => list[Math.floor(rand() * list.length)];
const money = v => `$${Math.round(v).toLocaleString('en-US')}`;
const roundTo = (v, step) => Math.round(v / step) * step;
const isoDay = ms => new Date(ms).toISOString().slice(0, 10);
const DAY = 86400000;

/** A quoted CSV cell, with any quote inside doubled. */
const quoted = v => `"${String(v).replace(/"/g, '""')}"`;

function write(name, header, rows) {
  const text = [NOTE, header.join(','), ...rows.map(r => r.join(','))].join('\n') + '\n';
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, name), text);
  console.log(`wrote data/samples/${name} (${rows.length} rows, ${text.length.toLocaleString('en-US')} chars)`);
}

/* -------------------------------------------------------------- listings */

// Twelve invented neighbourhoods. ppsf is the price level in dollars per square foot;
// mix is the share of Single Family, Condo, Townhome and Multi-Family listings.
// The three luxury areas sit on the edges, so the price surface has three clear peaks.
const HOODS = [
  { name: 'Saguaro Heights', lat: 33.652, lon: -111.862, spread: 0.03, ppsf: 545, mix: [0.92, 0, 0.08, 0], years: [1996, 2024], pool: 0.92, lot: 2.9, n: 26, luxury: true },
  { name: 'Ironwood Estates', lat: 33.318, lon: -111.808, spread: 0.028, ppsf: 470, mix: [0.94, 0, 0.06, 0], years: [2001, 2024], pool: 0.88, lot: 2.4, n: 24, luxury: true },
  { name: 'Canyon Ridge', lat: 33.658, lon: -112.212, spread: 0.032, ppsf: 405, mix: [0.84, 0.04, 0.12, 0], years: [1988, 2021], pool: 0.72, lot: 1.8, n: 26, luxury: true },
  { name: 'Midtown Flats', lat: 33.456, lon: -112.074, spread: 0.022, ppsf: 365, mix: [0.12, 0.6, 0.2, 0.08], years: [1962, 2024], pool: 0.15, lot: 0.8, n: 36 },
  { name: 'Old Mill District', lat: 33.43, lon: -112.028, spread: 0.022, ppsf: 330, mix: [0.45, 0.25, 0.15, 0.15], years: [1918, 1972], pool: 0.2, lot: 0.9, n: 30 },
  { name: 'Riverside Commons', lat: 33.4, lon: -112.104, spread: 0.025, ppsf: 255, mix: [0.3, 0.35, 0.3, 0.05], years: [1978, 2016], pool: 0.25, lot: 0.85, n: 28 },
  { name: 'North Arroyo', lat: 33.552, lon: -112.058, spread: 0.03, ppsf: 280, mix: [0.75, 0.05, 0.15, 0.05], years: [1975, 2010], pool: 0.45, lot: 1.1, n: 28 },
  { name: 'Desert Bloom', lat: 33.472, lon: -112.252, spread: 0.032, ppsf: 240, mix: [0.8, 0, 0.2, 0], years: [2006, 2025], pool: 0.35, lot: 1, n: 28 },
  { name: 'Sunset Mesa', lat: 33.356, lon: -112.214, spread: 0.03, ppsf: 215, mix: [0.8, 0.02, 0.1, 0.08], years: [1984, 2012], pool: 0.3, lot: 1, n: 26 },
  { name: 'Copper Basin', lat: 33.31, lon: -112.052, spread: 0.03, ppsf: 195, mix: [0.7, 0.05, 0.1, 0.15], years: [1958, 1998], pool: 0.2, lot: 0.95, n: 26 },
  { name: 'Palo Verde Park', lat: 33.5, lon: -111.942, spread: 0.028, ppsf: 310, mix: [0.8, 0.05, 0.15, 0], years: [1972, 2008], pool: 0.5, lot: 1.2, n: 22 },
  { name: 'Quartz Hill', lat: 33.386, lon: -111.912, spread: 0.028, ppsf: 335, mix: [0.85, 0, 0.15, 0], years: [1990, 2019], pool: 0.55, lot: 1.3, n: 20 },
];
const TYPES = ['Single Family', 'Condo', 'Townhome', 'Multi-Family'];
const STREETS = ['Ocotillo Way', 'Mesquite Ln', 'Copper Trail', 'Saguaro Dr', 'Palo Verde Rd', 'Ironwood Ct', 'Agave St', 'Cholla Ave', 'Juniper Pl', 'Desert Willow Ln', 'Sonoran Pkwy', 'Quail Run', 'Javelina Trl', 'Coyote Pass', 'Mariposa St', 'Brittlebush Ave', 'Creosote Way', 'Verbena Dr', 'Sagebrush Ct', 'Yucca Ln', 'Tumbleweed Rd', 'Arroyo Vista Dr', 'Canyon Wren Way', 'Roadrunner Pl'];
const METRO = { lat: 33.452, lon: -112.072 };
const SNAPSHOT = Date.UTC(2026, 9, 31);

function listings() {
  const rand = mulberry32(20261117);
  const gauss = gaussOf(rand);
  const rows = [];
  let id = 10001;
  for (const hood of HOODS) {
    for (let k = 0; k < hood.n; k++) {
      // Property type from the neighbourhood's mix.
      let r = rand();
      let type = 0;
      while (type < 3 && r > hood.mix[type]) r -= hood.mix[type++];
      const condo = type === 1;
      // Position: around the centre; condos lean toward the middle of the metro.
      let lat = hood.lat + gauss() * hood.spread;
      let lon = hood.lon + (gauss() * hood.spread) / Math.cos((hood.lat * Math.PI) / 180);
      if (condo) {
        lat += (METRO.lat - lat) * 0.3;
        lon += (METRO.lon - lon) * 0.3;
      }
      // Size by type; luxury homes are bigger.
      const sqft = Math.round(
        type === 0 ? (hood.luxury ? 2900 + 2700 * rand() ** 1.2 : 1250 + 1900 * rand()) : condo ? 620 + 880 * rand() : type === 2 ? 1050 + 1000 * rand() : 1900 + 2200 * rand(),
      );
      const yearBuilt = Math.round(hood.years[0] + (hood.years[1] - hood.years[0]) * (condo ? 0.35 + 0.65 * rand() : rand()));
      const garage = condo ? (rand() < 0.4 ? 1 : 0) : type === 2 ? 1 + (rand() < 0.5 ? 1 : 0) : type === 3 ? Math.floor(rand() * 3) : hood.luxury ? 3 + (rand() < 0.4 ? 1 : 0) : 2 + (rand() < 0.2 ? 1 : 0) - (rand() < 0.15 ? 1 : 0);
      const pool = type === 0 ? rand() < hood.pool : type === 2 ? rand() < hood.pool * 0.2 : type === 3 ? rand() < 0.15 : false;
      // Price: size times the neighbourhood level, an age factor, pool and garage bonuses, and noise.
      const age = 2026 - yearBuilt;
      const ageFactor = clamp(1 - 0.0035 * Math.max(0, age - 5), 0.78, 1) + (yearBuilt < 1945 ? 0.08 : 0);
      const typeFactor = [1, 1.05, 0.97, 0.9][type];
      const raw = sqft * hood.ppsf * typeFactor * ageFactor * (pool ? 1.07 : 1) * (1 + 0.025 * garage) * Math.exp(0.09 * gauss());
      const listPrice = raw >= 1e6 ? roundTo(raw, 5000) : roundTo(raw, 500);
      // Status and dates: pricier listings stay on the market longer.
      const roll = rand();
      const status = roll < 0.44 ? 'Active' : roll < 0.58 ? 'Pending' : 'Sold';
      const dom = clamp(Math.round((6 + 24 * (listPrice / 600000) ** 0.9) * Math.exp(0.35 * gauss())), 1, 240);
      let listDate;
      if (status === 'Active') listDate = SNAPSHOT - Math.min(dom, 300) * DAY;
      else if (status === 'Pending') listDate = Date.UTC(2026, 2, 1) + Math.floor(rand() * 200) * DAY;
      else listDate = Date.UTC(2025, 0, 2) + Math.floor(rand() * 590) * DAY;
      const soldPrice = status === 'Sold' ? roundTo(listPrice * (0.955 + 0.06 * rand() - 0.02 * Math.min(1, listPrice / 2e6)), 500) : null;
      const lotSqft = condo ? null : type === 2 ? Math.round(1800 + 1400 * rand()) : type === 3 ? Math.round(7000 + 4000 * rand()) : roundTo(6000 * hood.lot * Math.exp(0.28 * gauss()), 10);
      const beds = condo ? clamp(Math.round(sqft / 560 + 0.3 * gauss()), 1, 3) : type === 3 ? clamp(Math.round(sqft / 520), 3, 8) : clamp(Math.round(sqft / 650 + 0.3 * gauss()), 2, 6);
      const baths = clamp(Math.round((beds * 0.75 + 0.5 + 0.4 * gauss()) * 2) / 2, 1, beds + 1);
      const hoa = condo ? Math.round(240 + 280 * rand()) : type === 2 ? Math.round(140 + 140 * rand()) : type === 3 ? 0 : hood.luxury ? (rand() < 0.6 ? Math.round(120 + 260 * rand()) : 0) : rand() < 0.35 ? Math.round(35 + 85 * rand()) : 0;
      const dist = Math.hypot(lat - METRO.lat, (lon - METRO.lon) * Math.cos((METRO.lat * Math.PI) / 180));
      const walk = clamp(Math.round(96 - 230 * dist + 6 * gauss()), 4, 99);
      const school = clamp(Math.round(hood.ppsf / 55 + 1.2 * gauss()), 1, 10);
      // Address: a number, maybe a direction, an invented street, and a unit for most condos.
      const dir = rand() < 0.6 ? `${pick(rand, ['N', 'S', 'E', 'W'])} ` : '';
      const unit = condo || (type === 2 && rand() < 0.3) ? `, Unit ${1 + Math.floor(rand() * 40)}` : '';
      const address = `${100 + Math.floor(rand() * 9800)} ${dir}${pick(rand, STREETS)}${unit}`;
      rows.push([
        `AZ-${id++}`,
        quoted(address),
        hood.name,
        TYPES[type],
        status,
        isoDay(listDate),
        quoted(money(listPrice)),
        soldPrice === null ? '' : quoted(money(soldPrice)),
        sqft,
        lotSqft === null ? '' : lotSqft,
        beds,
        baths,
        yearBuilt,
        garage,
        pool ? 'Yes' : 'No',
        hoa,
        dom,
        Math.round(listPrice / sqft),
        walk,
        school,
        lat.toFixed(5),
        lon.toFixed(5),
      ]);
    }
  }
  // Interleave the neighbourhoods so the file reads like an export, not a sorted list.
  const order = rows.map((_, k) => k).sort((a, b) => ((a * 7919) % rows.length) - ((b * 7919) % rows.length) || a - b);
  const header = ['listing_id', 'address', 'neighborhood', 'property_type', 'status', 'list_date', 'list_price', 'sold_price', 'sqft', 'lot_sqft', 'beds', 'baths', 'year_built', 'garage_spaces', 'pool', 'hoa_monthly', 'days_on_market', 'price_per_sqft', 'walk_score', 'school_rating', 'lat', 'lon'];
  write('listings-sample.csv', header, order.map(k => rows[k]));
}

/* ------------------------------------------------------------- telemetry */

// Four regions, four hosts each. Players peak in each region's local evening, so the
// daily rhythm shifts by time zone; one incident hits three hosts on the second day.
const REGIONS = [
  { id: 'us-east', offset: -5, base: 30 },
  { id: 'us-west', offset: -8, base: 34 },
  { id: 'eu-west', offset: 0, base: 26 },
  { id: 'ap-south', offset: 5.5, base: 48 },
];
const INCIDENT = { hosts: ['eu-west-03', 'eu-west-04', 'us-east-02'], from: 30, to: 33.5 };

function telemetry() {
  const rand = mulberry32(48151623);
  const gauss = gaussOf(rand);
  const hosts = [];
  for (const region of REGIONS) {
    for (let k = 1; k <= 4; k++) hosts.push({ name: `${region.id}-0${k}`, region, cap: 900 + Math.round(500 * rand()), cpu0: 8 + 8 * rand(), mem0: 5 + 3 * rand() });
  }
  const wrapGap = (h, at) => {
    const d = Math.abs(h - at) % 24;
    return Math.min(d, 24 - d);
  };
  const t0 = Date.UTC(2026, 9, 14);
  const rows = [];
  for (let step = 0; step < 192; step++) {
    const ms = t0 + step * 15 * 60000;
    const hoursIn = step / 4;
    const stamp = new Date(ms).toISOString().replace('.000Z', 'Z');
    for (const h of hosts) {
      const local = (((hoursIn + h.region.offset) % 24) + 24) % 24;
      const evening = Math.exp(-(wrapGap(local, 20.5) ** 2) / (2 * 3.2 ** 2));
      const lunch = 0.35 * Math.exp(-(wrapGap(local, 13) ** 2) / (2 * 2.2 ** 2));
      const load = clamp((0.16 + 0.74 * Math.min(1, evening + lunch)) * (1 + 0.06 * gauss()), 0.05, 1);
      const players = Math.round(h.cap * load);
      const hit = INCIDENT.hosts.includes(h.name) && hoursIn >= INCIDENT.from && hoursIn < INCIDENT.to;
      const cpu = hit ? 92 + 7 * rand() : clamp(h.cpu0 + 74 * load + 3.5 * gauss(), 3, 97);
      const latency = hit ? 600 + 350 * rand() : h.region.base + 0.045 * players + 6 * gauss();
      const mem = h.mem0 + 18 * load + 1.2 * gauss() + (hit ? 6 : 0);
      const errors = hit ? 40 + Math.round(140 * rand()) : Math.max(0, Math.round(0.4 + 6 * (cpu / 100) ** 4 + gauss()));
      rows.push([stamp, h.name, h.region.id, `${cpu.toFixed(1)}%`, mem.toFixed(1), Math.round(latency), players, errors]);
    }
  }
  write('telemetry-sample.csv', ['timestamp', 'host', 'region', 'cpu_pct', 'mem_gb', 'latency_ms', 'players', 'errors'], rows);
}

/* ----------------------------------------------------------------- sales */

// Ten invented regions, four product lines, each with its own season; steady growth,
// and Summit breaks out from the pack.
const SALES_REGIONS = [
  { name: 'North Coast', scale: 1.15, growth: 0.1 },
  { name: 'Harbor', scale: 0.95, growth: 0.08 },
  { name: 'Summit', scale: 1.5, growth: 0.34 },
  { name: 'Prairie', scale: 0.7, growth: 0.06 },
  { name: 'Lakeside', scale: 0.85, growth: 0.11 },
  { name: 'Mesa', scale: 0.8, growth: 0.09 },
  { name: 'Pinecrest', scale: 0.65, growth: 0.12 },
  { name: 'Redrock', scale: 0.9, growth: 0.07 },
  { name: 'Bayview', scale: 1.05, growth: 0.1 },
  { name: 'Goldfield', scale: 0.6, growth: 0.05 },
];
// season: twelve monthly factors from January.
const LINES = [
  { name: 'Outdoor Gear', price: 68, units: 520, margin: 38, returns: 0.03, season: [0.55, 0.6, 0.8, 1, 1.25, 1.5, 1.6, 1.45, 1.1, 0.85, 0.75, 0.9] },
  { name: 'Home Goods', price: 42, units: 760, margin: 44, returns: 0.025, season: [0.8, 0.75, 0.85, 0.9, 0.95, 0.9, 0.9, 0.95, 1, 1.1, 1.45, 1.75] },
  { name: 'Fitness', price: 55, units: 430, margin: 41, returns: 0.04, season: [1.7, 1.35, 1.15, 1, 0.95, 0.9, 0.85, 0.85, 0.95, 0.9, 0.85, 0.75] },
  { name: 'Electronics', price: 210, units: 260, margin: 22, returns: 0.06, season: [0.85, 0.75, 0.8, 0.8, 0.85, 0.85, 0.9, 0.95, 0.95, 1.05, 1.6, 1.9] },
];

function sales() {
  const rand = mulberry32(36003600);
  const gauss = gaussOf(rand);
  const rows = [];
  for (let m = 0; m < 36; m++) {
    const year = 2023 + Math.floor(m / 12);
    const month = m % 12;
    const label = `${year}-${String(month + 1).padStart(2, '0')}`;
    for (const region of SALES_REGIONS) {
      // Summit's breakout builds through the second year.
      const surge = region.name === 'Summit' ? 1 + 0.9 / (1 + Math.exp(-(m - 18) / 2.5)) : 1;
      const growth = (1 + region.growth) ** (m / 12) * surge;
      for (const line of LINES) {
        const units = Math.max(1, Math.round(line.units * region.scale * line.season[month] * growth * Math.exp(0.08 * gauss())));
        const revenue = units * line.price * (1 + 0.03 * gauss());
        const margin = line.margin + 2 * gauss() + (region.name === 'Summit' ? 2.5 : 0);
        const returns = Math.max(0, Math.round(units * line.returns * Math.exp(0.3 * gauss())));
        rows.push([label, region.name, line.name, units, `$${revenue.toFixed(2)}`, margin.toFixed(1), returns]);
      }
    }
  }
  write('sales-sample.csv', ['month', 'region', 'product_line', 'units', 'revenue', 'margin_pct', 'returns'], rows);
}

listings();
telemetry();
sales();
