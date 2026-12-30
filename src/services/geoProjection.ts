import type { GeoPoint, RouteSample } from '../types/sim';

const EARTH_RADIUS_M = 6378137;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

/**
 * Project WGS84 (lat, lng) into Three.js XZ plane (meters).
 * +X = East, -Z = North, +Z = South.
 */
export function geoToLocalXZ(point: GeoPoint, origin: GeoPoint): { x: number; z: number } {
  const latRad = origin.lat * DEG_TO_RAD;
  const dLat = (point.lat - origin.lat) * DEG_TO_RAD;
  const dLng = (point.lng - origin.lng) * DEG_TO_RAD;
  const x = dLng * Math.cos(latRad) * EARTH_RADIUS_M;
  const z = -dLat * EARTH_RADIUS_M;
  return { x, z };
}

/**
 * Inverse projection from Three.js XZ meters back to WGS84 (lat, lng).
 */
export function localXZToGeo(x: number, z: number, origin: GeoPoint): GeoPoint {
  const latRad = origin.lat * DEG_TO_RAD;
  const lat = origin.lat + (-z / EARTH_RADIUS_M) * RAD_TO_DEG;
  const lng = origin.lng + (x / (EARTH_RADIUS_M * Math.cos(latRad))) * RAD_TO_DEG;
  return { lat, lng };
}

/**
 * Compute heading in radians where 0 = -Z (North), +PI/2 = +X (East).
 */
export function headingFromDelta(dx: number, dz: number): number {
  return Math.atan2(dx, -dz);
}

/**
 * Forward unit vector in XZ plane for a given heading.
 */
export function forwardFromHeading(heading: number): { fx: number; fz: number } {
  return {
    fx: Math.sin(heading),
    fz: -Math.cos(heading),
  };
}

/**
 * Right-hand unit vector in XZ plane for a given heading.
 * Left lane in Japan corresponds to negative lateral offset d.
 */
export function rightFromHeading(heading: number): { rx: number; rz: number } {
  return {
    rx: Math.cos(heading),
    rz: Math.sin(heading),
  };
}

export function normalizeAngle(angle: number): number {
  let a = angle;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

export function headingToCompassDegrees(heading: number): number {
  let deg = heading * RAD_TO_DEG;
  deg = ((deg % 360) + 360) % 360;
  return deg;
}

/**
 * Interpolate a RouteSample at arbitrary route arc-length s (meters).
 */
export function sampleRouteAtS(samples: RouteSample[], s: number): RouteSample {
  if (samples.length === 0) {
    throw new Error('Route has no samples');
  }
  if (s <= samples[0].s) return samples[0];
  const last = samples[samples.length - 1];
  if (s >= last.s) return last;

  // Binary search for segment containing s
  let lo = 0;
  let hi = samples.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].s <= s) lo = mid;
    else hi = mid;
  }

  const a = samples[lo];
  const b = samples[hi];
  const span = Math.max(1e-6, b.s - a.s);
  const t = (s - a.s) / span;
  const dHeading = normalizeAngle(b.heading - a.heading);

  return {
    s,
    lat: a.lat + (b.lat - a.lat) * t,
    lng: a.lng + (b.lng - a.lng) * t,
    x: a.x + (b.x - a.x) * t,
    y: (a.y ?? 0) + ((b.y ?? 0) - (a.y ?? 0)) * t,
    z: a.z + (b.z - a.z) * t,
    heading: normalizeAngle(a.heading + dHeading * t),
    grade: (a.grade ?? 0) + ((b.grade ?? 0) - (a.grade ?? 0)) * t,
    roadWidth: a.roadWidth + (b.roadWidth - a.roadWidth) * t,
    lanes: t < 0.5 ? a.lanes : b.lanes,
    speedLimit: t < 0.5 ? a.speedLimit : b.speedLimit,
    category: t < 0.5 ? a.category : b.category,
    yellowCenterLine: t < 0.5 ? a.yellowCenterLine : b.yellowCenterLine,
    hasSidewalk: t < 0.5 ? a.hasSidewalk : b.hasSidewalk,
    curvature: a.curvature + (b.curvature - a.curvature) * t,
  };
}

