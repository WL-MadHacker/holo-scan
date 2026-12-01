/**
 * Holo Scan auto-mapper: reads a CSV, TSV or JSON table, works out what each column holds
 * (numbers, dates, categories, flags, ids, text; latitude and longitude; a measure and a
 * group) and maps the table onto every module it can feed, best view first. Every view's
 * data is plain schema v1 data. Pure and deterministic: the same table gives the same views.
 */
import { ScanError, fail, isNum, isObject, isList, readName, clamp, pad2, r1 } from './scan-core.ts';
import type { ScanModuleId } from './scan-core.ts';
import { findPeaks } from './terrain.ts';
import { normalizeScan, moduleInfo } from './scan.ts';

export type AutoKind = 'number' | 'date' | 'category' | 'bool' | 'id' | 'text';
export type AutoRole = 'lat' | 'lon' | 'measure' | 'time' | 'group' | 'label' | 'dimension' | 'none';

/** One column as profiled. */
export interface AutoColumn {
  /** The header as written. */
  name: string;
  /** Uppercase HUD label, at most 12 characters. */
  label: string;
  kind: AutoKind;
  role: AutoRole;
  /** How many cells hold a value. */
  filled: number;
  distinct: number;
  /** Set for numbers and dates (dates as epoch ms, UTC). */
  min: number | null;
  max: number | null;
  mean: number | null;
  /** '$', '%' or ''. */
  unit: string;
  /** The most common values of a category or flag, at most 8. */
  top: string[];
}

/** One module's view of the table. */
export interface AutoView {
  module: ScanModuleId;
  /** Uppercase, at most 24 characters. */
  title: string;
  /** Like 'GEO-01', at most 8 characters. */
  code: string;
  /** Valid v1 data for the module, with "module" and "name". */
  data: Record<string, unknown>;
  /** What was mapped to what: uppercase, at most 48 characters each. */
  notes: string[];
}

export interface AutoOptions {
  /** File or table name, for the log and the data names. */
  name?: string;
  /** The column to plot, by name or label. */
  measure?: string;
  /** Rows read at most (default 5000); the rest are counted as skipped. */
  maxRows?: number;
}

export interface AutoResult {
  name: string;
  rows: number;
  skipped: number;
  columns: AutoColumn[];
  /** The measure column's name. */
  measure: string | null;
  /** Best first. */
  views: AutoView[];
  /** 8 to 14 uppercase terminal lines, at most 40 characters each. */
  log: string[];
}

/** A column with its cells: num holds numbers, or epoch ms for dates; null where empty or unreadable. */
interface AutoCol {
  info: AutoColumn;
  words: string[];
  str: string[];
  num: (number | null)[];
  sd: number;
}

interface AutoAxes {
  x: string;
  y: string;
  z: string;
}

const AUTO_MAX_COLS = 64;
const AUTO_DAY = 86400000;
const AUTO_SHAPES = ['SQUARE', 'DIAMOND', 'RING', 'TRIANGLE'];
const AUTO_KINDS = ['contact', 'target', 'friend', 'unknown'];
const AUTO_NO_NUMBERS = 'No column of numbers to plot. Add one, for example a price or a count.';
/** Headers of columns that name rows: a unique one is text even in a short table. */
const AUTO_LABEL_KEYS = ['name', 'title', 'address', 'street', 'listing', 'host', 'product'];
/** Headers of columns whose numbers are names, not amounts: ids, codes, zip and FIPS codes. */
const AUTO_ID_KEYS = ['id', 'uuid', 'key', 'code', 'sku', 'mls', 'zip', 'zipcode', 'postcode', 'fips'];
/** Em, en and figure dashes and the minus sign, which the HUD writes as a hyphen. Written as escapes so the bundles stay ASCII and load the same whatever charset a server sends. */
const AUTO_DASH_RE = /[\u2012-\u2015\u2212]/g;

/** Uppercase with accents dropped (ZURICH, not Z RICH) and dashes as hyphens. */
const autoFold = (s: string): string => s.toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(AUTO_DASH_RE, '-');

/** The most common positive number in a list, the larger on a tie; 0 when there is none. */
function autoModeOf(list: number[]): number {
  const freq = new Map<number, number>();
  for (const v of list) if (v > 0) freq.set(v, (freq.get(v) ?? 0) + 1);
  let mode = 0;
  let top = 0;
  freq.forEach((f, v) => {
    if (f > top || (f === top && v > mode)) {
      mode = v;
      top = f;
    }
  });
  return mode;
}

/* --------------------------------------------------------------- parsing */

/** Index just past the line break at i (CRLF, LF or CR); i itself at the end of the text. */
const autoEol = (text: string, i: number): number => (text[i] === '\r' && text[i + 1] === '\n' ? i + 2 : i < text.length ? i + 1 : i);

/** The delimiter whose count outside quotes holds steady over the first lines (a title line above the header aside); ties go to the higher count. */
function autoDelimiter(text: string): string {
  const lines = text.slice(0, 65536).split(/\r\n|\n|\r/).filter(l => l.trim() !== '' && l.trim()[0] !== '#').slice(0, 12);
  let best = ',';
  let bestScore = 0;
  for (const d of [',', ';', '\t', '|']) {
    const counts = lines.map(line => {
      let n = 0;
      let quoted = false;
      for (const ch of line) {
        if (ch === '"') quoted = !quoted;
        else if (ch === d && !quoted) n++;
      }
      return n;
    });
    const mode = autoModeOf(counts);
    if (!mode) continue;
    const score = counts.filter(n => n === mode).length / counts.length + mode / 1000;
    if (score > bestScore) {
      best = d;
      bestScore = score;
    }
  }
  return best;
}

/** Unique header names; an empty one becomes COL n. */
function autoHeaders(cells: string[]): string[] {
  const seen = new Set<string>();
  return cells.map((c, k) => {
    let name = c || `COL ${k + 1}`;
    while (seen.has(name)) name = `${name} ${k + 1}`;
    seen.add(name);
    return name;
  });
}

/**
 * Header and rows from records of cells. Lines above the header with fewer cells than the
 * table (a report title, an export date) are skipped. A first row of numbers is data, and the
 * columns are named COL 1, COL 2 and so on. Short rows are padded and long ones cut; fixed counts them.
 */
function autoShape(records: string[][]): { header: string[]; rows: string[][]; fixed: number } {
  const filled = (r: string[]): number => r.filter(c => c !== '').length;
  // Compared by filled cells, so trailing empty columns (Excel's used range) never hide the header.
  const mode = autoModeOf(records.slice(0, 50).map(filled));
  let start = 0;
  while (start < records.length - 1 && mode >= 2 && (records[start].length === 1 || 2 * filled(records[start]) < mode)) start++;
  const first = records[start];
  const width = first.length;
  if (width > AUTO_MAX_COLS) fail(`This table has ${width} columns; Holo Scan reads at most ${AUTO_MAX_COLS}. Remove some and try again.`);
  const isHeader = first.some(c => c !== '' && autoNumber(c) === null);
  let fixed = 0;
  const rows = records.slice(isHeader ? start + 1 : start).map(r => {
    if (r.length === width) return r;
    fixed++;
    const out = r.slice(0, width);
    while (out.length < width) out.push('');
    return out;
  });
  return { header: isHeader ? autoHeaders(first) : first.map((_c, k) => `COL ${k + 1}`), rows, fixed };
}

/**
 * Split delimited text into a header and rows. Strips a byte order mark, skips blank lines
 * and lines starting with #, detects comma, semicolon, tab or pipe (or reads Excel's sep= line),
 * and reads RFC 4180 quotes (delimiters, line breaks and doubled quotes inside). Then autoShape
 * finds the header: lines above it, a first row of numbers, ragged rows.
 */
export function parseDelimited(text: string): { header: string[]; rows: string[][]; delimiter: string; fixed: number } {
  let src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (!src.trim()) fail('The file is empty. Add a header row and rows of values.');
  // Excel writes "sep=;" as a first line to name the delimiter.
  const hint = /^sep=([^\r\n])[ \t]*(?:\r\n|\n|\r|$)/i.exec(src);
  if (hint) src = src.slice(hint[0].length);
  const d = hint ? hint[1] : autoDelimiter(src);
  const n = src.length;
  const records: string[][] = [];
  let i = 0;
  while (i < n) {
    let j = i;
    while (src[j] === ' ' || src[j] === '\t') j++;
    if (src[j] === '#') {
      while (j < n && src[j] !== '\n' && src[j] !== '\r') j++;
      i = autoEol(src, j);
      continue;
    }
    const cells: string[] = [];
    for (;;) {
      let k = i;
      while (src[k] === ' ') k++;
      let cell = '';
      let from = i;
      if (src[k] === '"') {
        k++;
        for (;;) {
          const q = src.indexOf('"', k);
          if (q < 0) {
            cell += src.slice(k);
            k = n;
            break;
          }
          cell += src.slice(k, q);
          k = q + 1;
          if (src[k] !== '"') break;
          cell += '"';
          k++;
        }
        from = k;
      }
      while (k < n && src[k] !== d && src[k] !== '\n' && src[k] !== '\r') k++;
      cells.push((cell + src.slice(from, k)).trim());
      if (src[k] !== d) {
        i = autoEol(src, k);
        break;
      }
      i = k + 1;
    }
    if (cells.some(c => c !== '')) records.push(cells);
  }
  if (!records.length) fail('No rows found: every line is blank or a # comment.');
  return Object.assign(autoShape(records), { delimiter: d });
}

/* ---------------------------------------------------------------- values */

