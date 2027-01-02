import type { RouteSample } from '../types/sim';
import { fetchGsiDemSampler } from './terrainTileService';

const MAX_GRADE = 0.20; // Cap extreme DEM cliff glitches at 20% (matches steepest real Yokohama hillside streets)

/**
 * Apply interpolated, smoothly filtered real elevation data onto RouteSample[]
 * and compute longitudinal road grade (dy / ds).
 *
 * Uses an exact O(N) bidirectional Lipschitz envelope (cut-slope weighted lower envelope `L`
 * blended with upper envelope `U`) instead of a one-way forward clamp. This strictly bounds
 * `|dy/ds| <= MAX_GRADE` while keeping valleys, crests, and T-junctions tightly anchored to
 * real GSI DEM & PLATEAU building elevations (eliminating +15m elevation drift on steep hills
 * such as Yokohama Takashimadai -> Daimachi).
 */
export function applyElevationProfile(
  samples: RouteSample[],
  stationS: number[],
  stationElevMeters: number[],
): number | null {
  if (samples.length < 2 || stationS.length < 2 || stationS.length !== stationElevMeters.length) {
    return null;
  }

  const baseElev = stationElevMeters[0];

  // 1. Interpolate elevation at every sample s
  const rawY = new Float64Array(samples.length);
  let k = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i].s;
    while (k < stationS.length - 2 && stationS[k + 1] < s) k++;
    const s0 = stationS[k];
    const s1 = stationS[k + 1];
    const span = Math.max(1e-5, s1 - s0);
    const t = Math.max(0, Math.min(1, (s - s0) / span));
    // Smoothstep blend for natural hill crests & valleys instead of sharp polygonal kinks
    const smoothT = t * t * (3 - 2 * t);
    const elev = stationElevMeters[k] + (stationElevMeters[k + 1] - stationElevMeters[k]) * smoothT;
    rawY[i] = elev - baseElev;
  }

  // 2. Multi-pass moving average smoothing (removes DEM staircase jitter while preserving true hill profile)
  let curr = rawY;
  const passes = 2;
  const halfWin = 3; // ~24m smoothing window at 4m sample spacing
  for (let p = 0; p < passes; p++) {
    const next = new Float64Array(curr.length);
    for (let i = 0; i < curr.length; i++) {
      let sum = 0;
      let cnt = 0;
      const from = Math.max(0, i - halfWin);
      const to = Math.min(curr.length - 1, i + halfWin);
      for (let j = from; j <= to; j++) {
        sum += curr[j];
        cnt++;
      }
      next[i] = sum / cnt;
    }
    curr = next;
  }

  // 3. Exact O(N) bidirectional Lipschitz slope-constrained envelope projection
  //    Lower envelope L models real Japanese hillside cut-slopes (切り通し) so steep bluff DEM
  //    pixels never leave the road floating +15m above a T-junction at the bottom of a hill.
  const n = samples.length;
  const lower = Float64Array.from(curr);
  for (let i = 1; i < n; i++) {
    const ds = Math.max(0.2, samples[i].s - samples[i - 1].s);
    lower[i] = Math.min(lower[i], lower[i - 1] + MAX_GRADE * ds);
  }
  for (let i = n - 2; i >= 0; i--) {
    const ds = Math.max(0.2, samples[i + 1].s - samples[i].s);
    lower[i] = Math.min(lower[i], lower[i + 1] + MAX_GRADE * ds);
  }

  const upper = Float64Array.from(curr);
  for (let i = 1; i < n; i++) {
    const ds = Math.max(0.2, samples[i].s - samples[i - 1].s);
    upper[i] = Math.max(upper[i], upper[i - 1] - MAX_GRADE * ds);
  }
  for (let i = n - 2; i >= 0; i--) {
    const ds = Math.max(0.2, samples[i + 1].s - samples[i].s);
    upper[i] = Math.max(upper[i], upper[i + 1] - MAX_GRADE * ds);
  }

  // 92% cut-slope (L) + 8% fill (U): strictly Lipschitz-bounded (|dy/ds| <= MAX_GRADE) everywhere,
  // anchors valleys & T-junctions within ~1m of real DEM while resisting narrow bridge-dip artifacts.
  const fillWeight = 0.08;
  const fitted = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    fitted[i] = (1 - fillWeight) * lower[i] + fillWeight * upper[i];
  }

  // Gentle 1-pass 3-tap smoothing to round off crest/toe transitions (preserves Lipschitz bound)
  const smoothFitted = new Float64Array(n);
  smoothFitted[0] = fitted[0];
  smoothFitted[n - 1] = fitted[n - 1];
  for (let i = 1; i < n - 1; i++) {
    smoothFitted[i] = 0.25 * fitted[i - 1] + 0.5 * fitted[i] + 0.25 * fitted[i + 1];
  }

  // Re-zero start elevation and keep originElevationMeters exact to the unified GSI/PLATEAU datum
  const offset0 = smoothFitted[0];
  for (let i = 0; i < n; i++) {
    samples[i].y = smoothFitted[i] - offset0;
  }

  // 4. Compute central-difference grade (dy / ds)
  for (let i = 0; i < n; i++) {
    const prev = samples[Math.max(0, i - 1)];
    const next = samples[Math.min(n - 1, i + 1)];
    const ds = Math.max(0.5, next.s - prev.s);
    samples[i].grade = Math.max(-MAX_GRADE, Math.min(MAX_GRADE, (next.y - prev.y) / ds));
  }

  return baseElev + offset0;
}

