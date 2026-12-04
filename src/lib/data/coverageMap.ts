/**
 * Pure coverage logic for the /maps page.
 *
 * Coverage is defined by codes only (see backend source_coverage): a dataset
 * covers the nation, whole states, single counties, census tracts or ZCTAs.
 * Boundary geometry is for display; nothing here intersects shapes. The map
 * draws counties only (tract and ZCTA boundaries are far too large to ship).
 *
 * Expansion rules:
 *   nation -> every county in the boundary data
 *   state  -> every county whose GEOID starts with that state FIPS
 *   county -> that county
 *   tract  -> the county it lies in (its first 5 digits)
 *   zip    -> every county the ZCTA lies in (the `counties` the backend export
 *             lists from its Census crosswalk), so a ZCTA that crosses county
 *             lines shades each of them
 * A dataset with no coverage is "coverage unknown": it is not counted and is
 * listed separately.
 *
 * No Astro or Vite imports, so it runs in the browser bundle and under Node's
 * test runner (see tests/coverageMap.test.ts).
 */

import { entryCounties, type CoverageEntry } from './communityFilter.ts';

export type { CoverageEntry };

/** One state or county from the Census boundary files. `state` is the USPS code, e.g. 'TN'. */
export interface BoundaryArea {
  geoid: string;
  name: string;
  state: string;
}

export interface BoundaryIndex {
  states: Map<string, BoundaryArea>;
  counties: Map<string, BoundaryArea>;
  /** County GEOIDs per 2-digit state FIPS. */
  countiesByState: Map<string, string[]>;
}

/** The subset of catalog entry data the map needs. */
export interface CoverageDataset {
  id: string;
  title: string;
  coverage: CoverageEntry[];
}

export interface UnknownCoverage {
  datasetId: string;
  level: CoverageEntry['level'];
  geoid: string;
}

const LABEL_LIMIT = 3;

// Most local first when listing the datasets that cover a county.
const LEVEL_RANK: Record<CoverageEntry['level'], number> = { tract: 0, zip: 0, county: 1, state: 2, nation: 3 };
const PART_OF_COUNTY = 0;

export function buildBoundaryIndex(states: BoundaryArea[], counties: BoundaryArea[]): BoundaryIndex {
  const countiesByState = new Map<string, string[]>();
  for (const county of counties) {
    const stateFips = county.geoid.slice(0, 2);
    const list = countiesByState.get(stateFips) ?? [];
    list.push(county.geoid);
    countiesByState.set(stateFips, list);
  }
  return {
    states: new Map(states.map((s) => [s.geoid, s])),
    counties: new Map(counties.map((c) => [c.geoid, c])),
    countiesByState,
  };
}

/** County GEOIDs a coverage list describes. Codes missing from the index are ignored. */
export function expandCoverage(coverage: CoverageEntry[], index: BoundaryIndex): Set<string> {
  const result = new Set<string>();
  for (const entry of coverage) {
    if (entry.level === 'nation') {
      for (const geoid of index.counties.keys()) result.add(geoid);
    } else if (entry.level === 'state') {
      for (const geoid of index.countiesByState.get(entry.geoid) ?? []) result.add(geoid);
    } else {
      for (const geoid of entryCounties(entry)) if (index.counties.has(geoid)) result.add(geoid);
    }
  }
  return result;
}

export function isNational(coverage: CoverageEntry[]): boolean {
  return coverage.some((entry) => entry.level === 'nation');
}

/** Number of datasets covering each county; every county in the index is present, 0 included. */
export function countsByCounty(datasets: CoverageDataset[], index: BoundaryIndex): Map<string, number> {
  const counts = new Map<string, number>();
  for (const geoid of index.counties.keys()) counts.set(geoid, 0);
  for (const dataset of datasets) {
    for (const geoid of expandCoverage(dataset.coverage, index)) {
      counts.set(geoid, (counts.get(geoid) ?? 0) + 1);
    }
  }
  return counts;
}

/**
 * How locally a dataset covers a county (0 tract or zip, 1 county, 2 state, 3 nation),
 * or null if it doesn't.
 */