const AUTO_NUM_RE = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i;
const AUTO_ISO_RE = /^(\d{4})[-/](\d{1,2})(?:[-/](\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?)?)?$/i;
/** Day, month and year as numbers: 11/17/2026, 17/11/2026, 17.11.2026 or 11-17-2026, maybe a time and AM or PM; a 2-digit year only with slashes. */
const AUTO_DMY_RE = /^(\d{1,2})([/.-])(\d{1,2})\2(\d{4}|\d{2})(?:,?[ T]+(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(?:([ap])\.?m\.?)?)?$/i;
const AUTO_NAMED_RE = /^(?:(\d{1,2})(?:st|nd|rd|th)?[\s-]+)?([a-z]{3,9})\.?,?[\s-]+(?:(\d{1,2})(?:st|nd|rd|th)?,?[\s-]+)?(\d{4})$/i;
const AUTO_MONTH_NAMES = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const AUTO_BOOL_RE = /^(?:yes|no|true|false|y|n)$/i;
const AUTO_CODE_RE = /^[a-z]{0,8}[-_#.]?\d{2,}[-a-z0-9]*$/i;
/** Cells that mean no value: N/A, NaN, null, dashes, spreadsheet errors. */
const AUTO_NULL_RE = /^(?:n\/?a|#n\/a|nan|null|none|nil|-+|\u2013|\u2014|\?|#(?:value|div\/0|ref|num|name|null)[!?]?)$/i;
/** Dots that group thousands and a decimal comma (1.234,56), or two or more dot groups (1.234.567). */
const AUTO_EU_RE = /^[-+]?\d{1,3}(?:(?:\.\d{3})+,\d+|(?:\.\d{3}){2,})$/;

/**
 * A cell as a number: currency signs, thousands separators and spaces dropped, a trailing % noted,
 * k, M and B scaled, (1,234) and a minus sign read as negatives. comma: the column writes decimals
 * with a comma, so dots group thousands (1.234 is 1234).
 */
function autoNumber(cell: string, comma = false): { v: number; dollar: boolean; pct: boolean } | null {
  let s = cell.replace(/\s+/g, '').replace(AUTO_DASH_RE, '-');
  if (!s || s.length > 40) return null;
  const neg = s[0] === '(' && s[s.length - 1] === ')';
  if (neg) s = s.slice(1, -1);
  const dollar = s.includes('$');
  s = s.replace(/[$\u20ac\u00a3\u00a5]/g, '');
  const pct = s.endsWith('%');
  if (pct) s = s.slice(0, -1);
  const last = s[s.length - 1];
  const scale = last === 'k' || last === 'K' ? 1e3 : last === 'M' ? 1e6 : last === 'B' ? 1e9 : 1;
  if (scale > 1) s = s.slice(0, -1);
  if (comma || AUTO_EU_RE.test(s)) s = s.replace(/\./g, '').replace(',', '.');
  else s = /^[-+]?\d+,\d{1,2}$/.test(s) ? s.replace(',', '.') : s.replace(/,/g, '');
  if (!AUTO_NUM_RE.test(s) || (neg && /^[-+]/.test(s))) return null;
  const v = (neg ? -1 : 1) * Number(s) * scale;
  return Number.isFinite(v) ? { v, dollar, pct } : null;
}

/** True when a column writes decimals with a comma (1.234,56, 0,5) more often than with a point (1,234.56, 0.5), going by its first 400 such cells. */
function autoCommaDecimal(cells: string[]): boolean {
  let eu = 0;
  let us = 0;
  for (const c of cells) {
    if (eu + us >= 400) break;
    if (!/[.,]/.test(c)) continue;
    const s = c.replace(/[\s$\u20ac\u00a3\u00a5%()]/g, '');
    if (AUTO_EU_RE.test(s) || (/^[-+]?[\d.]*\d,\d+$/.test(s) && !/^[-+]?\d{1,3}(?:,\d{3})+$/.test(s))) eu++;
    else if (/^[-+]?[\d,]*\d\.\d+$/.test(s) && !/^[-+]?\d{1,3}(?:\.\d{3})+$/.test(s)) us++;
  }
  return eu > us;
}

/** True when a column of numeric dates puts the day first: some first number above 12, or dots (17.11.2026). */
const autoDayFirst = (cells: string[]): boolean =>
  cells.some(c => {
    const m = AUTO_DMY_RE.exec(c);
    return m !== null && (m[2] === '.' || Number(m[1]) > 12);
  });

/** A cell as epoch ms, UTC: ISO dates, date-times and year-months; numeric dates (day first when dayFirst); or a month name with a year. */
function autoDate(cell: string, dayFirst = false): number | null {
  const m = AUTO_ISO_RE.exec(cell);
  if (m) {
    const month = Number(m[2]);
    const day = Number(m[3] || 1);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    let t = Date.UTC(Number(m[1]), month - 1, day, Number(m[4] || 0), Number(m[5] || 0), Number(m[6] || 0));
    const zone = (m[7] || 'Z').replace(':', '');
    if (zone.length === 5) t -= (zone[0] === '-' ? -1 : 1) * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(3))) * 60000;
    return t;
  }
  const u = AUTO_DMY_RE.exec(cell);
  if (u) {
    const a = Number(u[1]);
    const b = Number(u[3]);
    const [day, month] = dayFirst ? [a, b] : [b, a];
    if (u[4].length === 2 && u[2] !== '/') return null;
    const year = u[4].length === 2 ? (Number(u[4]) < 50 ? 2000 : 1900) + Number(u[4]) : Number(u[4]);
    let hour = Number(u[5] || 0);
    if (u[8]) hour = (hour % 12) + (u[8].toLowerCase() === 'p' ? 12 : 0);
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || Number(u[6] || 0) > 59) return null;
    return Date.UTC(year, month - 1, day, hour, Number(u[6] || 0), Number(u[7] || 0));
  }
  const w = AUTO_NAMED_RE.exec(cell);
  if (!w) return null;
  const word = w[2].toLowerCase();
  const k = AUTO_MONTH_NAMES.findIndex(name => name.startsWith(word));
  const day = Number(w[1] || w[3] || 1);
  return k < 0 || day > 31 ? null : Date.UTC(Number(w[4]), k, day);
}

/** Header words, lower case: snake_case, kebab-case and camelCase split. */
const autoWords = (header: string): string[] => header.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(w => w !== '');

/** Index of the first key (in key order) that is one of the words, or its plural; -1 when none is. */
function autoMatch(words: string[], keys: string[]): number {
  for (let k = 0; k < keys.length; k++) if (words.some(w => w === keys[k] || w === `${keys[k]}s`)) return k;
  return -1;
}

/** The column whose header matches the earliest key; ties go to the earlier column. */
function autoBest(cols: AutoCol[], keys: string[]): AutoCol | null {
  let best: AutoCol | null = null;
  let at = keys.length;
  for (const c of cols) {
    const k = autoMatch(c.words, keys);
    if (k >= 0 && k < at) {
      best = c;
      at = k;
    }
  }
  return best;
}

/* ---------------------------------------------------------------- labels */

const AUTO_ABBR: [RegExp, string][] = [
  [/\bPRICE PER (?:SQUARE (?:FOOT|FEET)|SQ ?FT)\b/g, '$/SQFT'],
  [/\b(?:SQUARE (?:FOOT|FEET)|SQ FT)\b/g, 'SQFT'],
  [/\bDAYS ON MARKET\b/g, 'DOM'],
  [/\bNUMBER\b/g, 'NO'],
  [/\bAVERAGE\b/g, 'AVG'],
  [/\bPERCENT(?:AGE)?\b/g, 'PCT'],
  [/\bLATITUDE\b/g, 'LAT'],
  [/\bLONGITUDE\b/g, 'LON'],
];

const AUTO_SHORT: Readonly<Record<string, string | undefined>> = { HEIGHTS: 'HTS', DISTRICT: 'DIST', ESTATES: 'EST', COMMONS: 'CMNS', MOUNTAIN: 'MTN', CENTER: 'CTR', CENTRE: 'CTR', PARK: 'PK', FAMILY: 'FAM' };

/** Cut to max characters, at a space when that keeps at least 4. */
function autoFit(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max + 1).lastIndexOf(' ');
  return (cut >= 4 ? s.slice(0, cut) : s.slice(0, max)).trim();
}

/** A HUD label from a header: words split, units in brackets dropped, common words shortened, at most 12 characters. */
function autoLabel(header: string, k: number): string {
  let s = autoFold(header.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/\s*[([{][^)\]}]*[)\]}]/g, '').replace(/_+/g, ' '));
  for (const [re, to] of AUTO_ABBR) s = s.replace(re, to);
  return autoFit(s.replace(/[^A-Z0-9 /%$.-]/g, ' ').replace(/\s+/g, ' ').trim(), 12) || `COL ${k + 1}`;
}