/**
 * Convert Frenet (s, d) into world XYZ coordinates.
 * d < 0 is left side (Japan driving lane), d > 0 is right side (oncoming lane).
 */
export function frenetToWorld(
  samples: RouteSample[],
  s: number,
  d: number,
): { x: number; y: number; z: number; heading: number; grade: number; sample: RouteSample } {
  const sample = sampleRouteAtS(samples, s);
  const { rx, rz } = rightFromHeading(sample.heading);
  return {
    x: sample.x + rx * d,
    y: sample.y ?? 0,
    z: sample.z + rz * d,
    heading: sample.heading,
    grade: sample.grade ?? 0,
    sample,
  };
}

/**
 * Project world (x, z) onto route Frenet coordinates (s, d).
 * Uses hintIndex (or hintS) for fast local search, falling back to full scan if far away.
 */
export function worldToFrenet(
  samples: RouteSample[],
  x: number,
  z: number,
  hintS?: number,
): { s: number; d: number; heading: number; sample: RouteSample; distSq: number } {
  let startIdx = 0;
  let endIdx = samples.length - 2;

  if (hintS !== undefined && samples.length > 10) {
    // Locate approximate index around hintS
    let lo = 0;
    let hi = samples.length - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (samples[mid].s <= hintS) lo = mid;
      else hi = mid;
    }
    startIdx = Math.max(0, lo - 35);
    endIdx = Math.min(samples.length - 2, lo + 55);
  }

  const scanRange = (from: number, to: number) => {
    let bestDistSq = Infinity;
    let bestS = samples[0].s;
    let bestD = 0;
    let bestSample = samples[0];

    for (let i = from; i <= to; i++) {
      const a = samples[i];
      const b = samples[i + 1];
      const vx = b.x - a.x;
      const vz = b.z - a.z;
      const segLenSq = vx * vx + vz * vz;
      const t =
        segLenSq > 1e-8
          ? Math.max(0, Math.min(1, ((x - a.x) * vx + (z - a.z) * vz) / segLenSq))
          : 0;
      const px = a.x + vx * t;
      const pz = a.z + vz * t;
      const dx = x - px;
      const dz = z - pz;
      const distSq = dx * dx + dz * dz;

      if (distSq < bestDistSq) {
        bestDistSq = distSq;
        bestS = a.s + (b.s - a.s) * t;
        const segHeading = segLenSq > 1e-8 ? headingFromDelta(vx, vz) : a.heading;
        const { rx, rz } = rightFromHeading(segHeading);
        bestD = dx * rx + dz * rz;
        bestSample = t < 0.5 ? a : b;
      }
    }
    return { s: bestS, d: bestD, heading: bestSample.heading, sample: bestSample, distSq: bestDistSq };
  };

  let res = scanRange(startIdx, endIdx);
  if (hintS !== undefined && res.distSq > 400) {
    res = scanRange(0, samples.length - 2);
  }
  const exact = sampleRouteAtS(samples, res.s);
  return {
    s: res.s,
    d: res.d,
    heading: exact.heading,
    sample: exact,
    distSq: res.distSq,
  };
}

/**
 * Resample raw waypoints evenly every `stepMeters` and compute headings + curvature.
 */
