import type { RouteSample } from '../types/sim';

const MAX_GRADE = 0.14; // Cap extreme DEM glitches at 14% (steepest Yokohama residential hills)

/**
 * Apply interpolated, smoothly filtered real elevation data onto RouteSample[]
 * and compute longitudinal road grade (dy / ds).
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

  // 2. Multi-pass moving average smoothing (removes DEM 30m staircase jitter while keeping real hills!)
  let curr = rawY;
  const passes = 3;
  const halfWin = 4; // ~32m smoothing window at 4m sample spacing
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

  // Re-zero start elevation and clamp maximum grade per segment
  const offset0 = curr[0];
  samples[0].y = 0;
  for (let i = 1; i < samples.length; i++) {
    const ds = Math.max(0.2, samples[i].s - samples[i - 1].s);
    const desiredDy = curr[i] - offset0 - samples[i - 1].y;
    const clampedDy = Math.max(-MAX_GRADE * ds, Math.min(MAX_GRADE * ds, desiredDy));
    samples[i].y = samples[i - 1].y + clampedDy;
  }

  // 3. Compute central-difference grade (dy / ds)
  for (let i = 0; i < samples.length; i++) {
    const prev = samples[Math.max(0, i - 1)];
    const next = samples[Math.min(samples.length - 1, i + 1)];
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
}

/**
 * Fetch real-world elevation (DEM) along an OSM route using free, API-key-free services:
 * 1) Open-Meteo Elevation API (single batch request for up to 80 points, CORS-enabled)
 * 2) GSI Japan Elevation API fallback (up to 14 key stations)
 */
export async function enrichRouteWithRealElevation(
  samples: RouteSample[],
  onProgress?: (msg: string) => void,
): Promise<ElevationEnrichResult> {
  if (samples.length < 2) return { ok: false };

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

  onProgress?.('実ルートの標高・坂道（アップダウン）データを取得中...');

  // 1. Primary: Open-Meteo Elevation API (free, no API key, batch up to 100 coords)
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
        return { ok: true, originElevationMeters: originElev ?? undefined };
      }
    }
  } catch {
    // Fall through to GSI Elevation API
  }

  // 2. Fallback: GSI Japan DEM API on up to 14 key stations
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
      return { ok: true, originElevationMeters: originElev ?? undefined };
    }
  } catch {
    // Leave flat if completely offline
  }

  return { ok: false };
}