/** A value as a HUD name: uppercase, the part before any comma, long words shortened when it does not fit. */
function autoName(value: string, max: number): string {
  let s = autoFold(value.split(',')[0])
    .replace(/[^A-Z0-9 &/%$.#-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length > max) s = s.split(' ').map(w => AUTO_SHORT[w] ?? w).join(' ');
  return autoFit(s, max);
}

/** Three significant digits, uppercase (so 5e-7 reads 5E-7). */
const autoSig = (v: number): string => String(Number(v.toPrecision(3))).toUpperCase();

/** A compact value with its unit: 1250000 $ is $1.25M, 845000 $ is $845K, 37.5 % is 37.5%. */
function autoCompact(v: number, unit: string): string {
  if (unit === '%') return `${autoSig(v)}%`;
  let a = Math.abs(v);
  let k = 0;
  while (a >= 999.5 && k < 4) {
    a /= 1000;
    k++;
  }
  return `${v < 0 ? '-' : ''}${unit === '$' ? '$' : ''}${autoSig(a)}${['', 'K', 'M', 'B', 'T'][k]}`;
}

/** A flag label: a name and a compact value, at most 32 characters. */
const autoFlag = (name: string, v: number, unit: string): string => `${name ? `${name} ` : ''}${autoCompact(v, unit)}`.slice(0, 32);

/** A view title: the measure label and a phrase, shortened to fit 24 characters. */
function autoTitle(ml: string, phrase: string): string {
  const full = `${ml} ${phrase}`;
  return full.length <= 24 ? full : autoFit(`${ml.split(' ').pop() ?? ml} ${phrase}`, 24);
}

/** Items joined with ' / ' into lines of at most 48 characters. */
function autoPack(items: string[]): string[] {
  const out: string[] = [];
  for (const item of items) {
    const k = out.length - 1;
    if (k >= 0 && out[k].length + 3 + item.length <= 48) out[k] += ` / ${item}`;
    else out.push(item);
  }
  return out;
}

/* ----------------------------------------------------------------- stats */

const autoSorted = (vals: number[]): number[] => vals.slice().sort((a, b) => a - b);

/** Linear quantile of sorted values, q 0..1. */
function autoQuantile(sorted: number[], q: number): number {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  return sorted[lo] + (sorted[Math.min(lo + 1, sorted.length - 1)] - sorted[lo]) * (pos - lo);
}

const autoMedian = (vals: number[]): number => autoQuantile(autoSorted(vals), 0.5);

/** Lowest and highest of a list, without spreading it into arguments. */
function autoSpan(vals: number[]): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of vals) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  return [lo, hi];
}

/** Rounds values to four significant digits of a span, to keep data small. */
function autoRounder(lo: number, hi: number): (v: number) => number {
  const e = Math.floor(Math.log10(hi - lo || Math.abs(hi) || 1)) - 3;
  const step = 10 ** e;
  return e < 0 ? v => Number((Math.round(v / step) * step).toFixed(Math.min(20, -e))) : v => Math.round(v / step) * step;
}

/** Round up to a tidy scale end: 1, 1.5, 2, 2.5, 3, 4, 5, 6 or 8 times a power of ten. */
function autoTidy(v: number): number {
  if (!(v > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const s of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8]) if (s * p >= v * (1 - 1e-9)) return Number((s * p).toPrecision(6));
  return Number((10 * p).toPrecision(6));
}

/** Up to k items spread evenly through a list. */
const autoSpread = <T>(list: T[], k: number): T[] => (list.length <= k ? list.slice() : Array.from({ length: k }, (_v, i) => list[Math.floor(((i + 0.5) * list.length) / k)]));

/** Up to max indices in list order: the top highest by value, then an even sample of the rest. */
function autoPick(count: number, value: (k: number) => number, top: number, max: number): number[] {
  const all = Array.from({ length: count }, (_v, k) => k);
  const head = all
    .slice()
    .sort((a, b) => value(b) - value(a) || a - b)
    .slice(0, Math.min(top, max));
  const taken = new Set(head);
  return head.concat(autoSpread(all.filter(k => !taken.has(k)), max - head.length)).sort((a, b) => a - b);
}

/** Each cell the mean of its 3 by 3 neighbourhood. */
function autoSmooth(z: number[][]): number[][] {
  return z.map((row, r) =>
    row.map((_v, c) => {
      let sum = 0;
      let n = 0;
      for (let a = Math.max(0, r - 1); a <= Math.min(z.length - 1, r + 1); a++) {
        for (let b = Math.max(0, c - 1); b <= Math.min(row.length - 1, c + 1); b++) {
          sum += z[a][b];
          n++;
        }
      }
      return sum / n;
    }),
  );
}

/** Empty cells (null) filled by inverse distance weighting of the filled ones, power 2. */
function autoFill(z: (number | null)[][]): number[][] {
  const known: [number, number, number][] = [];
  z.forEach((row, r) => row.forEach((v, c) => v !== null && known.push([r, c, v])));
  return z.map((row, r) =>
    row.map((v, c) => {
      if (v !== null) return v;
      let sw = 0;
      let sv = 0;
      for (const [a, b, w0] of known) {
        const w = 1 / ((a - r) ** 2 + (b - c) ** 2);
        sw += w;
        sv += w * w0;
      }
      return sw > 0 ? sv / sw : 0;
    }),
  );
}

/* ------------------------------------------------------------- profiling */

/** Read every column: kind, cells as numbers or dates, statistics and its label. Roles come later. */
function autoProfile(header: string[], rows: string[][]): AutoCol[] {
  const n = rows.length;
  const all = autoRows(n, () => true);
  return header.map((name, c) => {
    const str = rows.map(r => r[c]);
    const comma = autoCommaDecimal(str);
    const dayFirst = autoDayFirst(str);
    const nums: (number | null)[] = [];
    const dates: (number | null)[] = [];
    const seen = new Set<string>();
    let filled = 0;
    let numeric = 0;
    let dated = 0;
    let bools = 0;
    let codes = 0;
    let blanks = 0;
    let dollar = false;
    let pct = false;
    for (const s of str) {
      nums.push(null);
      dates.push(null);
      if (!s) continue;
      filled++;
      seen.add(s);
      const p = autoNumber(s, comma);
      if (p) {
        numeric++;
        nums[nums.length - 1] = p.v;
        dollar = dollar || p.dollar;
        pct = pct || p.pct;
        continue;
      }
      const t = autoDate(s, dayFirst);
      if (t !== null) {
        dated++;
        dates[dates.length - 1] = t;
      } else if (AUTO_BOOL_RE.test(s)) bools++;
      else if (AUTO_CODE_RE.test(s)) codes++;
      else if (AUTO_NULL_RE.test(s)) blanks++;
    }
    const words = autoWords(name);
    const distinct = seen.size;
    const unique = filled > 1 && distinct === filled && filled >= 0.9 * n;
    const idName = autoMatch(words, AUTO_ID_KEYS) >= 0;
    // N/A, dashes and spreadsheet errors do not count against a column of numbers, dates or flags.
    const known = filled - blanks;
    const few = (distinct <= 24 || (n > 80 && distinct <= 0.3 * n)) && !(unique && autoMatch(words, AUTO_LABEL_KEYS) >= 0);
    let kind: AutoKind = 'text';
    if (!known) kind = 'text';
    else if (bools === known) kind = 'bool';
    else if (dated >= 0.8 * known) kind = 'date';
    else if (numeric >= 0.8 * known && idName && !unique && few) kind = 'category';
    else if (numeric >= 0.8 * known) kind = idName && unique ? 'id' : 'number';
    else if (unique && (idName || codes >= 0.9 * filled)) kind = 'id';
    else if (few) kind = 'category';
    const num = kind === 'number' ? nums : kind === 'date' ? dates : str.map(() => null);
    const vals = num.filter((v): v is number => v !== null);
    const [lo, hi] = autoSpan(vals);
    const mean = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
    const sd = mean === null ? 0 : Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length);
    const unit = kind !== 'number' ? '' : dollar ? '$' : pct || autoMatch(words, ['pct', 'percent', 'percentage']) >= 0 ? '%' : '';
    const info: AutoColumn = { name, label: autoLabel(name, c), kind, role: 'none', filled, distinct, min: vals.length ? lo : null, max: vals.length ? hi : null, mean, unit, top: [] };
    const col: AutoCol = { info, words, str, num, sd };
    if (kind === 'category' || kind === 'bool') info.top = autoRank(col, all, () => 1).slice(0, 8);
    return col;
  });
}

/** A year column: whole numbers from 1000 to 3000 under a header that says year, yr or built. */
const autoIsYear = (c: AutoCol): boolean =>
  c.info.kind === 'number' && c.words.some(w => w === 'year' || w === 'yr' || w === 'built') && (c.info.min ?? 0) >= 1000 && (c.info.max ?? 0) <= 3000;

/** Spread relative to size, for picking the most varied numbers. */
const autoCv = (c: AutoCol): number => c.sd / Math.max(Math.abs(c.info.mean ?? 0), 1e-9);

/* ------------------------------------------------------------- data out */

const autoVal = (c: AutoCol, i: number): number => c.num[i] ?? 0;

/** Row indices 0..n-1 that pass a test. */
const autoRows = (n: number, keep: (i: number) => boolean): number[] => Array.from({ length: n }, (_v, i) => i).filter(keep);

/** The values of a column over some rows, by total weight (largest first), then by first appearance. */
function autoRank(col: AutoCol, rows: number[], weight: (i: number) => number): string[] {
  const total = new Map<string, number>();
  for (const i of rows) {
    const s = col.str[i];
    if (s) total.set(s, (total.get(s) ?? 0) + weight(i));
  }
  return Array.from(total.keys())
    .map((k, j) => ({ k, j, w: total.get(k) ?? 0 }))
    .sort((a, b) => b.w - a.w || a.j - b.j)
    .map(e => e.k);
}

/** Rows of a grid: a category's top values, or blocks of rows in file order when there is no category. */
interface AutoGroup {
  label: string;
  names: string[];
  of: (i: number) => number;
}

function autoGroupOf(col: AutoCol | null, rows: number[], weight: (i: number) => number, limit: number): AutoGroup {
  if (col) {
    const names = autoRank(col, rows, weight).slice(0, limit);
    const at = new Map<string, number>();
    names.forEach((s, k) => at.set(s, k));
    return { label: col.info.label, names, of: i => at.get(col.str[i]) ?? -1 };
  }
  const k = Math.max(1, Math.min(limit, 8, rows.length));
  const pos = new Map<number, number>();
  rows.forEach((i, p) => pos.set(i, Math.floor((p * k) / rows.length)));
  const names = Array.from({ length: k }, (_v, g) => `ROWS ${Math.floor((g * rows.length) / k) + 1}-${Math.floor(((g + 1) * rows.length) / k)}`);
  return { label: 'ROW BLOCK', names, of: i => pos.get(i) ?? -1 };
}

