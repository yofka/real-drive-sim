import type { GeoPoint, RouteSample } from '../types/sim';

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const WGS84_A = 6378137.0;
const WGS84_F = 1 / 298.257223563;
const WGS84_E2 = WGS84_F * (2 - WGS84_F);

/**
 * Exact WGS84 local radii of curvature at latitude `latRad`:
 * - M (meridional radius, N-S): ~6,357,175 m at 35.6°N (vs equatorial 6,378,137 m, eliminating 3.33 m/km drift!)
 * - N (prime vertical radius, E-W): ~6,385,375 m at 35.6°N
 */
function wgs84LocalRadii(latRad: number): { M: number; N: number } {
  const sinLat = Math.sin(latRad);
  const denom = 1 - WGS84_E2 * sinLat * sinLat;
  const sqrtDenom = Math.sqrt(denom);
  return {
    M: (WGS84_A * (1 - WGS84_E2)) / (denom * sqrtDenom),
    N: WGS84_A / sqrtDenom,
  };
}

/**
 * Project WGS84 (lat, lng) into Three.js XZ plane (meters) using the EXACT same
 * WGS84 ECEF -> local EUS tangent-plane basis as PLATEAU 3D Tiles.
 * Eliminates both equatorial-sphere N-S drift (3.33 m/km) and meridian convergence error.
 * +X = East, -Z = North, +Z = South.
 */
export function geoToLocalXZ(point: GeoPoint, origin: GeoPoint): { x: number; z: number } {
  const phi = origin.lat * DEG_TO_RAD;
  const lam = origin.lng * DEG_TO_RAD;
  const sinPhi = Math.sin(phi);
  const cosPhi = Math.cos(phi);
  const sinLam = Math.sin(lam);
  const cosLam = Math.cos(lam);

  const p = geodeticToEcef(point.lat, point.lng, 0);
  const o = geodeticToEcef(origin.lat, origin.lng, 0);
  const dx = p.x - o.x;
  const dy = p.y - o.y;
  const dz = p.z - o.z;

  const x = -sinLam * dx + cosLam * dy;
  const z = sinPhi * cosLam * dx + sinPhi * sinLam * dy - cosPhi * dz;
  return { x, z };
}

/**
 * Inverse projection from Three.js XZ meters back to WGS84 (lat, lng),
 * matching `geoToLocalXZ` to sub-millimeter precision across multi-kilometer routes.
 */
export function localXZToGeo(x: number, z: number, origin: GeoPoint): GeoPoint {
  const latRad = origin.lat * DEG_TO_RAD;
  const { M, N } = wgs84LocalRadii(latRad);
  let lat = origin.lat + (-z / M) * RAD_TO_DEG;
  let lng = origin.lng + (x / (N * Math.cos(latRad))) * RAD_TO_DEG;

  for (let iter = 0; iter < 2; iter++) {
    const cur = geoToLocalXZ({ lat, lng }, origin);
    const errX = x - cur.x;
    const errZ = z - cur.z;
    if (Math.abs(errX) < 1e-6 && Math.abs(errZ) < 1e-6) break;
    lat += (-errZ / M) * RAD_TO_DEG;
    lng += (errX / (N * Math.cos(lat * DEG_TO_RAD))) * RAD_TO_DEG;
  }
  return { lat, lng };
}

/**
 * Convert WGS84 geodetic (lat deg, lng deg, ellipsoidal height meters) to ECEF XYZ (meters).
 */
export function geodeticToEcef(
  latDeg: number,
  lngDeg: number,
  ellipsoidalHeightM = 0,
): { x: number; y: number; z: number } {
  const lat = latDeg * DEG_TO_RAD;
  const lng = lngDeg * DEG_TO_RAD;
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  const sinLng = Math.sin(lng);
  const cosLng = Math.cos(lng);

  const nu = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
  return {
    x: (nu + ellipsoidalHeightM) * cosLat * cosLng,
    y: (nu + ellipsoidalHeightM) * cosLat * sinLng,
    z: (nu * (1 - WGS84_E2) + ellipsoidalHeightM) * sinLat,
  };
}

/**
 * Compute column-major 4x4 rigid transform matrix elements (for THREE.Matrix4.fromArray)
 * that map WGS84 ECEF coordinates (used by PLATEAU 3D Tiles) into real-drive-sim's
 * right-handed local tangent frame at `origin`:
 *   +X = East, +Y = Up, +Z = South (-Z = North)
 * with `origin` at `originEllipsoidalHeightM` mapped to (0, 0, 0).
 */