/**
 * Apply realistic Yokohama-style rolling hills (+-14m elevation, 4-7.5% slopes)
 * onto built-in preset courses so hill physics & crest sightlines can be practiced offline.
 */
export function applySyntheticYokohamaHills(samples: RouteSample[]): void {
  if (samples.length < 2) return;
  const stationS: number[] = [];
  const stationElev: number[] = [];
  const totalS = samples[samples.length - 1].s;
  const step = 40;

  for (let s = 0; s <= totalS + step; s += step) {
    const clampedS = Math.min(totalS, s);
    // Keep the initial ~55m departure apron flat, then roll smoothly into Yokohama-style hills
    const rawRamp = clampedS <= 55 ? 0 : Math.min(1, (clampedS - 55) / 65);
    const ramp = rawRamp * rawRamp * (3 - 2 * rawRamp);
    const wave =
      Math.sin((clampedS - 55) * 0.0042) * 11.5 +
      Math.sin((clampedS - 55) * 0.0115 + 0.8) * 4.8 +
      (Math.cos((clampedS - 55) * 0.0021) - 1.0) * 6.0;
    const elev = wave * ramp;
    stationS.push(clampedS);
    stationElev.push(elev);
    if (clampedS >= totalS) break;
  }

  applyElevationProfile(samples, stationS, stationElev);
}

export interface ElevationEnrichResult {
  ok: boolean;
  originElevationMeters?: number;
  source?: 'gsi_dem_tiles' | 'open_meteo' | 'gsi_api';
}

/**
 * Fetch real-world elevation (DEM) along an OSM route using free, API-key-free services:
 * 1) Primary: GSI Japan 5m/10m DEM PNG tiles (exact same elevation source as PLATEAU 3D City Models!)
 * 2) Secondary: Open-Meteo Elevation API (batch up to 80 points)
 * 3) Fallback: GSI Japan single-point Elevation API
 */