/** Lowest and highest value of a grid. */
const autoGridSpan = (z: number[][]): [number, number] => autoSpan(([] as number[]).concat(...z));

/** A grid rounded to four significant digits of its span. */
function autoRoundGrid(z: number[][]): number[][] {
  const round = autoRounder(...autoGridSpan(z));
  return z.map(row => row.map(round));
}

/**
 * Terrain, contour or bar data from a grid (row 0 at the back, or the top of a map), with flags
 * on the two highest separate peaks, or the two highest bars, labelled by flag(row, col).
 */
function autoGridData(module: 'terrain' | 'contour' | 'bars', z: number[][], axes: AutoAxes, flag: (r: number, c: number) => string, extra: Record<string, unknown> = {}, sep: number | null = null): Record<string, unknown> {
  let cells: { row: number; col: number }[];
  if (module === 'bars') {
    const all: { row: number; col: number; v: number }[] = [];
    z.forEach((line, row) => line.forEach((v, col) => all.push({ row, col, v })));
    cells = all.sort((a, b) => b.v - a.v || a.row - b.row || a.col - b.col).slice(0, 2);
  } else {
    const [lo, hi] = autoGridSpan(z);
    cells = hi > lo ? findPeaks(z.map(row => row.map(v => (v - lo) / (hi - lo))), 2, sep) : [];
  }
  const markers = cells.map((p, k) => ({ row: p.row, col: p.col, label: flag(p.row, p.col).slice(0, 32), style: k ? 'outline' : 'solid' }));
  const heights = autoRoundGrid(z);
  const data: Record<string, unknown> = { heights, axes, markers };
  if (module === 'terrain') Object.assign(data, { relief: 0.45, scanRow: markers.length ? markers[0].row : null });
  if (module === 'contour') Object.assign(data, { levels: 9, majorEvery: 3, scanRow: null });
  if (module === 'bars') {
    Object.assign(data, { relief: 0.45, bars: { rows: z.length, cols: z[0].length } });
    // Bars stand on zero, so their lengths compare as the values do (an average of 40 draws half as
    // tall as one of 80); only negative data moves the floor below zero.
    const [lo, hi] = autoGridSpan(heights);
    const floor = Math.min(0, lo);
    if (hi > floor) data.domain = [floor, hi];
  }
  return Object.assign(data, extra);
}

/** A radar contact before selection: kind is 0 to 3 (contact, target, friend, unknown). */
interface AutoBlip {
  bearing: number;
  range: number;
  kind: number;
  v: number;
  name: string;
}

/**
 * Ring Scanner data: at most 64 contacts (the 8 highest values, then an even sample of the rest),
 * a tidy range at the 95th percentile, and flags on the 6 highest values that sit apart.
 */
function autoRadarData(blips: AutoBlip[], unit: string, valueUnit: string): { data: Record<string, unknown>; range: number } {
  const picked = autoPick(blips.length, k => blips[k].v, 8, 64).map(k => blips[k]);
  const range = autoTidy(autoQuantile(autoSorted(blips.map(b => b.range)), 0.95));
  const round = autoRounder(0, range);
  const spot = (b: AutoBlip): [number, number] => {
    const r = Math.min(1, b.range / range);
    const a = (b.bearing * Math.PI) / 180;
    return [r * Math.sin(a), r * Math.cos(a)];
  };
  const order = picked.slice().sort((a, b) => b.v - a.v);
  // Different names among the 8 highest first, then any; always 0.4 of the radius apart so the flags fit.
  const flagged: AutoBlip[] = [];
  for (const pass of [0, 1]) {
    for (const b of pass ? order : order.slice(0, 8)) {
      const [x, y] = spot(b);
      const clear = flagged.every(f => f !== b && (pass || f.name !== b.name) && Math.hypot(spot(f)[0] - x, spot(f)[1] - y) >= 0.4);
      if (flagged.length < 6 && clear) flagged.push(b);
    }
  }
  const contacts = picked.map(b => {
    const c: Record<string, unknown> = { bearing: r1(b.bearing), range: round(Math.max(0, b.range)), kind: AUTO_KINDS[b.kind] };
    if (flagged.includes(b)) c.label = autoFlag(autoName(b.name, 12), b.v, valueUnit);
    return c;
  });
  return { data: { range, unit, rings: 4, sweep: order.length ? r1(order[0].bearing) : 45, contacts }, range };
}

/** A shape legend: the first four values as square, diamond, ring and triangle. */
const autoLegend = (names: string[]): string[] => autoPack(names.slice(0, 4).map((s, k) => `${AUTO_SHAPES[k]} ${autoName(s, 16)}`));

interface AutoDot {
  x: number;
  y: number;
  z: number;
  value: number;
}

/** 1ST, 2ND, 3RD, 4TH, ... 11TH, 12TH, 13TH, ... 21ST. */
function autoOrdinal(n: number): string {
  const d = n % 10;
  const teen = n % 100 >= 11 && n % 100 <= 13;
  return `${n}${teen || d === 0 || d > 3 ? 'TH' : d === 1 ? 'ST' : d === 2 ? 'ND' : 'RD'}`;
}

/**
 * Volume Cube data: at most 256 points (the 16 highest z, then an even sample), flags on the two
 * highest that sit apart. The second flag names its true rank among the plotted points: when the
 * runner-up sits beside the top point and is skipped, the flag reads 3RD (or lower), not 2ND.
 */
function autoVolumeData(dots: AutoDot[], axes: AutoAxes, zUnit: string): Record<string, unknown> {
  const picked = autoPick(dots.length, k => dots[k].z, 16, 256).map(k => dots[k]);
  const spans = (['x', 'y', 'z', 'value'] as const).map(key => autoSpan(picked.map(d => d[key])));
  const unit = (d: AutoDot, a: number, key: 'x' | 'y' | 'z'): number => (d[key] - spans[a][0]) / (spans[a][1] - spans[a][0] || 1);
  const far = (p: AutoDot, q: AutoDot): boolean => Math.hypot(unit(p, 0, 'x') - unit(q, 0, 'x'), unit(p, 1, 'y') - unit(q, 1, 'y'), unit(p, 2, 'z') - unit(q, 2, 'z')) > 0.18;
  const flagged: AutoDot[] = [];
  for (const d of picked.slice().sort((a, b) => b.z - a.z)) if (flagged.length < 2 && flagged.every(f => far(f, d))) flagged.push(d);
  const rounds = spans.map(([lo, hi]) => autoRounder(lo, hi));
  const points = picked.map(d => {
    const p: Record<string, unknown> = { x: rounds[0](d.x), y: rounds[1](d.y), z: rounds[2](d.z), value: rounds[3](d.value) };
    const k = flagged.indexOf(d);
    if (k >= 0) p.label = autoFlag(k ? autoOrdinal(1 + picked.filter(q => q.z > d.z).length) : 'TOP', d.z, zUnit);
    return p;
  });
  return { points, axes };
}

/* ----------------------------------------------------------------- views */

interface AutoCtx {
  n: number;
  m: AutoCol;
  /** Measure label and unit. */
  ml: string;
  mu: string;
  group: AutoCol | null;
  label: AutoCol | null;
  /** Names for radar flags: the label column when its values are short, else the group. */
  tag: AutoCol | null;
  /** Numbers other than lat, lon and the measure, in column order. */
  nums: AutoCol[];
  /** Dimensions that vary, most varied first. */
  dims: AutoCol[];
  /** Categories and flags. */
  cats: AutoCol[];
  dates: AutoCol[];
}

const autoView = (module: ScanModuleId, title: string, data: Record<string, unknown>, notes: string[]): AutoView => ({ module, title, code: '', data, notes });

/** A second category for bar columns or radar shapes: 2 to `most` values, a type, class, kind or status first. */
function autoSecond(ctx: AutoCtx, not: AutoCol | null, most: number): AutoCol | null {
  const list = ctx.cats.filter(c => c !== not && c.info.distinct >= 2 && c.info.distinct <= most);
  return autoBest(list, ['type', 'class', 'kind', 'status', 'segment', 'category', 'product', 'line']) ?? list[0] ?? null;
}

/** Up to k bins at the quantiles of a column; each is named by its lowest value. */
function autoQuantBins(col: AutoCol, rows: number[], k: number): AutoGroup {
  const sorted = autoSorted(rows.map(i => autoVal(col, i)));
  const edges = Array.from(new Set(Array.from({ length: k - 1 }, (_v, j) => autoQuantile(sorted, (j + 1) / k)))).filter(e => e > sorted[0]);
  const of = (i: number): number => {
    let b = 0;
    while (b < edges.length && autoVal(col, i) >= edges[b]) b++;
    return b;
  };
  return { label: col.info.label, names: [sorted[0], ...edges].map(e => autoCompact(e, col.info.unit)), of };
}