function coverageRank(coverage: CoverageEntry[], countyGeoid: string): number | null {
  let best: number | null = null;
  for (const entry of coverage) {
    const covers =
      entry.level === 'nation' ||
      (entry.level === 'state' && countyGeoid.startsWith(entry.geoid)) ||
      entryCounties(entry).includes(countyGeoid);
    if (covers && (best === null || LEVEL_RANK[entry.level] < best)) best = LEVEL_RANK[entry.level];
  }
  return best;
}

/** Datasets covering one county, most local first, then by title. */
export function datasetsForCounty<T extends CoverageDataset>(
  countyGeoid: string,
  datasets: T[],
  index: BoundaryIndex
): T[] {
  if (!index.counties.has(countyGeoid)) return [];
  return datasets
    .map((dataset) => ({ dataset, rank: coverageRank(dataset.coverage, countyGeoid) }))
    .filter((item): item is { dataset: T; rank: number } => item.rank !== null)
    .sort((a, b) => a.rank - b.rank || a.dataset.title.localeCompare(b.dataset.title))
    .map((item) => item.dataset);
}

const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

function countyName(geoid: string, index: BoundaryIndex): string {
  const county = index.counties.get(geoid);
  return county ? `${county.name}, ${county.state}` : `County ${geoid}`;
}

function entryLabel(entry: CoverageEntry, index: BoundaryIndex): string {
  if (entry.level === 'state') {
    return `Statewide (${index.states.get(entry.geoid)?.state ?? entry.geoid})`;
  }
  if (entry.level === 'zip') {
    return `ZIP ${entry.geoid} (${entryCounties(entry).map((c) => countyName(c, index)).join('; ')})`;
  }
  return countyName(entry.geoid, index);
}

/** Tracts grouped by county, e.g. "3 tracts in Knox County, TN", in county order. */
function tractLabels(tracts: CoverageEntry[], index: BoundaryIndex): string[] {
  const byCounty = new Map<string, number>();
  for (const tract of tracts) {
    const county = entryCounties(tract)[0];
    byCounty.set(county, (byCounty.get(county) ?? 0) + 1);
  }
  return [...byCounty.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([county, n]) => `${plural(n, 'tract')} in ${countyName(county, index)}`);
}

/**
 * e.g. "National", "Statewide (TN)", "Knox County, TN", "Knox County, TN; Blount County, TN",
 * "3 tracts in Knox County, TN", "ZIP 37801 (Blount County, TN; Monroe County, TN)".
 * Broadest first; tracts are grouped by county.
 */
export function coverageLabel(coverage: CoverageEntry[], index: BoundaryIndex): string {
  if (coverage.length === 0) return 'Coverage unknown';
  if (isNational(coverage)) return 'National';
  const byLevel = (level: CoverageEntry['level']) =>
    coverage.filter((entry) => entry.level === level).sort((a, b) => a.geoid.localeCompare(b.geoid));
  const all = [
    ...[...byLevel('state'), ...byLevel('county')].map((entry) => entryLabel(entry, index)),
    ...tractLabels(byLevel('tract'), index),
    ...byLevel('zip').map((entry) => entryLabel(entry, index)),
  ];
  const labels = all.slice(0, LABEL_LIMIT);
  const rest = all.length - LABEL_LIMIT;
  return rest > 0 ? `${labels.join('; ')}; +${rest} more` : labels.join('; ');
}

/**
 * How a dataset covers one county, for the map's county panel. Tract and ZIP data
 * covers only part of a county, so the label says how much ("2 tracts in this county",
 * "ZIP 37801, which crosses into other counties"). Otherwise it is the dataset's
 * coverage label.
 */
export function coverageInCounty(coverage: CoverageEntry[], countyGeoid: string, index: BoundaryIndex): string {
  if (coverageRank(coverage, countyGeoid) !== PART_OF_COUNTY) return coverageLabel(coverage, index);
  const here = (level: CoverageEntry['level']) =>
    coverage.filter((entry) => entry.level === level && entryCounties(entry).includes(countyGeoid));
  const tracts = here('tract').length;
  const zips = here('zip');
  const parts: string[] = [];
  if (tracts > 0) parts.push(`${plural(tracts, 'tract')} in this county`);
  if (zips.length === 1) {
    const crosses = entryCounties(zips[0]).length > 1;
    parts.push(`ZIP ${zips[0].geoid}${crosses ? ', which crosses into other counties' : ''}`);
  } else if (zips.length > 1) {
    parts.push(`${plural(zips.length, 'ZIP code')} in this county`);
  }
  return parts.join('; ');
}