export function resamplePolyline(
  rawPoints: Array<{
    lat: number;
    lng: number;
    roadWidth: number;
    lanes: number;
    speedLimit: number;
    category: RouteSample['category'];
    yellowCenterLine: boolean;
    hasSidewalk: boolean;
  }>,
  origin: GeoPoint,
  stepMeters = 4,
  cornerRoundMeters = 1.8,
): RouteSample[] {
  if (rawPoints.length < 2) return [];

  const projected = rawPoints.map((p) => {
    const { x, z } = geoToLocalXZ(p, origin);
    return { ...p, x, z };
  });

  // Apply gentle corner rounding so 3D road ribbons stay strictly inside real road boundaries
  const smoothed: typeof projected = [projected[0]];
  for (let i = 1; i < projected.length - 1; i++) {
    const prev = projected[i - 1];
    const curr = projected[i];
    const next = projected[i + 1];
    const d1 = Math.hypot(curr.x - prev.x, curr.z - prev.z);
    const d2 = Math.hypot(next.x - curr.x, next.z - curr.z);
    if (cornerRoundMeters > 0 && d1 > 5 && d2 > 5) {
      const cut1 = Math.min(0.16, cornerRoundMeters / d1);
      const cut2 = Math.min(0.16, cornerRoundMeters / d2);
      const p1x = curr.x - (curr.x - prev.x) * cut1;
      const p1z = curr.z - (curr.z - prev.z) * cut1;
      const p2x = curr.x + (next.x - curr.x) * cut2;
      const p2z = curr.z + (next.z - curr.z) * cut2;
      const g1 = localXZToGeo(p1x, p1z, origin);
      const g2 = localXZToGeo(p2x, p2z, origin);
      smoothed.push({ ...curr, x: p1x, z: p1z, lat: g1.lat, lng: g1.lng });
      smoothed.push({ ...curr, x: p2x, z: p2z, lat: g2.lat, lng: g2.lng });
    } else {
      smoothed.push(curr);
    }
  }
  smoothed.push(projected[projected.length - 1]);

  const samples: RouteSample[] = [];
  let accumS = 0;

  for (let i = 0; i < smoothed.length - 1; i++) {
    const a = smoothed[i];
    const b = smoothed[i + 1];
    const segLen = Math.hypot(b.x - a.x, b.z - a.z);
    if (segLen < 0.2) continue;

    const steps = Math.max(1, Math.round(segLen / stepMeters));
    for (let k = 0; k < steps; k++) {
      if (i > 0 && k === 0) continue;
      const t = k / steps;
      const x = a.x + (b.x - a.x) * t;
      const z = a.z + (b.z - a.z) * t;
      const geo = localXZToGeo(x, z, origin);
      const s = accumS + segLen * t;
      samples.push({
        s,
        lat: geo.lat,
        lng: geo.lng,
        x,
        y: 0,
        z,
        heading: headingFromDelta(b.x - a.x, b.z - a.z),
        grade: 0,
        roadWidth: a.roadWidth + (b.roadWidth - a.roadWidth) * t,
        lanes: a.lanes,
        speedLimit: a.speedLimit,
        category: a.category,
        yellowCenterLine: a.yellowCenterLine,
        hasSidewalk: a.hasSidewalk,
        curvature: 0,
      });
    }
    accumS += segLen;
  }

  const last = smoothed[smoothed.length - 1];
  const prevLast = samples[samples.length - 1];
  samples.push({
    s: accumS,
    lat: last.lat,
    lng: last.lng,
    x: last.x,
    y: 0,
    z: last.z,
    heading: prevLast ? prevLast.heading : 0,
    grade: 0,
    roadWidth: last.roadWidth,
    lanes: last.lanes,
    speedLimit: last.speedLimit,
    category: last.category,
    yellowCenterLine: last.yellowCenterLine,
    hasSidewalk: last.hasSidewalk,
    curvature: 0,
  });

  // Recompute smooth headings & curvature
  for (let i = 0; i < samples.length; i++) {
    const prev = samples[Math.max(0, i - 1)];
    const next = samples[Math.min(samples.length - 1, i + 1)];
    samples[i].heading = headingFromDelta(next.x - prev.x, next.z - prev.z);
  }
  for (let i = 1; i < samples.length - 1; i++) {
    const dh = normalizeAngle(samples[i + 1].heading - samples[i - 1].heading);
    const ds = Math.max(0.5, samples[i + 1].s - samples[i - 1].s);
    samples[i].curvature = dh / ds;
  }

  return samples;
}