export function computeEcefToLocalEusMatrixElements(
  origin: GeoPoint,
  originEllipsoidalHeightM: number,
): number[] {
  const phi = origin.lat * DEG_TO_RAD;
  const lam = origin.lng * DEG_TO_RAD;
  const sinPhi = Math.sin(phi);
  const cosPhi = Math.cos(phi);
  const sinLam = Math.sin(lam);
  const cosLam = Math.cos(lam);

  // Orthonormal right-handed basis rows (East, Up, South) in ECEF:
  // eEast  = (-sinLam,           cosLam,           0)
  // eUp    = ( cosPhi * cosLam,  cosPhi * sinLam,  sinPhi)
  // eSouth = ( sinPhi * cosLam,  sinPhi * sinLam, -cosPhi)
  const r00 = -sinLam;
  const r01 = cosLam;
  const r02 = 0;

  const r10 = cosPhi * cosLam;
  const r11 = cosPhi * sinLam;
  const r12 = sinPhi;

  const r20 = sinPhi * cosLam;
  const r21 = sinPhi * sinLam;
  const r22 = -cosPhi;

  const p0 = geodeticToEcef(origin.lat, origin.lng, originEllipsoidalHeightM);
  const tx = -(r00 * p0.x + r01 * p0.y + r02 * p0.z);
  const ty = -(r10 * p0.x + r11 * p0.y + r12 * p0.z);
  const tz = -(r20 * p0.x + r21 * p0.y + r22 * p0.z);

  // Column-major order as expected by THREE.Matrix4.fromArray()
  return [
    r00, r10, r20, 0,
    r01, r11, r21, 0,
    r02, r12, r22, 0,
    tx,  ty,  tz,  1,
  ];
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
    oneway: t < 0.5 ? a.oneway : b.oneway,
    turnLanes: t < 0.5 ? a.turnLanes : b.turnLanes,
    roadName: t < 0.5 ? a.roadName : b.roadName,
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
 * Resample raw waypoints into a smooth centerline and compute headings + curvature.
 *
 * 1) Every polyline vertex is replaced by a true circular fillet arc (radius chosen from the
 *    road width & turn angle, capped so it never overruns the adjacent segments).
 * 2) The filleted path is densified to ~0.5m and then adaptively resampled: up to `stepMeters`
 *    on straights, but a new sample is emitted whenever the heading turns by more than ~3°,
 *    so curves are always drawn as smooth arcs instead of visible polygon kinks.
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
    oneway?: boolean;
    turnLanes?: string[];
    roadName?: string;
  }>,
  origin: GeoPoint,
  stepMeters = 4,
  minTurnRadius = 7,
): RouteSample[] {
  if (rawPoints.length < 2) return [];

  type Attr = Omit<(typeof rawPoints)[number], 'lat' | 'lng'>;
  type P = Attr & { x: number; z: number };

  // Project & drop near-duplicate vertices
  const projected: P[] = [];
  for (const p of rawPoints) {
    const { x, z } = geoToLocalXZ(p, origin);
    const last = projected[projected.length - 1];
    if (last && Math.hypot(x - last.x, z - last.z) < 0.25) continue;
    projected.push({
      roadWidth: p.roadWidth,
      lanes: p.lanes,
      speedLimit: p.speedLimit,
      category: p.category,
      yellowCenterLine: p.yellowCenterLine,
      hasSidewalk: p.hasSidewalk,
      oneway: p.oneway,
      turnLanes: p.turnLanes,
      roadName: p.roadName,
      x,
      z,
    });
  }
  if (projected.length < 2) {
    const a = rawPoints[0];
    const { x, z } = geoToLocalXZ(a, origin);
    projected.length = 0;
    projected.push({ ...a, x, z }, { ...a, x: x + 0.5, z });
  }

  // 1. Circular fillets at every interior vertex
  const filleted: P[] = [projected[0]];
  for (let i = 1; i < projected.length - 1; i++) {
    const prev = projected[i - 1];
    const curr = projected[i];
    const next = projected[i + 1];
    const d1 = Math.hypot(curr.x - prev.x, curr.z - prev.z);
    const d2 = Math.hypot(next.x - curr.x, next.z - curr.z);
    const u1x = (curr.x - prev.x) / d1;
    const u1z = (curr.z - prev.z) / d1;
    const u2x = (next.x - curr.x) / d2;
    const u2z = (next.z - curr.z) / d2;
    const cross = u1x * u2z - u1z * u2x;
    const dot = Math.max(-1, Math.min(1, u1x * u2x + u1z * u2z));
    const theta = Math.acos(dot); // turn angle
    if (theta < 0.004) {
      filleted.push(curr);
      continue;
    }
    // Desired radius: intersections get a realistic turning radius, gentle bends a large sweep
    const desiredR = Math.max(minTurnRadius, curr.roadWidth / 2 + 4.5) / Math.max(0.35, Math.min(1, theta / 1.2));
    const tanHalf = Math.tan(Math.min(theta, 3.0) / 2);
    const maxTangent = 0.49 * Math.min(d1, d2);
    const tangent = Math.min(desiredR * tanHalf, maxTangent);
    const R = tangent / Math.max(1e-6, tanHalf);
    const sx = curr.x - u1x * tangent;
    const sz = curr.z - u1z * tangent;
    // Arc center lies perpendicular to the incoming direction, on the turning side
    const sign = cross >= 0 ? 1 : -1;
    const nx = -u1z * sign;
    const nz = u1x * sign;
    const cx = sx + nx * R;
    const cz = sz + nz * R;
    const startAng = Math.atan2(sz - cz, sx - cx);
    const arcLen = R * theta;
    const segs = Math.max(2, Math.ceil(arcLen / 0.5), Math.ceil(theta / 0.025));
    for (let k = 0; k <= segs; k++) {
      const a = startAng + sign * theta * (k / segs);
      filleted.push({ ...curr, x: cx + Math.cos(a) * R, z: cz + Math.sin(a) * R });
    }
  }
  filleted.push(projected[projected.length - 1]);

  // 2. Densify to ~0.5m points with per-point heading
  const dense: Array<P & { s: number; heading: number }> = [];
  let accum = 0;
  for (let i = 0; i < filleted.length - 1; i++) {
    const a = filleted[i];
    const b = filleted[i + 1];
    const segLen = Math.hypot(b.x - a.x, b.z - a.z);
    if (segLen < 1e-4) continue;
    const heading = headingFromDelta(b.x - a.x, b.z - a.z);
    const n = Math.max(1, Math.ceil(segLen / 0.5));
    for (let k = 0; k < n; k++) {
      const t = k / n;
      dense.push({
        ...a,
        roadWidth: a.roadWidth + (b.roadWidth - a.roadWidth) * t,
        x: a.x + (b.x - a.x) * t,
        z: a.z + (b.z - a.z) * t,
        s: accum + segLen * t,
        heading,
      });
    }
    accum += segLen;
  }
  const lastP = filleted[filleted.length - 1];
  dense.push({
    ...lastP,
    s: accum,
    heading: dense.length ? dense[dense.length - 1].heading : 0,
  });

  // 3. Curvature-adaptive selection (<= stepMeters on straights, <= ~3° heading change on curves)
  const MAX_DH = 0.05;
  const picked: typeof dense = [dense[0]];
  for (let i = 1; i < dense.length - 1; i++) {
    const last = picked[picked.length - 1];
    const ds = dense[i].s - last.s;
    const dh = Math.abs(normalizeAngle(dense[i].heading - last.heading));
    if (ds >= stepMeters - 1e-6 || (dh >= MAX_DH && ds >= 0.3)) {
      picked.push(dense[i]);
    }
  }
  const tail = dense[dense.length - 1];
  if (tail.s - picked[picked.length - 1].s < 0.3 && picked.length > 1) picked.pop();
  picked.push(tail);

  const samples: RouteSample[] = picked.map((p) => {
    const geo = localXZToGeo(p.x, p.z, origin);
    return {
      s: p.s,
      lat: geo.lat,
      lng: geo.lng,
      x: p.x,
      y: 0,
      z: p.z,
      heading: p.heading,
      grade: 0,
      roadWidth: p.roadWidth,
      lanes: p.lanes,
      speedLimit: p.speedLimit,
      category: p.category,
      yellowCenterLine: p.yellowCenterLine,
      hasSidewalk: p.hasSidewalk,
      curvature: 0,
      oneway: p.oneway,
      turnLanes: p.turnLanes,
      roadName: p.roadName,
    };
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