/** Bar Grid view: median measure per row group and column group, or a row count when count is set. */
function autoBarsView(ctx: AutoCtx, rows: number[], a: AutoGroup, b: AutoGroup, count: boolean): AutoView | null {
  if (a.names.length < 2 || b.names.length < 2) return null;
  const cells = a.names.map(() => b.names.map((): number[] => []));
  for (const i of rows) {
    const r = a.of(i);
    const c = b.of(i);
    if (r >= 0 && c >= 0) cells[r][c].push(autoVal(ctx.m, i));
  }
  const z = cells.map(line => line.map(list => (count ? list.length : list.length ? autoMedian(list) : 0)));
  const unit = count ? '' : ctx.mu;
  const data = autoGridData('bars', z, { x: b.label, y: a.label, z: count ? 'COUNT' : ctx.ml }, (r, c) => autoFlag(autoName(a.names[r], 12), z[r][c], unit), {
    rowLabels: a.names.map(s => autoName(s, 12)),
    colLabels: b.names.map(s => autoName(s, 12)),
  });
  return autoView('bars', autoTitle(ctx.ml, `BY ${a.label}`), data, [`X ${b.label} / Y ${a.label}`, count ? `Z ROWS PER BAR, ${b.label} IN BINS` : `Z MEDIAN ${ctx.ml}, 0 WHERE EMPTY`, `${a.names.length} X ${b.names.length} BARS`]);
}

/** Ring Scanner view by sectors: each group gets an equal slice, spread inside it by a number or by row order. */
function autoSectors(ctx: AutoCtx, rows: number[], spread: AutoCol | null): AutoView | null {
  const g = ctx.group ? autoGroupOf(ctx.group, rows, () => 1, 8) : null;
  const use = rows.filter(i => (!g || g.of(i) >= 0) && (!spread || spread.num[i] !== null));
  if (use.length < 2) return null;
  const parts = g ? g.names.length : 1;
  const size = new Array<number>(parts).fill(0);
  for (const i of use) size[g ? g.of(i) : 0]++;
  const seen = new Array<number>(parts).fill(0);
  const [s0, s1] = spread ? autoSpan(use.map(i => autoVal(spread, i))) : [0, 1];
  const low = Math.min(0, autoSpan(use.map(i => autoVal(ctx.m, i)))[0]);
  const blips = use.map((i): AutoBlip => {
    const k = g ? g.of(i) : 0;
    const u = spread ? (autoVal(spread, i) - s0) / (s1 - s0 || 1) : seen[k]++ / Math.max(1, size[k] - 1);
    return { bearing: ((k + 0.1 + 0.8 * u) * 360) / parts, range: autoVal(ctx.m, i) - low, kind: k < 4 ? k : 0, v: autoVal(ctx.m, i), name: (ctx.tag && ctx.tag.str[i]) || (g ? g.names[k] : '') };
  });
  const { data } = autoRadarData(blips, '', ctx.mu);
  const notes = [g ? `SECTORS: ${g.label} (${parts})` : 'ONE SECTOR: NO GROUP', `BEARING IN SECTOR: ${spread ? spread.info.label : 'ROW ORDER'}`, `RANGE: ${ctx.ml}`];
  return autoView('radar', autoTitle(ctx.ml, 'SECTORS'), data, notes.concat(autoLegend(g ? g.names : [])));
}

/* ------------------------------------------------------------- geo views */

/** Lat and lon: a distance-weighted map (contour and terrain), a radar from the centre, bars and a cube. */
function autoGeo(ctx: AutoCtx, lat: AutoCol, lon: AutoCol): AutoView[] {
  const { m, ml, mu, group, label } = ctx;
  // Rows with a place: coordinates in range, and not 0, 0, where failed geocoding puts a row.
  const rows = autoRows(ctx.n, i => {
    const a = lat.num[i];
    const o = lon.num[i];
    return a !== null && o !== null && m.num[i] !== null && Math.abs(a) <= 90 && Math.abs(o) <= 180 && (a !== 0 || o !== 0);
  });
  if (rows.length < 8) return [];
  const [la0, la1] = autoSpan(rows.map(i => autoVal(lat, i)));
  const [lo0, lo1] = autoSpan(rows.map(i => autoVal(lon, i)));
  const padLat = Math.max((la1 - la0) * 0.05, 0.005);
  const padLon = Math.max((lo1 - lo0) * 0.05, 0.005);
  const latSpan = la1 - la0 + 2 * padLat;
  const lonSpan = lo1 - lo0 + 2 * padLon;
  const C = 40;
  const R = clamp(Math.round((C * latSpan) / (lonSpan * Math.cos((((la0 + la1) / 2) * Math.PI) / 180))), 12, 30);
  // Points in grid cells: x a column from the west edge, y a row from the north edge.
  const pts = rows.map(i => ({ i, x: ((autoVal(lon, i) - lo0 + padLon) / lonSpan) * (C - 1), y: ((la1 + padLat - autoVal(lat, i)) / latSpan) * (R - 1), v: autoVal(m, i) }));
  const lowest = autoSpan(pts.map(p => p.v))[0];
  const idw = (r: number, c: number): number => {
    let sw = 0;
    let sv = 0;
    for (const p of pts) {
      const d2 = (p.x - c) ** 2 + (p.y - r) ** 2;
      if (d2 > 9) continue;
      const w = 1 / (d2 + 0.01);
      sw += w;
      sv += w * p.v;
    }
    return sw > 0 ? sv / sw : lowest;
  };
  const grid = autoSmooth(Array.from({ length: R }, (_v, r) => Array.from({ length: C }, (_w, c) => idw(r, c))));
  const near = (r: number, c: number): string => {
    let best = pts[0];
    for (const p of pts) if ((p.x - c) ** 2 + (p.y - r) ** 2 < (best.x - c) ** 2 + (best.y - r) ** 2) best = p;
    return autoFlag(autoName((group && group.str[best.i]) || (label && label.str[best.i]) || '', 14), grid[r][c], mu);
  };
  const axes = { x: 'LON', y: 'LAT', z: ml };
  const gridNotes = ['X LON / Y LAT', `Z ${ml} WEIGHTED BY DISTANCE`, `${rows.length} ROWS ON ${C} X ${R} GRID`];
  // Peaks a third of the map apart, so the two flags name two places.
  const contour = autoView('contour', autoTitle(ml, 'TOPOGRAPHY'), autoGridData('contour', grid, axes, near, {}, Math.round(R / 3)), gridNotes);
  const terrain = autoView('terrain', autoTitle(ml, 'RELIEF'), autoGridData('terrain', grid, axes, near, {}, Math.round(R / 3)), gridNotes);

  // Radar: bearing and great-circle distance from the median point.
  const rad = Math.PI / 180;
  const cLat = autoMedian(rows.map(i => autoVal(lat, i))) * rad;
  const cLon = autoMedian(rows.map(i => autoVal(lon, i)));
  const miles = la0 >= 24 && la1 <= 50 && lo0 >= -125 && lo1 <= -66;
  const kindCol = autoSecond(ctx, null, 4);
  const kinds = kindCol ? autoRank(kindCol, rows, () => 1) : [];
  const blips = rows.map((i): AutoBlip => {
    const p2 = autoVal(lat, i) * rad;
    const dl = (autoVal(lon, i) - cLon) * rad;
    const h = Math.sin((p2 - cLat) / 2) ** 2 + Math.cos(cLat) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
    const k = kindCol ? kinds.indexOf(kindCol.str[i]) : 0;
    return {
      bearing: (Math.atan2(Math.sin(dl) * Math.cos(p2), Math.cos(cLat) * Math.sin(p2) - Math.sin(cLat) * Math.cos(p2) * Math.cos(dl)) / rad + 360) % 360,
      range: 2 * (miles ? 3958.8 : 6371) * Math.asin(Math.min(1, Math.sqrt(h))),
      kind: k > 0 && k < 4 ? k : 0,
      v: autoVal(m, i),
      name: (ctx.tag && ctx.tag.str[i]) || (group && group.str[i]) || '',
    };
  });
  const scope = autoRadarData(blips, miles ? 'MI' : 'KM', mu);
  const radarNotes = autoLegend(kinds).concat([`RANGE ${scope.range} ${miles ? 'MI' : 'KM'} FROM CENTRE`, `${Math.min(64, rows.length)} OF ${rows.length} ROWS, TOP 8 BY ${ml}`]);
  const radar = autoView('radar', autoTitle(ml, 'RADAR'), scope.data, radarNotes);

  // Bars: the group by a second category, or city blocks.
  const second = group ? autoSecond(ctx, group, 12) : null;
  let bars: AutoView | null = null;
  if (group && second) bars = autoBarsView(ctx, rows, autoGroupOf(group, rows, () => 1, 12), autoGroupOf(second, rows, () => 1, 12), false);
  else {
    const cells = Array.from({ length: 8 }, () => Array.from({ length: 12 }, (): number[] => []));
    for (const i of rows) cells[Math.min(7, Math.floor(((la1 - autoVal(lat, i)) / (la1 - la0 || 1)) * 8))][Math.min(11, Math.floor(((autoVal(lon, i) - lo0) / (lo1 - lo0 || 1)) * 12))].push(autoVal(m, i));
    const z = cells.map(line => line.map(list => (list.length ? autoMedian(list) : 0)));
    const data = autoGridData('bars', z, axes, (r, c) => autoFlag(`BLK ${String.fromCharCode(65 + c)}${r + 1}`, z[r][c], mu));
    bars = autoView('bars', autoTitle(ml, 'BY BLOCK'), data, ['X LON / Y LAT IN 12 X 8 BLOCKS', `Z MEDIAN ${ml}, 0 WHERE EMPTY`]);
  }

  // Volume: a size against a year or a date, the measure up, a ratio as the point size.
  const free = (c: AutoCol, not: (AutoCol | null)[]): boolean => c.sd > 0 && !not.includes(c);
  const x = autoBest(ctx.nums.filter(c => free(c, [])), ['sqft', 'area', 'size', 'units', 'beds']) ?? ctx.dims[0] ?? null;
  const y = autoBest(ctx.nums.filter(c => free(c, [x])), ['built', 'year', 'yr', 'age']) ?? ctx.dates[0] ?? ctx.dims.find(c => c !== x) ?? null;
  const size = autoBest(ctx.nums.filter(c => free(c, [x, y])), ['per', 'rate', 'ratio', 'score']) ?? m;
  let volume: AutoView | null = null;
  if (x && y) {
    const dots = rows.filter(i => x.num[i] !== null && y.num[i] !== null && size.num[i] !== null).map(i => ({ x: autoVal(x, i), y: autoVal(y, i), z: autoVal(m, i), value: autoVal(size, i) }));
    const notes = [`X ${x.info.label} / Y ${y.info.label} / Z ${ml}`, `POINT SIZE ${size.info.label}`, `${Math.min(256, dots.length)} OF ${dots.length} ROWS, TOP 16 BY ${ml}`];
    if (dots.length >= 2) volume = autoView('volume', autoTitle(ml, 'VOLUME'), autoVolumeData(dots, { x: x.info.label, y: y.info.label, z: ml }, mu), notes);
  }
  const list = rows.length >= 30 ? [contour, terrain, radar, bars, volume] : [radar, contour, terrain, bars, volume];
  return list.filter((v): v is AutoView => v !== null);
}