export async function enrichRouteWithRealElevation(
  samples: RouteSample[],
  onProgress?: (msg: string) => void,
): Promise<ElevationEnrichResult> {
  if (samples.length < 2) return { ok: false };

  onProgress?.('国土地理院 5m/10m 標高データから実ルートの坂道を取得中...');

  // 1. Primary: GSI DEM 5m/10m PNG tiles (unified datum with 3D terrain & PLATEAU!)
  try {
    let minLat = Infinity;
    let maxLat = -Infinity;
    let minLng = Infinity;
    let maxLng = -Infinity;
    for (const s of samples) {
      if (s.lat < minLat) minLat = s.lat;
      if (s.lat > maxLat) maxLat = s.lat;
      if (s.lng < minLng) minLng = s.lng;
      if (s.lng > maxLng) maxLng = s.lng;
    }
    const pad = 0.001;
    const demSampler = await fetchGsiDemSampler({
      minLat: minLat - pad,
      maxLat: maxLat + pad,
      minLng: minLng - pad,
      maxLng: maxLng + pad,
    });
    if (demSampler) {
      const maxGsiStations = Math.min(160, samples.length);
      const validS: number[] = [];
      const validE: number[] = [];
      for (let i = 0; i < maxGsiStations; i++) {
        const idx = Math.round((i / (maxGsiStations - 1)) * (samples.length - 1));
        const p = samples[idx];
        const h = demSampler.sampleElevation(p.lat, p.lng);
        if (h !== null && Number.isFinite(h)) {
          if (validS.length === 0 || validS[validS.length - 1] !== p.s) {
            validS.push(p.s);
            validE.push(h);
          }
        }
      }
      if (validS.length >= Math.max(4, Math.floor(maxGsiStations * 0.6))) {
        const originElev = applyElevationProfile(samples, validS, validE);
        return {
          ok: true,
          originElevationMeters: originElev ?? undefined,
          source: 'gsi_dem_tiles',
        };
      }
    }
  } catch {
    // Fall through to Open-Meteo
  }

  const maxStations = Math.min(80, Math.max(12, Math.ceil(samples.length / 8)));
  const indices: number[] = [];
  for (let i = 0; i < maxStations; i++) {
    const idx = Math.round((i / (maxStations - 1)) * (samples.length - 1));
    if (indices.length === 0 || indices[indices.length - 1] !== idx) {
      indices.push(idx);
    }
  }

  const stationS = indices.map((i) => samples[i].s);
  const lats = indices.map((i) => samples[i].lat.toFixed(5));
  const lngs = indices.map((i) => samples[i].lng.toFixed(5));

  // 2. Secondary: Open-Meteo Elevation API (free, no API key, batch up to 100 coords)
  try {
    const url = `https://api.open-meteo.com/v1/elevation?latitude=${lats.join(',')}&longitude=${lngs.join(',')}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (res.ok) {
      const data = (await res.json()) as { elevation?: number[] };
      if (Array.isArray(data.elevation) && data.elevation.length === indices.length) {
        const clean = data.elevation.map((v, idx) =>
          Number.isFinite(v) ? v : data.elevation![Math.max(0, idx - 1)] ?? 0,
        );
        const originElev = applyElevationProfile(samples, stationS, clean);
        return {
          ok: true,
          originElevationMeters: originElev ?? undefined,
          source: 'open_meteo',
        };
      }
    }
  } catch {
    // Fall through to GSI Elevation API
  }

  // 3. Fallback: GSI Japan DEM API on up to 14 key stations
  try {
    const gsiCount = Math.min(14, indices.length);
    const gsiIdx: number[] = [];
    for (let i = 0; i < gsiCount; i++) {
      gsiIdx.push(indices[Math.round((i / (gsiCount - 1)) * (indices.length - 1))]);
    }
    const gsiElevs = await Promise.all(
      gsiIdx.map(async (idx) => {
        const p = samples[idx];
        const r = await fetch(
          `https://cyberjapandata.gsi.go.jp/general/dem/scripts/getelevation.php?lon=${p.lng.toFixed(5)}&lat=${p.lat.toFixed(5)}&outtype=JSON`,
          { signal: AbortSignal.timeout(5000) },
        );
        if (!r.ok) return null;
        const j = (await r.json()) as { elevation?: number | string };
        return typeof j.elevation === 'number' ? j.elevation : null;
      }),
    );
    const validS: number[] = [];
    const validE: number[] = [];
    gsiElevs.forEach((e, idx) => {
      if (e !== null) {
        validS.push(samples[gsiIdx[idx]].s);
        validE.push(e);
      }
    });
    if (validS.length >= 2) {
      const originElev = applyElevationProfile(samples, validS, validE);
      return {
        ok: true,
        originElevationMeters: originElev ?? undefined,
        source: 'gsi_api',
      };
    }
  } catch {
    // Leave flat if completely offline
  }

  return { ok: false };
}