/** Whether a tract or zip entry is well formed and every county it lists is known. */
export function knownSubCounty(entry: CoverageEntry, isCounty: (geoid: string) => boolean): boolean {
  const pattern = entry.level === 'tract' ? /^\d{11}$/ : /^\d{5}$/;
  if (!pattern.test(entry.geoid)) return false;
  const counties = entryCounties(entry);
  if (entry.level === 'tract' && !counties.every((c) => c === entry.geoid.slice(0, 5))) return false;
  return counties.length > 0 && counties.every(isCounty);
}

/**
 * Coverage codes that are not in the boundary data (the build fails on any). A tract or
 * zip entry is unknown when its code has the wrong length, it lists no county, or a
 * county it lists is not in the boundary data.
 */
export function unknownCoverageFips(datasets: CoverageDataset[], index: BoundaryIndex): UnknownCoverage[] {
  const unknown: UnknownCoverage[] = [];
  for (const dataset of datasets) {
    for (const entry of dataset.coverage) {
      const known =
        entry.level === 'nation'
          ? entry.geoid === 'US'
          : entry.level === 'state'
            ? index.states.has(entry.geoid)
            : entry.level === 'county'
              ? index.counties.has(entry.geoid)
              : knownSubCounty(entry, (geoid) => index.counties.has(geoid));
      if (!known) unknown.push({ datasetId: dataset.id, level: entry.level, geoid: entry.geoid });
    }
  }
  return unknown;
}

export interface CountRange {
  min: number;
  max: number;
}

/** Smallest and largest nonzero count, or null when no county has any dataset. */
export function countRange(counts: Iterable<number>): CountRange | null {
  let min = Infinity;
  let max = -Infinity;
  for (const n of counts) {
    if (n <= 0) continue;
    min = Math.min(min, n);
    max = Math.max(max, n);
  }
  return min === Infinity ? null : { min, max };
}

/**
 * Where a count sits on the count view's color scale, 0 (lightest) to 1 (darkest),
 * or null for zero (no fill). Square-root scale over the range: national datasets
 * put almost every county at the minimum and a few local-data counties far above
 * it, and a linear scale would leave the counties just above the minimum (a
 * statewide dataset) nearly indistinguishable from it. With one distinct count,
 * every covered county gets the middle of the scale.
 */
export function countPosition(count: number, range: CountRange): number | null {
  if (count <= 0) return null;
  if (range.max <= range.min) return 0.5;
  const t = (count - range.min) / (range.max - range.min);
  return Math.sqrt(Math.min(1, Math.max(0, t)));
}

type Oklab = [number, number, number];

const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toGamma = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

function hexToOklab(hex: string): Oklab {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!match) throw new Error(`Not a #rrggbb color: ${hex}`);
  const n = parseInt(match[1], 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => toLinear(c / 255));
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

function oklabToHex([L, a, b]: Oklab): string {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const rgb = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
  return `#${rgb
    .map((c) => Math.round(Math.min(1, Math.max(0, toGamma(c))) * 255).toString(16).padStart(2, '0'))
    .join('')}`;
}

/** The color a fraction `t` (0 to 1) of the way from `from` to `to`, mixed in OKLab. Hex in, hex out. */
export function mixOklab(from: string, to: string, t: number): string {
  const a = hexToOklab(from);
  const b = hexToOklab(to);
  const k = Math.min(1, Math.max(0, t));
  return oklabToHex([a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k]);
}

/** Fill for a county in the count view: null for zero, else `light` to `dark` by `countPosition`. */
export function countColor(count: number, range: CountRange, light: string, dark: string): string | null {
  const t = countPosition(count, range);
  return t === null ? null : mixOklab(light, dark, t);
}

/** Datasets with no coverage: not painted on the map, listed in a "not mapped" note. */
export function unmappedDatasets<T extends CoverageDataset>(datasets: T[]): T[] {
  return datasets.filter((dataset) => dataset.coverage.length === 0);
}