/* ------------------------------------------------------------ time views */

/** A short time label for a span: hours, weeks, months, then year and quarter. */
function autoTimeLabel(t: number, span: number, isYear: boolean): string {
  if (isYear) return String(Math.round(t));
  const d = new Date(t);
  if (span <= 3 * AUTO_DAY) return `${pad2(d.getUTCHours())}H`;
  if (span <= 120 * AUTO_DAY) return `W${Math.floor((t - Date.UTC(d.getUTCFullYear(), 0, 1)) / (7 * AUTO_DAY)) + 1}`;
  if (span <= 400 * AUTO_DAY) return AUTO_MONTH_NAMES[d.getUTCMonth()].slice(0, 3).toUpperCase();
  return `${String(d.getUTCFullYear()).slice(2)}Q${Math.floor(d.getUTCMonth() / 3) + 1}`;
}

/** Time steps: every distinct key when there are few, else equal-width bins (each key's bin, and the bins' start keys). */
function autoBins(keys: number[], most: number): { at: number[]; of: (k: number) => number } {
  const d = autoSorted(Array.from(new Set(keys)));
  if (d.length <= most) {
    const at = new Map<number, number>();
    d.forEach((k, j) => at.set(k, j));
    return { at: d, of: k => at.get(k) ?? 0 };
  }
  const w = (d[d.length - 1] - d[0] + autoQuantile(autoSorted(d.slice(1).map((k, j) => k - d[j])), 0.5)) / most;
  return { at: Array.from({ length: most }, (_v, b) => d[0] + b * w), of: k => Math.min(most - 1, Math.floor((k - d[0]) / w)) };
}

/** Mean value per bin; an empty bin carries the value before it (the first filled one at the start). */
function autoBinned(list: [number, number][], bins: { at: number[]; of: (k: number) => number }): number[] {
  const sum = bins.at.map(() => 0);
  const cnt = bins.at.map(() => 0);
  for (const [k, v] of list) {
    const b = bins.of(k);
    sum[b] += v;
    cnt[b]++;
  }
  const first = cnt.findIndex(c => c > 0);
  let last = first < 0 ? 0 : sum[first] / cnt[first];
  return sum.map((s, b) => (cnt[b] ? (last = s / cnt[b]) : last));
}

/** A date or year column: ridgelines per group over time, bars by period, a contour, a clock face and a cube. */
function autoTime(ctx: AutoCtx, tc: AutoCol): AutoView[] {
  const { m, ml, mu } = ctx;
  const isYear = tc.info.kind === 'number';
  const rows = autoRows(ctx.n, i => tc.num[i] !== null && m.num[i] !== null);
  const [t0, t1] = autoSpan(rows.map(i => autoVal(tc, i)));
  const span = t1 - t0;
  if (rows.length < 4 || !(span > 0)) return [];
  // Calendar months bin by month number, so a quarter is three months, not 91 days.
  const monthly = !isYear && rows.every(i => autoVal(tc, i) % AUTO_DAY === 0 && new Date(autoVal(tc, i)).getUTCDate() === 1);
  const key = (t: number): number => (monthly ? new Date(t).getUTCFullYear() * 12 + new Date(t).getUTCMonth() : t);
  const back = (k: number): number => (monthly ? Date.UTC(Math.floor(k / 12), Math.floor(k) % 12, 1) : k);
  const tl = (k: number): string => autoTimeLabel(back(k), span, isYear);
  const g = ctx.group ? autoGroupOf(ctx.group, rows, i => autoVal(m, i), 16) : null;
  // Series: each group's rows, or up to 8 number columns, each scaled to 0..1 (raw keeps the
  // unscaled means, so a flag reads a value the data reaches there, in that series' own unit).
  const series = (most: number): { names: string[]; label: string; z: number[][]; raw: number[][]; units: string[]; at: number[] } => {
    let names: string[];
    let lists: [number, number][][];
    let units: string[];
    if (g) {
      names = g.names.slice(0, most);
      lists = names.map((): [number, number][] => []);
      units = names.map(() => mu);
      for (const i of rows) if (g.of(i) >= 0 && g.of(i) < most) lists[g.of(i)].push([key(autoVal(tc, i)), autoVal(m, i)]);
    } else {
      const cs = [m].concat(ctx.dims).slice(0, 8);
      names = cs.map(c => c.info.label);
      units = cs.map(c => c.info.unit);
      lists = cs.map(c => autoRows(ctx.n, i => tc.num[i] !== null && c.num[i] !== null).map((i): [number, number] => [key(autoVal(tc, i)), autoVal(c, i)]));
    }
    const bins = autoBins(rows.map(i => key(autoVal(tc, i))), most === 12 ? 12 : 48);
    const raw = lists.map(list => autoBinned(list, bins));
    const z = raw.map(line => {
      const [lo, hi] = autoSpan(line);
      return g ? line : line.map(v => (v - lo) / (hi - lo || 1));
    });
    return { names, label: g ? g.label : 'SERIES', z, raw, units, at: bins.at };
  };
  const zl = g ? ml : 'SCALED';
  const views: AutoView[] = [];
  const s = series(16);
  if (s.z.length >= 2 && s.at.length >= 2) {
    const axes = { x: 'TIME', y: s.label, z: zl };
    const flag = (r: number, c: number): string => autoFlag(`${autoName(s.names[r], 12)} ${tl(s.at[c])}`, s.raw[r][c], s.units[r]);
    const notes = [`X TIME, ${s.at.length} STEPS / Y ${s.label}`, g ? `Z MEAN ${ml} PER STEP` : 'Z EACH SERIES SCALED 0 TO 1', g ? `TOP ${s.z.length} ${s.label} BY TOTAL ${ml}` : `${s.z.length} NUMBER COLUMNS`];
    views.push(autoView('terrain', autoTitle(ml, 'OVER TIME'), autoGridData('terrain', s.z, axes, flag), notes));
    const b = series(12);
    if (b.at.length >= 2) {
      const data = autoGridData('bars', b.z, axes, (r, c) => autoFlag(autoName(b.names[r], 12), b.raw[r][c], b.units[r]), { rowLabels: b.names.map(n => autoName(n, 12)), colLabels: b.at.map(tl) });
      views.push(autoView('bars', autoTitle(ml, `BY ${s.label}`), data, [`X TIME IN ${b.at.length} STEPS / Y ${s.label}`, notes[1], `${b.z.length} X ${b.at.length} BARS`]));
    }
    views.push(autoView('contour', autoTitle(ml, 'TIME MAP'), autoGridData('contour', s.z, axes, flag), notes));
  }
  // Radar: a clock face of the hour, or of the month when the data spans a year. Dates with no
  // time of day all sit at midnight, so they never get the hour clock (one spoke at north).
  const timed = rows.some(i => autoVal(tc, i) % AUTO_DAY !== 0);
  const mode = isYear ? 0 : span >= 360 * AUTO_DAY ? 2 : timed && span >= AUTO_DAY * 0.99 ? 1 : 0;
  const bearing = (t: number): number => {
    const d = new Date(t);
    if (mode === 2) return ((d.getUTCMonth() + (d.getUTCDate() - 1) / 31) / 12) * 360;
    if (mode === 1) return (((t % AUTO_DAY) + AUTO_DAY) % AUTO_DAY) / 240000;
    return ((t - t0) / span) * 359;
  };
  const low = Math.min(0, autoSpan(rows.map(i => autoVal(m, i)))[0]);
  const blips = rows.map((i): AutoBlip => {
    const k = g ? g.of(i) : 0;
    return { bearing: bearing(autoVal(tc, i)), range: autoVal(m, i) - low, kind: k > 0 && k < 4 ? k : 0, v: autoVal(m, i), name: (g && ctx.group ? ctx.group.str[i] : '') || (ctx.tag ? ctx.tag.str[i] : '') };
  });
  const clock = ['BEARING: TIME, START AT NORTH', 'BEARING: HOUR OF DAY', 'BEARING: MONTH OF YEAR'][mode];
  views.push(autoView('radar', autoTitle(ml, 'CLOCK'), autoRadarData(blips, '', mu).data, [clock, `RANGE: ${ml}`].concat(autoLegend(g ? g.names : []))));
  // Volume: time across, the group (or a second number) deep, the measure up.
  const deep = g ? null : ctx.dims[0] ?? null;
  if (g || deep) {
    const dots = rows.filter(i => (g ? g.of(i) >= 0 : deep !== null && deep.num[i] !== null)).map(i => ({ x: autoVal(tc, i), y: g ? g.of(i) : deep ? autoVal(deep, i) : 0, z: autoVal(m, i), value: autoVal(m, i) }));
    const yl = g ? g.label : deep ? deep.info.label : '';
    if (dots.length >= 2) views.push(autoView('volume', autoTitle(ml, 'TIME CUBE'), autoVolumeData(dots, { x: 'TIME', y: yl, z: ml }, mu), [`X TIME / Y ${yl} / Z ${ml}`, g ? `Y ORDER: ${yl} BY TOTAL ${ml}` : `POINT SIZE ${ml}`]));
  }
  return views;
}

/* ------------------------------------------------- number and category views */

/** Numbers only: a cube of the most varied, a binned surface, bars by quantiles and sectors. */
function autoNumeric(ctx: AutoCtx): AutoView[] {
  const { m, ml, mu } = ctx;
  const [xc, yc] = ctx.dims;
  const rows = autoRows(ctx.n, i => m.num[i] !== null && xc.num[i] !== null && yc.num[i] !== null);
  if (rows.length < 4) return [];
  const xl = xc.info.label;
  const yl = yc.info.label;
  const size = autoBest(ctx.nums.filter(c => c !== xc && c !== yc && c.sd > 0), ['per', 'rate', 'ratio', 'score']) ?? m;
  const dots = rows.filter(i => size.num[i] !== null).map(i => ({ x: autoVal(xc, i), y: autoVal(yc, i), z: autoVal(m, i), value: autoVal(size, i) }));
  const views: (AutoView | null)[] = [autoView('volume', autoTitle(ml, 'VOLUME'), autoVolumeData(dots, { x: xl, y: yl, z: ml }, mu), [`X ${xl} / Y ${yl} / Z ${ml}`, `POINT SIZE ${size.info.label}`, 'X AND Y: THE MOST VARIED NUMBERS'])];
  // A 36 by 24 grid over x and y (high y on top): mean measure per bin, gaps filled by distance.
  const [x0, x1] = autoSpan(rows.map(i => autoVal(xc, i)));
  const [y0, y1] = autoSpan(rows.map(i => autoVal(yc, i)));
  const sum = Array.from({ length: 24 }, () => new Array<number>(36).fill(0));
  const cnt = Array.from({ length: 24 }, () => new Array<number>(36).fill(0));
  for (const i of rows) {
    const c = Math.min(35, Math.floor(((autoVal(xc, i) - x0) / (x1 - x0 || 1)) * 36));
    const r = Math.min(23, Math.floor(((y1 - autoVal(yc, i)) / (y1 - y0 || 1)) * 24));
    sum[r][c] += autoVal(m, i);
    cnt[r][c]++;
  }
  const z = autoFill(sum.map((line, r) => line.map((s, c) => (cnt[r][c] ? s / cnt[r][c] : null))));
  const flag = (r: number, c: number): string => autoFlag(`${autoCompact(x0 + ((c + 0.5) / 36) * (x1 - x0), xc.info.unit)}/${autoCompact(y1 - ((r + 0.5) / 24) * (y1 - y0), yc.info.unit)}`, z[r][c], mu);
  const axes = { x: xl, y: yl, z: ml };
  const notes = [`X ${xl} / Y ${yl} IN 36 X 24 BINS`, `Z MEAN ${ml}, GAPS FILLED BY DISTANCE`];
  views.push(autoView('terrain', autoTitle(ml, 'SURFACE'), autoGridData('terrain', z, axes, flag), notes));
  views.push(autoView('contour', autoTitle(ml, 'CONTOURS'), autoGridData('contour', z, axes, flag), notes));
  views.push(autoBarsView(ctx, rows, ctx.group ? autoGroupOf(ctx.group, rows, () => 1, 12) : autoQuantBins(yc, rows, 6), autoQuantBins(xc, rows, 6), false));
  views.push(autoSectors(ctx, rows, xc));
  return views.filter((v): v is AutoView => v !== null);
}

/** Categories and a number: bars, the spread of the number per group as ridgelines, sectors and contours. */
function autoCategory(ctx: AutoCtx): AutoView[] {
  const { m, ml, mu } = ctx;
  const rows = autoRows(ctx.n, i => m.num[i] !== null);
  if (rows.length < 2) return [];
  const gc = ctx.group ?? ctx.cats.find(c => c.info.distinct >= 2 && c.info.distinct <= 24) ?? null;
  const local: AutoCtx = { ...ctx, group: gc };
  const second = autoSecond(local, gc, 12);
  const dim = ctx.dims.length ? ctx.dims[0] : null;
  const brows = second || !dim ? rows : rows.filter(i => dim.num[i] !== null);
  const across = second ? autoGroupOf(second, brows, () => 1, 12) : autoQuantBins(dim ?? m, brows, 6);
  const views: (AutoView | null)[] = [autoBarsView(local, brows, autoGroupOf(gc, brows, () => 1, 12), across, !second && !dim)];
  // Rows are groups, columns 32 bins of the measure; values are row counts, lightly smoothed.
  const g = autoGroupOf(gc, rows, () => 1, 16);
  const [v0, v1] = autoSpan(rows.map(i => autoVal(m, i)));
  const counts = g.names.map(() => new Array<number>(32).fill(0));
  for (const i of rows) if (g.of(i) >= 0) counts[g.of(i)][Math.min(31, Math.floor(((autoVal(m, i) - v0) / (v1 - v0 || 1)) * 32))]++;
  const z = counts.map(line => line.map((v, c) => (2 * v + (c > 0 ? line[c - 1] : v) + (c < 31 ? line[c + 1] : v)) / 4));
  const flag = (r: number, c: number): string => `${autoName(g.names[r], 12)} ${autoCompact(v0 + ((c + 0.5) / 32) * (v1 - v0), mu)}`;
  const axes = { x: ml, y: g.label, z: 'COUNT' };
  const notes = [`X ${ml} IN 32 BINS / Y ${g.label}`, 'Z ROWS PER BIN, LIGHTLY SMOOTHED'];
  if (z.length >= 2) views.push(autoView('terrain', autoTitle(ml, 'SPREAD'), autoGridData('terrain', z, axes, flag), notes));
  views.push(autoSectors(local, rows, dim));
  if (z.length >= 2) views.push(autoView('contour', autoTitle(ml, 'SPREAD MAP'), autoGridData('contour', z, axes, flag), notes));
  return views.filter((v): v is AutoView => v !== null);
}

/* ------------------------------------------------------------------ main */

const AUTO_FORMATS: Readonly<Record<string, string | undefined>> = { ',': 'CSV, COMMA', ';': 'CSV, SEMICOLON', '\t': 'TSV, TAB', '|': 'CSV, PIPE' };

/** A JSON value as a table cell. */
const autoCell = (v: unknown): string =>
  typeof v === 'string' ? v.trim() : typeof v === 'number' ? (Number.isFinite(v) ? String(v) : '') : typeof v === 'boolean' ? String(v) : v === null || v === undefined ? '' : JSON.stringify(v);

interface AutoTable {
  header: string[];
  rows: string[][];
  fixed: number;
  format: string;
}

/** Text or parsed JSON as a table, or a v1 dataset to pass through. */
function autoTable(input: unknown): AutoTable | { dataset: Record<string, unknown> } {
  let value = input;
  if (typeof input === 'string') {
    const t = input.trim();
    if (t[0] !== '{' && t[0] !== '[') {
      const p = parseDelimited(input);
      return { header: p.header, rows: p.rows, fixed: p.fixed, format: AUTO_FORMATS[p.delimiter] ?? 'CSV' };
    }
    try {
      value = JSON.parse(t);
    } catch (_e) {
      // JSON Lines: one record per line.
      let lines: unknown[] = [];
      try {
        lines = t.split(/\r\n|\n|\r/).filter(l => l.trim() !== '').map((l): unknown => JSON.parse(l));
      } catch (_e2) {
        lines = [];
      }
      if (lines.length < 2 || !lines.every(isObject)) fail('This looks like JSON but does not parse. Check its brackets, commas and quotes.');
      value = lines;
    }
  }
  const v = value;
  // A list of rows with a header first: [["region", "sales"], ["North", 120]].
  const cells = isList(v) && v.length >= 2 && v.every(isList) ? v.map(r => r.map(autoCell)).filter(r => r.some(c => c !== '')) : [];
  if (cells.length) {
    const grid = autoShape(cells);
    return { header: grid.header, rows: grid.rows, fixed: grid.fixed, format: 'JSON ROWS' };
  }
  const list = isList(v) ? v : isObject(v) ? Object.values(v).find(x => isList(x) && x.some(isObject)) : undefined;
  const recs = isList(list) ? list.filter(isObject) : [];
  // A dataset names its module or reads as one; "source": "export.csv" beside a list of records is a table.
  if (isObject(v) && ['module', 'heights', 'source', 'contacts', 'points'].some(k => k in v)) {
    if ('module' in v || !recs.length) return { dataset: v };
    try {
      normalizeScan(v);
      return { dataset: v };
    } catch (e) {
      if (!(e instanceof ScanError)) throw e;
    }
  }
  if (!recs.length) fail('No table found in this JSON. Use a list of records, for example [{ "price": 1 }].');
  const keys = new Set<string>();
  for (const r of recs) for (const k of Object.keys(r)) keys.add(k);
  const header = Array.from(keys);
  if (header.length > AUTO_MAX_COLS) fail(`These records have ${header.length} fields; Holo Scan reads at most ${AUTO_MAX_COLS}.`);
  return { header, rows: recs.map(r => header.map(k => autoCell(r[k]))), fixed: 0, format: 'JSON RECORDS' };
}

/** The measure: the column asked for, else the first number named like a price or a count, else the most varied. */
function autoMeasure(numbers: AutoCol[], wanted: unknown, skip: AutoCol[]): AutoCol {
  if (typeof wanted === 'string' && wanted.trim()) {
    const w = wanted.trim().toLowerCase();
    const hit = numbers.find(c => c.info.name.toLowerCase() === w || c.info.label.toLowerCase() === w);
    if (!hit) fail(`No column of numbers is named "${wanted.trim().slice(0, 40)}". Use one of: ${numbers.map(c => c.info.name).join(', ').slice(0, 400)}.`);
    return hit;
  }
  const pool = numbers.filter(c => !skip.includes(c));
  const named = autoBest(pool, ['price', 'value', 'amount', 'revenue', 'sales', 'cost', 'income', 'rent', 'total', 'score', 'count', 'units', 'load', 'cpu', 'latency']);
  return named ?? pool.slice().sort((a, b) => autoCv(b) - autoCv(a))[0] ?? fail(AUTO_NO_NUMBERS);
}

/** A date as YYYY-MM over long spans, YYYY-MM-DD over short ones; a year as itself. */
const autoStamp = (t: number, isYear: boolean, span: number): string => (isYear ? String(t) : new Date(t).toISOString().slice(0, span >= 60 * AUTO_DAY ? 7 : 10));

/** A Holo Scan v1 dataset: validated, then passed through as the only view, titled from its name. */
function autoPass(input: Record<string, unknown>, file: string): AutoResult {
  const data = normalizeScan(input);
  const info = moduleInfo(data.module);
  const name = file || data.name;
  const view: AutoView = { module: data.module, title: autoName(data.name, 24) || info.title, code: info.code, data: Object.assign({}, input, { module: data.module, name: data.name }), notes: [`${info.name} data, checked against schema v1`.toUpperCase()] };
  const log = [`READ ${name}`, 'FORMAT: HOLO SCAN V1 DATASET', `MODULE: ${info.name}`, `NAME: ${data.name}`, 'CHECKED AGAINST SCHEMA V1', 'NO MAPPING NEEDED', 'MAPPED 1 VIEW', `BEST: ${info.name}`];
  return { name, rows: 0, skipped: 0, columns: [], measure: null, views: [view], log: log.map(s => autoFit(autoFold(s), 40)) };
}

/**
 * Map a table onto every module it can feed, best view first. input is CSV, TSV or JSON text,
 * or parsed JSON: a list of records, an object holding one, or a Holo Scan v1 dataset, which
 * passes through. Throws ScanError with a readable message when there is nothing to plot.
 */
export function autoScan(input: unknown, options: AutoOptions = {}): AutoResult {
  const table = autoTable(input);
  if ('dataset' in table) return autoPass(table.dataset, readName(options.name, ''));
  const file = readName(options.name, 'Table');
  const used = table.rows.slice(0, isNum(options.maxRows) && options.maxRows >= 1 ? Math.floor(options.maxRows) : 5000);
  if (!used.length) fail('The table has a header but no rows of values. Add rows under the header.');
  const cols = autoProfile(table.header, used);
  const of = (k: AutoKind): AutoCol[] => cols.filter(c => c.info.kind === k);
  const numbers = of('number');
  if (!numbers.length) fail(AUTO_NO_NUMBERS);
  // Coordinates: nine in ten values in range (autoGeo leaves out the rest, and rows at 0, 0).
  const within = (c: AutoCol, lim: number): boolean => {
    const vals = c.num.filter((v): v is number => v !== null);
    return vals.filter(v => Math.abs(v) <= lim).length >= 0.9 * vals.length;
  };
  const isLat = (c: AutoCol): boolean => autoMatch(c.words, ['lat', 'latitude']) >= 0;
  const isLon = (c: AutoCol): boolean => autoMatch(c.words, ['lon', 'lng', 'long', 'longitude']) >= 0;
  let lat = numbers.find(c => isLat(c) && within(c, 90)) ?? null;
  let lon = numbers.find(c => isLon(c) && within(c, 180)) ?? null;
  // A latitude past 90 beside a longitude within it: the two columns are swapped.
  const latName = numbers.find(isLat);
  const lonName = numbers.find(isLon);
  const swapped = !lat && !!latName && !!lonName && within(latName, 180) && within(lonName, 90);
  if (swapped && latName && lonName) [lat, lon] = [lonName, latName];
  if (!lat || !lon) lat = lon = null;
  const idLike = (c: AutoCol): boolean => autoMatch(c.words, AUTO_ID_KEYS) >= 0;
  const m = autoMeasure(numbers, options.measure, numbers.filter(c => c === lat || c === lon || autoIsYear(c) || idLike(c)));
  for (const c of cols) c.info.role = c === m ? 'measure' : c === lat ? 'lat' : c === lon ? 'lon' : c.info.kind === 'date' || autoIsYear(c) ? 'time' : 'none';
  // The group: a category of 3 to 24 values, a place, type or host first, then the one with most values.
  let group: AutoCol | null = null;
  let best = 0;
  for (const c of of('category')) {
    const score = (autoMatch(c.words, ['neighbourhood', 'neighborhood', 'region', 'area', 'zone', 'district', 'city', 'category', 'type', 'segment', 'host', 'product']) >= 0 ? 100 : 0) + c.info.distinct;
    if (c.info.distinct >= 3 && c.info.distinct <= 24 && score > best) {
      group = c;
      best = score;
    }
  }
  if (group) group.info.role = 'group';
  const label = autoBest(cols.filter(c => (c.info.kind === 'text' || c.info.kind === 'id') && c.info.role === 'none'), AUTO_LABEL_KEYS);
  if (label) label.info.role = 'label';
  const nums = numbers.filter(c => c !== m && c !== lat && c !== lon);
  for (const c of nums) if (c.info.role === 'none' && !idLike(c)) c.info.role = 'dimension';
  const dims = nums.filter(c => c.info.role === 'dimension' && c.sd > 0).sort((a, b) => autoCv(b) - autoCv(a) || cols.indexOf(a) - cols.indexOf(b));
  const dates = of('date').filter(c => c !== m);
  const tag = label && autoMedian(label.str.filter(s => s).map(s => s.length)) <= 14 ? label : group ?? label;
  const ctx: AutoCtx = { n: used.length, m, ml: m.info.label, mu: m.info.unit, group, label, tag, nums, dims, cats: cols.filter(c => c.info.kind === 'category' || c.info.kind === 'bool'), dates };
  const tc = dates.length ? dates[0] : nums.find(c => c.info.role === 'time') ?? null;
  let prefix = 'GEO';
  let views = lat && lon ? autoGeo(ctx, lat, lon) : [];
  if (!views.length && tc) {
    prefix = 'TIME';
    views = autoTime(ctx, tc);
  }
  if (!views.length && dims.length >= 2) {
    prefix = 'NUM';
    views = autoNumeric(ctx);
  }
  if (!views.length) prefix = 'CAT';
  // A thin result (one time series, say) is topped up with the category views it lacks.
  if (views.length < 4) for (const v of autoCategory(ctx)) if (!views.some(x => x.module === v.module)) views.push(v);
  // Every view must pass its module's own checks; one that does not is left out.
  const base = file.replace(/\.[a-z0-9]{1,5}$/i, '').replace(AUTO_DASH_RE, '-');
  const out: AutoView[] = [];
  for (const v of views) {
    const info = moduleInfo(v.module);
    const data = Object.assign({ version: 1, module: v.module, name: readName(`${base} ${info.name.toLowerCase()}`, info.name) }, v.data);
    try {
      normalizeScan(data);
    } catch (e) {
      if (e instanceof ScanError) continue;
      throw e;
    }
    out.push({ module: v.module, title: autoFit(v.title.toUpperCase(), 24), code: `${prefix}-${pad2(out.length + 1)}`, data, notes: v.notes.map(s => autoFit(s.toUpperCase(), 48)) });
  }
  if (!out.length) fail(`${used.length === 1 ? 'One row of values is' : 'These rows are'} too few to draw. Add more rows with numbers and try again.`);
  const skipped = table.rows.length - used.length;
  const log = [
    `READ ${file}`,
    `${used.length} ROWS / ${cols.length} COLUMNS / ${skipped} SKIPPED`,
    `FORMAT: ${table.format}${table.fixed ? `, FIXED ${table.fixed}` : ''}`,
    `NUMBERS ${numbers.length} / CATEGORIES ${ctx.cats.length} / DATES ${dates.length}`,
    lat && lon ? `GEO: LAT + LON${swapped ? ', SWAPPED' : ''}` : 'GEO: NONE',
    `MEASURE: ${ctx.ml}${ctx.mu ? ` ${ctx.mu}` : ''}`,
    group ? `GROUP: ${group.info.label} (${group.info.distinct})` : 'GROUP: NONE',
  ];
  if (tc && tc.info.min !== null && tc.info.max !== null) {
    const isYear = tc.info.kind === 'number';
    const span = tc.info.max - tc.info.min;
    log.push(`TIME: ${tc.info.label} ${autoStamp(tc.info.min, isYear, span)} TO ${autoStamp(tc.info.max, isYear, span)}`);
  }
  log.push(`MAPPED ${out.length} VIEW${out.length === 1 ? '' : 'S'}`, `BEST: ${out.length ? moduleInfo(out[0].module).name : 'NONE'}`);
  return { name: file, rows: used.length, skipped, columns: cols.map(c => c.info), measure: m.info.name, views: out, log: log.map(s => autoFit(autoFold(s), 40)) };
}
