import type {
  BuildingFootprint,
  BuildingKind,
  GeoPoint,
  IntersectionArm,
  IntersectionCluster,
  OsmLandArea,
  OsmLandAreaKind,
  OsmRoofShape,
  OsmStructure,
  OsmTree,
  RoadCategory,
  RouteChapter,
  RouteData,
  RouteFeature,
  RouteSample,
  SavedFavoriteRoute,
  SurroundingRoadWay,
} from '../types/sim';
import {
  geoToLocalXZ,
  headingFromDelta,
  headingToCompassDegrees,
  normalizeAngle,
  resamplePolyline,
  rightFromHeading,
  sampleRouteAtS,
} from './geoProjection';
import { generateJapaneseRoadsideBuildings } from './presetRoutes';
import { enrichRouteWithRealElevation } from './elevationService';
import { resolvePlateauDatasetsForRoute } from './plateauService';

const FAVORITES_KEY = 'real_drive_sim_favorite_routes_v1';
const ROUTE_CACHE_KEY = 'real_drive_sim_osm_cache_v11';

export interface GeocodeResult {
  label: string;
  lat: number;
  lng: number;
}

/**
 * Search Japanese addresses / landmarks using free GSI Geocoder (no API key)
 * with Nominatim fallback.
 */
export async function searchJapaneseAddress(query: string): Promise<GeocodeResult[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];

  try {
    const gsiUrl = `https://msearch.gsi.go.jp/address-search/AddressSearch?q=${encodeURIComponent(trimmed)}`;
    const res = await fetch(gsiUrl, { signal: AbortSignal.timeout(6000) });
    if (res.ok) {
      const data = (await res.json()) as Array<{
        geometry?: { coordinates?: [number, number] };
        properties?: { title?: string };
      }>;
      const mapped: GeocodeResult[] = data
        .filter((item) => item.geometry?.coordinates && item.properties?.title)
        .slice(0, 6)
        .map((item) => ({
          label: item.properties!.title!,
          lng: item.geometry!.coordinates![0],
          lat: item.geometry!.coordinates![1],
        }));
      if (mapped.length > 0) return mapped;
    }
  } catch {
    // Fallback to Nominatim below
  }

  try {
    const nomUrl = `https://nominatim.openstreetmap.org/search?format=json&countrycodes=jp&limit=5&q=${encodeURIComponent(trimmed)}`;
    const res = await fetch(nomUrl, {
      headers: { 'Accept-Language': 'ja' },
      signal: AbortSignal.timeout(7000),
    });
    if (res.ok) {
      const data = (await res.json()) as Array<{ display_name: string; lat: string; lon: string }>;
      return data.map((d) => ({
        label: d.display_name,
        lat: parseFloat(d.lat),
        lng: parseFloat(d.lon),
      }));
    }
  } catch {
    // Ignore network failure
  }

  return [];
}

/**
 * Official API-key-free Google Street View URL for visual reference & pre-study.
 */
export function buildStreetViewUrl(lat: number, lng: number, headingRad = 0): string {
  const headingDeg = Math.round(headingToCompassDegrees(headingRad));
  return `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${lat.toFixed(6)},${lng.toFixed(6)}&heading=${headingDeg}&pitch=0&fov=90`;
}

interface OsrmRouteResponse {
  code: string;
  routes?: Array<{
    distance: number;
    duration: number;
    geometry: { coordinates: [number, number][] };
    legs: Array<{
      steps: Array<{
        name: string;
        distance: number;
        maneuver: {
          type: string;
          modifier?: string;
          location: [number, number];
        };
      }>;
    }>;
  }>;
}

interface OverpassElement {
  type: 'node' | 'way';
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
  geometry?: Array<{ lat: number; lon: number }>;
}

export interface ClassifiedRoadAttrs {
  roadWidth: number;
  lanes: number;
  speedLimit: number;
  category: RoadCategory;
  yellowCenterLine: boolean;
  hasSidewalk: boolean;
  oneway: boolean;
  turnLanes?: string[];
  roadName?: string;
}

export interface ProjectedOsmWay {
  id: number;
  tags: Record<string, string>;
  points: Array<{ x: number; z: number }>;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

function parseTurnLanesTag(raw?: string): string[] | undefined {
  if (!raw) return undefined;
  const parts = raw
    .split('|')
    .map((s) => s.trim().toLowerCase())
    .map((s) => (s === '' || s === 'none' ? 'through' : s));
  return parts.length > 0 ? parts : undefined;
}

export function classifyRoadFromTags(
  tags?: Record<string, string>,
  reverseWayDirection = false,
): ClassifiedRoadAttrs {
  const hw = tags?.highway ?? 'unclassified';
  const parsedWidth = tags?.width ? parseFloat(tags.width) : NaN;
  const parsedTotal = tags?.lanes ? parseInt(tags.lanes, 10) : NaN;
  const parsedFwd = tags?.['lanes:forward'] ? parseInt(tags['lanes:forward'], 10) : NaN;
  const parsedBack = tags?.['lanes:backward'] ? parseInt(tags['lanes:backward'], 10) : NaN;
  const parsedSpeed = tags?.maxspeed ? parseInt(tags.maxspeed, 10) : NaN;
  const onewayTag = (tags?.oneway ?? '').trim().toLowerCase();
  const oneway =
    onewayTag === 'yes' ||
    onewayTag === '1' ||
    onewayTag === 'true' ||
    onewayTag === '-1' ||
    tags?.junction === 'roundabout' ||
    hw.endsWith('_link');

  const roadName = tags?.name?.trim() || undefined;

  // Parse turn:lanes respecting travel direction
  const rawTurnLanes = oneway
    ? onewayTag === '-1'
      ? tags?.['turn:lanes:backward'] ?? tags?.['turn:lanes']
      : tags?.['turn:lanes'] ?? tags?.['turn:lanes:forward']
    : reverseWayDirection
      ? tags?.['turn:lanes:backward']
      : tags?.['turn:lanes:forward'] ?? tags?.['turn:lanes'];
  const turnLanes = parseTurnLanesTag(rawTurnLanes);

  const isArterial =
    hw === 'trunk' ||
    hw === 'trunk_link' ||
    hw === 'primary' ||
    hw === 'primary_link' ||
    hw === 'secondary' ||
    hw === 'secondary_link';

  if (oneway) {
    // True one-way carriageway (e.g. split dual-carriageway Shin-Yokohama Dori):
    // NEVER double lanes into a fake 2-way road! Keep true lane count & no yellow centerline.
    const defaultOnewayLanes =
      hw === 'trunk' ? 3 : hw === 'primary' || hw === 'secondary' ? 2 : hw.endsWith('_link') ? 1 : 2;
    const inferredCount = Number.isFinite(parsedTotal) && parsedTotal > 0
      ? parsedTotal
      : Number.isFinite(parsedFwd) && parsedFwd > 0
        ? parsedFwd
        : turnLanes && turnLanes.length > 0
          ? turnLanes.length
          : defaultOnewayLanes;
    const lanes = Math.max(1, Math.min(5, inferredCount));
    const defaultW = Math.max(4.0, lanes * 3.35 + 0.5);
    const roadWidth = Number.isFinite(parsedWidth)
      ? Math.max(lanes * 2.85, Math.min(18.5, parsedWidth))
      : defaultW;
    return {
      roadWidth,
      lanes,
      speedLimit: Number.isFinite(parsedSpeed) ? parsedSpeed : isArterial ? (lanes >= 3 ? 60 : 50) : 40,
      category: isArterial ? 'arterial' : hw === 'tertiary' ? 'shopping' : 'residential',
      yellowCenterLine: false,
      hasSidewalk: isArterial || hw === 'tertiary',
      oneway: true,
      turnLanes,
      roadName,
    };
  }

  // Two-way road: symmetric even lane count (2 / 4 / 6)
  let rawLanes = NaN;
  if (Number.isFinite(parsedTotal) && parsedTotal > 0) {
    rawLanes = parsedTotal;
  } else if (Number.isFinite(parsedFwd) && parsedFwd > 0) {
    rawLanes = parsedFwd + (Number.isFinite(parsedBack) && parsedBack > 0 ? parsedBack : parsedFwd);
  }
  const snapEvenLanes = (n: number): number => {
    if (n >= 5) return 6; // 片側3車線
    if (n >= 3) return 4; // 片側2車線
    return 2; // 片側1車線
  };

  if (isArterial) {
    const inferredDefault = hw === 'trunk' ? 6 : 4;
    const lanes = Number.isFinite(rawLanes) ? snapEvenLanes(Math.max(2, Math.min(6, rawLanes))) : inferredDefault;
    const minLaneWidth = lanes * 3.1 + 0.6;
    const roadWidth = Number.isFinite(parsedWidth)
      ? Math.max(minLaneWidth * 0.88, Math.min(22, parsedWidth))
      : lanes >= 6
        ? 18.8
        : lanes >= 4
          ? 12.8
          : 7.8;
    return {
      roadWidth,
      lanes,
      speedLimit: Number.isFinite(parsedSpeed) ? parsedSpeed : lanes >= 6 ? 60 : lanes >= 4 ? 50 : 40,
      category: 'arterial',
      yellowCenterLine: true,
      hasSidewalk: true,
      oneway: false,
      turnLanes,
      roadName,
    };
  }

  if (hw === 'tertiary') {
    const lanes = Number.isFinite(rawLanes) ? snapEvenLanes(Math.max(2, Math.min(4, rawLanes))) : 2;
    const defaultW = lanes >= 4 ? 12.2 : 7.4;
    return {
      roadWidth: Number.isFinite(parsedWidth) ? Math.max(5.8, Math.min(14, parsedWidth)) : defaultW,
      lanes,
      speedLimit: Number.isFinite(parsedSpeed) ? parsedSpeed : lanes >= 4 ? 50 : 40,
      category: 'shopping',
      yellowCenterLine: true,
      hasSidewalk: true,
      oneway: false,
      turnLanes,
      roadName,
    };
  }

  return {
    roadWidth: Number.isFinite(parsedWidth) ? Math.max(4.6, Math.min(8.0, parsedWidth)) : 5.4,
    lanes: 2,
    speedLimit: Number.isFinite(parsedSpeed) ? parsedSpeed : 30,
    category: 'residential',
    yellowCenterLine: false,
    hasSidewalk: false,
    oneway: false,
    turnLanes,
    roadName,
  };
}

function pointToSegmentDist2D(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number {
  const abx = bx - ax;
  const abz = bz - az;
  const lenSq = abx * abx + abz * abz;
  const t =
    lenSq > 1e-9 ? Math.max(0, Math.min(1, ((px - ax) * abx + (pz - az) * abz) / lenSq)) : 0;
  return Math.hypot(px - (ax + abx * t), pz - (az + abz * t));
}

/**
 * Pure helper: project raw Overpass highway ways into local XZ polylines with AABBs.
 */
export function projectOsmWaysToLocal(
  wayRefs: Array<{ id: number; tags?: Record<string, string>; geometry?: Array<{ lat: number; lon: number }> }>,
  origin: GeoPoint,
): ProjectedOsmWay[] {
  const out: ProjectedOsmWay[] = [];
  for (const w of wayRefs) {
    if (!w.tags?.highway || !w.geometry || w.geometry.length < 2) continue;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    const points = w.geometry.map((g) => {
      const p = geoToLocalXZ({ lat: g.lat, lng: g.lon }, origin);
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.z < minZ) minZ = p.z;
      if (p.z > maxZ) maxZ = p.z;
      return p;
    });
    out.push({ id: w.id, tags: w.tags, points, minX, maxX, minZ, maxZ });
  }
  return out;
}

/**
 * Pure helper: match a route point (px, pz) + heading against real OSM way segments using
 * exact point-to-segment distance + heading alignment (strictly distinguishing parallel
 * northbound vs southbound `oneway=yes` carriageways and avoiding short side-street mis-snapping).
 */
export function matchRoutePointToOsmWay(
  px: number,
  pz: number,
  routeHeading: number,
  projectedWays: readonly ProjectedOsmWay[],
): { way: ProjectedOsmWay; reverseDirection: boolean } | null {
  const maxDist = 22;
  let bestWay: ProjectedOsmWay | null = null;
  let bestReverse = false;
  let bestScore = 28;

  for (let wi = 0; wi < projectedWays.length; wi++) {
    const w = projectedWays[wi];
    if (
      px < w.minX - maxDist ||
      px > w.maxX + maxDist ||
      pz < w.minZ - maxDist ||
      pz > w.maxZ + maxDist
    ) {
      continue;
    }

    const onewayTag = (w.tags.oneway ?? '').trim().toLowerCase();
    const isForwardOneway = onewayTag === 'yes' || onewayTag === '1' || onewayTag === 'true';
    const isReverseOneway = onewayTag === '-1';

    let wayBestDist = Infinity;
    let wayBestAngle = Math.PI;
    let wayBestSegHeading = 0;
    const pts = w.points;

    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const d = pointToSegmentDist2D(px, pz, a.x, a.z, b.x, b.z);
      if (d < wayBestDist) {
        wayBestDist = d;
        wayBestSegHeading = headingFromDelta(b.x - a.x, b.z - a.z);
        wayBestAngle = Math.abs(normalizeAngle(routeHeading - wayBestSegHeading));
      }
    }

    if (wayBestDist > maxDist) continue;

    let headingPenalty = 0;
    let reverseDir = false;
    if (isForwardOneway) {
      // Must align with way direction; opposite parallel carriageway gets a +35m rejection penalty
      headingPenalty = wayBestAngle <= Math.PI * 0.48 ? wayBestAngle * 4.5 : 35 + wayBestAngle * 5;
      reverseDir = false;
    } else if (isReverseOneway) {
      const revAngle = Math.abs(normalizeAngle(routeHeading - (wayBestSegHeading + Math.PI)));
      headingPenalty = revAngle <= Math.PI * 0.48 ? revAngle * 4.5 : 35 + revAngle * 5;
      reverseDir = true;
    } else {
      const revAngle = Math.abs(normalizeAngle(routeHeading - (wayBestSegHeading + Math.PI)));
      reverseDir = revAngle < wayBestAngle;
      const effAngle = Math.min(wayBestAngle, revAngle);
      headingPenalty = effAngle * 5.0;
    }

    const score = wayBestDist + headingPenalty;
    if (score < bestScore) {
      bestScore = score;
      bestWay = w;
      bestReverse = reverseDir;
    }
  }

  return bestWay ? { way: bestWay, reverseDirection: bestReverse } : null;
}

/**
 * Pure helper: extract surrounding real OSM road polylines (including parallel opposite
 * carriageways of dual-carriageway arterials and real-angle intersecting cross streets),
 * clipping out segments that coincide with the ego route ribbon to prevent Z-fighting.
 */
export function extractSurroundingRoadWays(
  projectedWays: readonly ProjectedOsmWay[],
  samples: readonly RouteSample[],
  maxRadiusM = 115,
): SurroundingRoadWay[] {
  if (projectedWays.length === 0 || samples.length < 2) return [];

  // Route bounding box for fast rejection
  let rMinX = Infinity;
  let rMaxX = -Infinity;
  let rMinZ = Infinity;
  let rMaxZ = -Infinity;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    if (s.x < rMinX) rMinX = s.x;
    if (s.x > rMaxX) rMaxX = s.x;
    if (s.z < rMinZ) rMinZ = s.z;
    if (s.z > rMaxZ) rMaxZ = s.z;
  }

  const findNearest = (x: number, z: number) => {
    let bestD = Infinity;
    let bestSample = samples[0];
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i];
      const d = Math.hypot(s.x - x, s.z - z);
      if (d < bestD) {
        bestD = d;
        bestSample = s;
      }
    }
    return { dist: bestD, sample: bestSample };
  };

  const results: Array<{ minRouteDist: number; road: SurroundingRoadWay }> = [];

  for (let wi = 0; wi < projectedWays.length; wi++) {
    const w = projectedWays[wi];
    if (
      w.maxX < rMinX - maxRadiusM ||
      w.minX > rMaxX + maxRadiusM ||
      w.maxZ < rMinZ - maxRadiusM ||
      w.minZ > rMaxZ + maxRadiusM
    ) {
      continue;
    }

    const attrs = classifyRoadFromTags(w.tags, false);
    const onewayTag = (w.tags.oneway ?? '').trim().toLowerCase();
    const isRevOneway = onewayTag === '-1';

    let currentRun: Array<{ x: number; y: number; z: number }> = [];
    let runMinDist = Infinity;
    let oppositeVotes = 0;
    let totalSegsInRun = 0;
    let chunkIdx = 0;

    const flushRun = () => {
      if (currentRun.length >= 2) {
        results.push({
          minRouteDist: runMinDist,
          road: {
            id: `osm_road_${w.id}_${chunkIdx++}`,
            name: attrs.roadName,
            category: attrs.category,
            roadWidth: attrs.roadWidth,
            lanes: attrs.lanes,
            oneway: attrs.oneway,
            yellowCenterLine: attrs.yellowCenterLine,
            hasSidewalk: attrs.hasSidewalk,
            isOppositeCarriageway: attrs.oneway && oppositeVotes > 0 && oppositeVotes >= totalSegsInRun * 0.4,
            points: currentRun,
          },
        });
      }
      currentRun = [];
      runMinDist = Infinity;
      oppositeVotes = 0;
      totalSegsInRun = 0;
    };

    const pts = w.points;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const mx = (a.x + b.x) * 0.5;
      const mz = (a.z + b.z) * 0.5;
      const nearM = findNearest(mx, mz);

      if (nearM.dist > maxRadiusM) {
        flushRun();
        continue;
      }

      const rawSegHdg = headingFromDelta(b.x - a.x, b.z - a.z);
      const travelHdg = isRevOneway ? normalizeAngle(rawSegHdg + Math.PI) : rawSegHdg;
      const angleDiff = Math.abs(normalizeAngle(travelHdg - nearM.sample.heading));
      const parallelAngle = Math.min(angleDiff, Math.PI - angleDiff);
      const isOppositeParallel =
        attrs.oneway &&
        Boolean(nearM.sample.oneway) &&
        angleDiff > Math.PI * 0.68 &&
        nearM.dist >= nearM.sample.roadWidth * 0.45 + 1.2 &&
        nearM.dist <= 32;

      // Clip out segments coincident with the ego route ribbon itself (prevents Z-fighting)
      const isCoincidentEgo =
        !isOppositeParallel &&
        nearM.dist < nearM.sample.roadWidth * 0.55 + 1.1 &&
        parallelAngle < 0.45;

      if (isCoincidentEgo) {
        flushRun();
        continue;
      }

      const nearA = findNearest(a.x, a.z);
      const nearB = findNearest(b.x, b.z);
      if (currentRun.length === 0) {
        currentRun.push({ x: a.x, y: nearA.sample.y ?? 0, z: a.z });
      }
      currentRun.push({ x: b.x, y: nearB.sample.y ?? 0, z: b.z });
      if (nearM.dist < runMinDist) runMinDist = nearM.dist;
      totalSegsInRun++;
      if (isOppositeParallel) oppositeVotes++;
    }
    flushRun();
  }

  // Prioritize closest surrounding roads and cap to keep cache & geometry snappy
  results.sort((a, b) => a.minRouteDist - b.minRouteDist);
  return results.slice(0, 220).map((r) => r.road);
}

export interface NamedJunctionNode {
  x: number;
  z: number;
  name: string;
}

/**
 * Pure helper: cluster nearby route junction features (`traffic_signal`, `turn_left`,
 * `turn_right`, `stop_sign`) into unified `IntersectionCluster` descriptors containing all
 * radiating road arms at their real OSM azimuths & widths, plus dual-carriageway span and
 * real Japanese intersection nameplates (e.g. "泉町").
 */
export function extractIntersections(
  samples: RouteSample[],
  features: RouteFeature[],
  surroundingRoads?: SurroundingRoadWay[],
  namedJunctions?: NamedJunctionNode[],
): IntersectionCluster[] {
  if (samples.length < 2 || features.length === 0) return [];
  const totalLen = samples[samples.length - 1].s;

  const indexedJunctions = features
    .map((f, idx) => ({ feature: f, featureIndex: idx }))
    .filter(
      ({ feature }) =>
        feature.kind === 'traffic_signal' ||
        feature.kind === 'turn_left' ||
        feature.kind === 'turn_right' ||
        feature.kind === 'stop_sign',
    )
    .sort((a, b) => a.feature.s - b.feature.s);

  if (indexedJunctions.length === 0) return [];

  // Cluster junction features within 32m along route into one logical intersection
  const groups: Array<typeof indexedJunctions> = [];
  for (const item of indexedJunctions) {
    const lastGroup = groups[groups.length - 1];
    if (lastGroup && Math.abs(item.feature.s - lastGroup[lastGroup.length - 1].feature.s) <= 32) {
      lastGroup.push(item);
    } else {
      groups.push([item]);
    }
  }

  const nonOppRoads = (surroundingRoads ?? []).filter(
    (r) => !r.isOppositeCarriageway && r.points.length >= 2,
  );
  const oppRoads = (surroundingRoads ?? []).filter(
    (r) => r.isOppositeCarriageway && r.points.length >= 2,
  );

  const clusters: IntersectionCluster[] = [];

  for (let gi = 0; gi < groups.length; gi++) {
    const group = groups[gi];
    const sigEntry = group.find((g) => g.feature.kind === 'traffic_signal');
    const turnEntry = group.find(
      (g) => g.feature.kind === 'turn_right' || g.feature.kind === 'turn_left',
    );
    const primary = turnEntry ?? sigEntry ?? group[0];
    const centerS = primary.feature.s;
    const centerSmp = sampleRouteAtS(samples, centerS);
    const inSmp = sampleRouteAtS(samples, Math.max(0, centerS - 14));
    const outSmp = sampleRouteAtS(samples, Math.min(totalLen, centerS + 14));

    const hasSignal = Boolean(sigEntry);
    const hasCrosswalk =
      hasSignal ||
      features.some((f) => f.kind === 'crosswalk' && Math.abs(f.s - centerS) <= 28);

    // Measure separated opposite carriageway span right next to this junction (e.g. Shin-Yokohama Dori)
    let dualExtraRight = 0;
    if (centerSmp.oneway && oppRoads.length > 0) {
      const { rx, rz } = rightFromHeading(inSmp.heading);
      const egoHalfW = inSmp.roadWidth * 0.5;
      for (const opp of oppRoads) {
        for (const p of opp.points) {
          if (Math.hypot(p.x - centerSmp.x, p.z - centerSmp.z) > 36) continue;
          const lat = (p.x - centerSmp.x) * rx + (p.z - centerSmp.z) * rz;
          if (lat > egoHalfW + 1.5 && lat <= 32) {
            const outerRight = lat + opp.roadWidth * 0.5 - egoHalfW;
            if (outerRight > dualExtraRight && outerRight <= 26) {
              dualExtraRight = outerRight;
            }
          }
        }
      }
    }

    const rawArms: IntersectionArm[] = [
      {
        heading: normalizeAngle(inSmp.heading + Math.PI),
        roadWidth: inSmp.roadWidth,
        lanes: inSmp.lanes,
        oneway: Boolean(inSmp.oneway),
        role: 'ego_in',
      },
      {
        heading: outSmp.heading,
        roadWidth: outSmp.roadWidth,
        lanes: outSmp.lanes,
        oneway: Boolean(outSmp.oneway),
        role: 'ego_out',
      },
    ];

    // Extract radiating arms from real OSM surrounding non-opposite streets passing near junction center
    let realCrossCount = 0;
    for (const road of nonOppRoads) {
      const pts = road.points;
      let bestIdx = -1;
      let bestDist = 26;
      for (let i = 0; i < pts.length; i++) {
        const d = Math.hypot(pts[i].x - centerSmp.x, pts[i].z - centerSmp.z);
        if (d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      if (bestIdx < 0) continue;

      const anchor = pts[bestIdx];
      // Look ~12m backward along polyline for stable radiating arm azimuth
      if (bestIdx > 0) {
        let backIdx = bestIdx - 1;
        while (
          backIdx > 0 &&
          Math.hypot(pts[backIdx].x - anchor.x, pts[backIdx].z - anchor.z) < 10
        ) {
          backIdx--;
        }
        const dx = pts[backIdx].x - anchor.x;
        const dz = pts[backIdx].z - anchor.z;
        if (Math.hypot(dx, dz) > 2.5) {
          rawArms.push({
            heading: headingFromDelta(dx, dz),
            roadWidth: road.roadWidth,
            lanes: road.lanes,
            oneway: road.oneway,
            role: 'cross',
          });
          realCrossCount++;
        }
      }
      // Look ~12m forward along polyline for stable radiating arm azimuth
      if (bestIdx < pts.length - 1) {
        let fwdIdx = bestIdx + 1;
        while (
          fwdIdx < pts.length - 1 &&
          Math.hypot(pts[fwdIdx].x - anchor.x, pts[fwdIdx].z - anchor.z) < 10
        ) {
          fwdIdx++;
        }
        const dx = pts[fwdIdx].x - anchor.x;
        const dz = pts[fwdIdx].z - anchor.z;
        if (Math.hypot(dx, dz) > 2.5) {
          rawArms.push({
            heading: headingFromDelta(dx, dz),
            roadWidth: road.roadWidth,
            lanes: road.lanes,
            oneway: road.oneway,
            role: 'cross',
          });
          realCrossCount++;
        }
      }
    }

    // Synthetic / fallback perpendicular cross arms when no real OSM cross road is nearby
    if (realCrossCount === 0) {
      const crossW = Math.max(6.2, Math.min(11.5, inSmp.roadWidth * 0.85));
      rawArms.push(
        {
          heading: normalizeAngle(inSmp.heading - Math.PI / 2),
          roadWidth: crossW,
          lanes: 2,
          oneway: false,
          role: 'cross',
        },
        {
          heading: normalizeAngle(inSmp.heading + Math.PI / 2),
          roadWidth: crossW,
          lanes: 2,
          oneway: false,
          role: 'cross',
        },
      );
      if (turnEntry) {
        // Straight continuation arm at synthetic 90-degree turns
        rawArms.push({
          heading: inSmp.heading,
          roadWidth: Math.min(9.5, inSmp.roadWidth),
          lanes: 2,
          oneway: false,
          role: 'cross',
        });
      }
    }

    // Deduplicate radiating arms within 24 degrees (0.42 rad), preferring ego arms and wider roads
    const deduped: IntersectionArm[] = [];
    for (const arm of rawArms) {
      const existingIdx = deduped.findIndex(
        (e) => Math.abs(normalizeAngle(e.heading - arm.heading)) < 0.42,
      );
      if (existingIdx < 0) {
        deduped.push({ ...arm });
      } else {
        const ex = deduped[existingIdx];
        const armIsEgo = arm.role !== 'cross';
        const exIsEgo = ex.role !== 'cross';
        if ((armIsEgo && !exIsEgo) || (armIsEgo === exIsEgo && arm.roadWidth > ex.roadWidth)) {
          deduped[existingIdx] = {
            ...arm,
            roadWidth: Math.max(arm.roadWidth, ex.roadWidth),
          };
        } else {
          ex.roadWidth = Math.max(ex.roadWidth, arm.roadWidth);
        }
      }
    }

    deduped.sort((a, b) => a.heading - b.heading);

    // Resolve real Japanese intersection name from feature tags or nearest OSM named junction/signal node
    let junctionName = group.find((g) => g.feature.junctionName)?.feature.junctionName;
    if (!junctionName && namedJunctions && namedJunctions.length > 0) {
      let bestNameDist = 42;
      for (const nj of namedJunctions) {
        const d = Math.hypot(nj.x - centerSmp.x, nj.z - centerSmp.z);
        if (d < bestNameDist) {
          bestNameDist = d;
          junctionName = nj.name;
        }
      }
    }

    const maxArmW = deduped.reduce((m, a) => Math.max(m, a.roadWidth), inSmp.roadWidth);
    const plazaRadius = Math.max(
      7.5,
      Math.min(18.0, maxArmW * 0.7 + (dualExtraRight > 0 ? Math.min(4.0, dualExtraRight * 0.25) : 0)),
    );

    const hasRightTurnArrow = Boolean(
      group.some((g) => g.feature.kind === 'turn_right') ||
        inSmp.turnLanes?.some((t) => t.includes('right')) ||
        (inSmp.oneway && inSmp.lanes >= 3),
    );

    clusters.push({
      id: `ix_${gi}_${Math.round(centerS)}`,
      s: centerS,
      x: centerSmp.x,
      y: centerSmp.y ?? 0,
      z: centerSmp.z,
      approachHeading: inSmp.heading,
      grade: centerSmp.grade ?? 0,
      name: junctionName,
      hasSignal,
      hasCrosswalk,
      hasRightTurnArrow,
      signalFeatureIndex: sigEntry?.featureIndex,
      dualExtraRight: dualExtraRight > 0.5 ? dualExtraRight : undefined,
      arms: deduped,
      plazaRadius,
    });
  }

  return clusters;
}

function makeRouteCacheKey(start: GeoPoint, end: GeoPoint): string {
  return `${start.lat.toFixed(4)},${start.lng.toFixed(4)}->${end.lat.toFixed(4)},${end.lng.toFixed(4)}`;
}

function loadCachedRoute(key: string): RouteData | null {
  try {
    const raw = localStorage.getItem(ROUTE_CACHE_KEY);
    if (!raw) return null;
    const map = JSON.parse(raw) as Record<string, RouteData>;
    return map[key] ?? null;
  } catch {
    return null;
  }
}

function saveCachedRoute(key: string, route: RouteData): void {
  try {
    const raw = localStorage.getItem(ROUTE_CACHE_KEY);
    const map: Record<string, RouteData> = raw ? JSON.parse(raw) : {};
    const keys = Object.keys(map);
    if (keys.length > 4) {
      delete map[keys[0]];
    }
    map[key] = route;
    localStorage.setItem(ROUTE_CACHE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota overflow for large routes
  }
}

/**
 * Fetch a real Japanese road route via free OSRM + Overpass API (no API keys required).
 */
export async function fetchRealOsmRoute(
  start: GeoPoint,
  end: GeoPoint,
  startLabel: string,
  endLabel: string,
  onProgress?: (msg: string) => void,
): Promise<RouteData> {
  const cacheKey = makeRouteCacheKey(start, end);
  const cached = loadCachedRoute(cacheKey);
  if (cached) {
    onProgress?.('保存済みルートキャッシュを読み込みました');
    return { ...cached, startLabel, endLabel };
  }

  onProgress?.('OpenStreetMap実道路ルートを検索中...');
  const endpoints = [
    `https://routing.openstreetmap.de/routed-car/route/v1/driving/${start.lng},${start.lat};${end.lng},${end.lat}?overview=full&geometries=geojson&steps=true`,
    `https://router.project-osrm.org/route/v1/driving/${start.lng},${start.lat};${end.lng},${end.lat}?overview=full&geometries=geojson&steps=true`,
  ];

  let route0: NonNullable<OsrmRouteResponse['routes']>[0] | null = null;
  for (const url of endpoints) {
    try {
      const osrmRes = await fetch(url, { signal: AbortSignal.timeout(11000) });
      if (!osrmRes.ok) continue;
      const osrmJson = (await osrmRes.json()) as OsrmRouteResponse;
      if (osrmJson.routes?.[0] && osrmJson.routes[0].geometry.coordinates.length >= 2) {
        route0 = osrmJson.routes[0];
        break;
      }
    } catch {
      // Try next failover OSRM server
    }
  }

  if (!route0) {
    throw new Error('実道路ルート検索API（OSRM）に接続できませんでした。少し時間をおいて「実ルート再検索」を押してください。');
  }

  const coords = route0.geometry.coordinates; // [lng, lat][]
  const origin: GeoPoint = { lat: coords[0][1], lng: coords[0][0] };

  // Compute bounding box for Overpass enrichment (capped to avoid huge queries)
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLng = Infinity;
  let maxLng = -Infinity;
  for (const [lng, lat] of coords) {
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lng < minLng) minLng = lng;
    if (lng > maxLng) maxLng = lng;
  }
  const pad = 0.0016;
  const bbox = `${(minLat - pad).toFixed(5)},${(minLng - pad).toFixed(5)},${(maxLat + pad).toFixed(5)},${(maxLng + pad).toFixed(5)}`;

  let overpassElements: OverpassElement[] = [];
  const bboxSpan = Math.max(maxLat - minLat, maxLng - minLng);

  if (bboxSpan < 0.22) {
    onProgress?.('OpenStreetMap（Overpass）から信号・建物・屋根・橋・鉄道・地形地物を取得中...');
    const query = `
      [out:json][timeout:16];
      (
        node["highway"~"traffic_signals|stop|crossing"](${bbox});
        node["name"]["junction"](${bbox});
        way["highway"~"primary|secondary|tertiary|residential|unclassified|trunk|trunk_link|primary_link|secondary_link"](${bbox});
        way["amenity"~"school|fuel|parking"](${bbox});
        way["building"](${bbox});
        way["building:part"](${bbox});
        way["bridge"="yes"](${bbox});
        way["railway"~"rail|subway|light_rail|monorail"](${bbox});
        node["railway"="level_crossing"](${bbox});
        way["barrier"~"wall|retaining_wall|hedge|fence"](${bbox});
        node["power"="tower"](${bbox});
        node["man_made"~"tower|chimney|water_tower"](${bbox});
        node["barrier"="torii"](${bbox});
        way["natural"~"water|wood|tree_row"](${bbox});
        way["waterway"~"river|canal|stream"](${bbox});
        way["leisure"~"park|pitch"](${bbox});
        way["landuse"~"forest|grass|farmland"](${bbox});
        node["natural"="tree"](${bbox});
      );
      out geom tags 1900;
    `;
    try {
      const ovRes = await fetch('https://overpass-api.de/api/interpreter', {
        method: 'POST',
        body: `data=${encodeURIComponent(query)}`,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        signal: AbortSignal.timeout(17000),
      });
      if (ovRes.ok) {
        const ovData = (await ovRes.json()) as { elements?: OverpassElement[] };
        overpassElements = (ovData.elements ?? []).map((el) => {
          if (!el.center && el.geometry && el.geometry.length > 0) {
            let sLat = 0;
            let sLon = 0;
            for (const g of el.geometry) {
              sLat += g.lat;
              sLon += g.lon;
            }
            return {
              ...el,
              center: { lat: sLat / el.geometry.length, lon: sLon / el.geometry.length },
            };
          }
          return el;
        });
      }
    } catch {
      onProgress?.('Overpassが混雑しているため、標準の日本道路構造で自動補完します...');
    }
  }

  const wayRefs = overpassElements.filter((e) => e.type === 'way' && e.tags?.highway && e.geometry && e.geometry.length >= 2);
  const projectedWays = projectOsmWaysToLocal(wayRefs, origin);
  const schoolCenters = overpassElements.filter((e) => e.tags?.amenity === 'school' && (e.center || (e.lat && e.lon)));

  // Project OSRM coords to local XZ once so we can compute exact local route heading per vertex
  const localCoords = coords.map(([lng, lat]) => geoToLocalXZ({ lat, lng }, origin));

  // Build raw waypoint attributes using exact segment-distance + heading alignment against real OSM ways
  const rawPoints = coords.map(([lng, lat], idx) => {
    const pCurr = localCoords[idx];
    const pPrev = localCoords[Math.max(0, idx - 1)];
    const pNext = localCoords[Math.min(localCoords.length - 1, idx + 1)];
    const dx = pNext.x - pPrev.x;
    const dz = pNext.z - pPrev.z;
    const routeHeading = Math.hypot(dx, dz) > 1e-4 ? headingFromDelta(dx, dz) : 0;

    const matched = matchRoutePointToOsmWay(pCurr.x, pCurr.z, routeHeading, projectedWays);
    const attrs: ClassifiedRoadAttrs = matched
      ? classifyRoadFromTags(matched.way.tags, matched.reverseDirection)
      : {
          roadWidth: idx < 4 || idx > coords.length - 5 ? 5.2 : 7.4,
          lanes: 2,
          speedLimit: idx < 4 || idx > coords.length - 5 ? 30 : 40,
          category: (idx < 4 || idx > coords.length - 5 ? 'residential' : 'shopping') as RoadCategory,
          yellowCenterLine: idx >= 4 && idx <= coords.length - 5,
          hasSidewalk: idx >= 4 && idx <= coords.length - 5,
          oneway: false,
        };

    // Detect school zone proximity
    for (const sc of schoolCenters) {
      const slat = sc.center?.lat ?? sc.lat ?? 0;
      const slng = sc.center?.lon ?? sc.lon ?? 0;
      if (Math.hypot(slat - lat, slng - lng) < 0.0022) {
        attrs.category = 'school_zone';
        attrs.speedLimit = Math.min(attrs.speedLimit, 30);
      }
    }

    return { lat, lng, ...attrs };
  });

  // Smooth isolated 1-point lane/oneway glitches at cross-street junctions
  for (let i = 1; i < rawPoints.length - 1; i++) {
    const prev = rawPoints[i - 1];
    const curr = rawPoints[i];
    const next = rawPoints[i + 1];
    if (prev.oneway === next.oneway && prev.lanes === next.lanes && (curr.oneway !== prev.oneway || curr.lanes !== prev.lanes)) {
      curr.oneway = prev.oneway;
      curr.lanes = prev.lanes;
      curr.roadWidth = (prev.roadWidth + next.roadWidth) * 0.5;
      curr.yellowCenterLine = prev.yellowCenterLine;
    }
  }

  const samples = resamplePolyline(rawPoints, origin, 4);
  const [elevResult, plateauDatasets] = await Promise.all([
    enrichRouteWithRealElevation(samples, onProgress),
    resolvePlateauDatasetsForRoute(samples, {
      preset: 'plateau_ultra',
      includeStructures: true,
      textured: true,
    }).catch(() => []),
  ]);
  const totalLen = samples[samples.length - 1]?.s ?? route0.distance;

  const features: RouteFeature[] = [];
  let fIdx = 0;

  // 1. Add turn maneuvers from OSRM steps
  const steps = route0.legs[0]?.steps ?? [];
  for (const st of steps) {
    const mod = st.maneuver.modifier ?? '';
    const isTurn =
      st.maneuver.type === 'turn' ||
      st.maneuver.type === 'end of road' ||
      st.maneuver.type === 'fork';
    if (!isTurn) continue;
    const isLeft = mod.includes('left');
    const isRight = mod.includes('right');
    if (!isLeft && !isRight) continue;

    const [lng, lat] = st.maneuver.location;
    const loc = geoToLocalXZ({ lat, lng }, origin);
    let bestS = 0;
    let bestD = Infinity;
    for (const smp of samples) {
      const dist = Math.hypot(smp.x - loc.x, smp.z - loc.z);
      if (dist < bestD) {
        bestD = dist;
        bestS = smp.s;
      }
    }
    if (bestS < 25 || bestS > totalLen - 25) continue;
    const smp = sampleRouteAtS(samples, bestS);
    features.push({
      id: `osm_turn_${fIdx++}`,
      kind: isLeft ? 'turn_left' : 'turn_right',
      s: bestS,
      lat: smp.lat,
      lng: smp.lng,
      x: smp.x,
      y: smp.y,
      z: smp.z,
      heading: smp.heading,
      grade: smp.grade,
      label: `${st.name || '交差点'} を${isLeft ? '左折' : '右折'}`,
      description: isLeft
        ? '左ウインカー30m手前・左後方自転車の巻き込み確認。'
        : '対向直進車・バイクと横断歩行者に注意して右折。',
    });
  }

  // Collect named Japanese intersection nodes (e.g. "泉町", "横浜駅西口")
  const namedJunctions: NamedJunctionNode[] = [];
  for (const el of overpassElements) {
    if (el.type !== 'node' || el.lat === undefined || el.lon === undefined) continue;
    const rawName = el.tags?.name?.trim();
    if (!rawName) continue;
    if (
      el.tags?.highway === 'traffic_signals' ||
      Boolean(el.tags?.junction) ||
      el.tags?.place === 'junction'
    ) {
      const loc = geoToLocalXZ({ lat: el.lat, lng: el.lon }, origin);
      namedJunctions.push({ x: loc.x, z: loc.z, name: rawName });
    }
  }

  // 2. Add signals, stop signs, crosswalks from Overpass near route
  for (const el of overpassElements) {
    if (el.type !== 'node' || el.lat === undefined || el.lon === undefined) continue;
    const hw = el.tags?.highway;
    if (hw !== 'traffic_signals' && hw !== 'stop' && hw !== 'crossing') continue;

    const loc = geoToLocalXZ({ lat: el.lat, lng: el.lon }, origin);
    let bestS = -1;
    let bestD = 18; // within 18m of route centerline
    for (let i = 0; i < samples.length; i += 2) {
      const dist = Math.hypot(samples[i].x - loc.x, samples[i].z - loc.z);
      if (dist < bestD) {
        bestD = dist;
        bestS = samples[i].s;
      }
    }
    if (bestS < 30 || bestS > totalLen - 30) continue;

    // Avoid duplicate features of same kind within 30m
    const kind: RouteFeature['kind'] =
      hw === 'traffic_signals' ? 'traffic_signal' : hw === 'stop' ? 'stop_sign' : 'crosswalk';
    if (features.some((f) => f.kind === kind && Math.abs(f.s - bestS) < 35)) continue;

    const smp = sampleRouteAtS(samples, bestS);
    let junctionName = kind === 'traffic_signal' ? el.tags?.name?.trim() || undefined : undefined;
    if (kind === 'traffic_signal' && !junctionName) {
      let bestNameD = 42;
      for (const nj of namedJunctions) {
        const d = Math.hypot(nj.x - loc.x, nj.z - loc.z);
        if (d < bestNameD) {
          bestNameD = d;
          junctionName = nj.name;
        }
      }
    }
    features.push({
      id: `osm_feat_${fIdx++}`,
      kind,
      s: bestS,
      lat: smp.lat,
      lng: smp.lng,
      x: smp.x,
      y: smp.y,
      z: smp.z,
      heading: smp.heading,
      grade: smp.grade,
      junctionName,
      label:
        kind === 'traffic_signal'
          ? junctionName
            ? `${junctionName}（信号交差点）`
            : '信号交差点（OSM実データ）'
          : kind === 'stop_sign'
            ? '一時停止（OSM実データ）'
            : '横断歩道（OSM実データ）',
    });
  }

  // Ensure realistic training density even if OSM tags are incomplete in rural/suburban alleys
  if (features.filter((f) => f.kind === 'stop_sign' || f.kind === 'traffic_signal').length < 2 && totalLen > 400) {
    const fallbackMarks = [0.22, 0.5, 0.78];
    for (const frac of fallbackMarks) {
      const s = totalLen * frac;
      const smp = sampleRouteAtS(samples, s);
      const kind: RouteFeature['kind'] = smp.roadWidth >= 7 ? 'traffic_signal' : 'stop_sign';
      features.push({
        id: `osm_auto_${fIdx++}`,
        kind,
        s,
        lat: smp.lat,
        lng: smp.lng,
        x: smp.x,
        y: smp.y,
        z: smp.z,
        heading: smp.heading,
        grade: smp.grade,
        label: kind === 'traffic_signal' ? '交差点 信号機' : '住宅街 一時停止',
      });
    }
  }

  // Add arrival drop-off target near end
  const endTargetS = Math.max(30, totalLen - 45);
  const endSmp = sampleRouteAtS(samples, endTargetS);
  features.push({
    id: `osm_pickup_${fIdx++}`,
    kind: 'parking_target',
    s: endTargetS,
    lat: endSmp.lat,
    lng: endSmp.lng,
    x: endSmp.x,
    y: endSmp.y,
    z: endSmp.z,
    heading: endSmp.heading,
    grade: endSmp.grade,
    label: `${endLabel} 到着・左幅寄せポイント`,
    description: '左ウインカーを出して安全に左端へ停車してください。',
  });

  features.sort((a, b) => a.s - b.s);

  const findNearestSample = (lx: number, lz: number) => {
    let nearestDist = Infinity;
    let nearestHeading = 0;
    let nearestWidth = 6;
    let nearestY = 0;
    for (let i = 0; i < samples.length; i++) {
      const d = Math.hypot(samples[i].x - lx, samples[i].z - lz);
      if (d < nearestDist) {
        nearestDist = d;
        nearestHeading = samples[i].heading;
        nearestWidth = samples[i].roadWidth;
        nearestY = samples[i].y ?? 0;
      }
    }
    return { nearestDist, nearestHeading, nearestWidth, nearestY };
  };

  const parseOsmMeters = (raw?: string): number | undefined => {
    if (!raw) return undefined;
    const match = raw.trim().match(/^(-?\d+(?:\.\d+)?)/);
    if (!match) return undefined;
    const v = parseFloat(match[1]);
    return Number.isFinite(v) ? v : undefined;
  };

  const parseOsmRoofShape = (raw?: string): OsmRoofShape | undefined => {
    if (!raw) return undefined;
    const s = raw.trim().toLowerCase();
    if (s === 'gabled' || s === 'half-hipped' || s === 'gambrel') return 'gabled';
    if (s === 'hipped' || s === 'mansard') return 'hipped';
    if (s === 'pyramidal') return 'pyramidal';
    if (s === 'skillion' || s === 'lean_to') return 'skillion';
    if (s === 'dome' || s === 'onion' || s === 'round') return 'dome';
    if (s === 'flat') return 'flat';
    return undefined;
  };

  const classifyBuildingKind = (tags: Record<string, string>): BuildingKind => {
    const bTag = tags.building ?? tags['building:part'] ?? '';
    if (bTag === 'roof' || bTag === 'carport' || tags.amenity === 'fuel') return 'canopy';
    if (tags.amenity === 'school' || bTag === 'school' || bTag === 'university' || bTag === 'kindergarten') {
      return 'school';
    }
    if (tags.amenity === 'hospital' || bTag === 'hospital' || tags.amenity === 'clinic') return 'hospital';
    if (tags.shop === 'convenience') return 'convenience';
    if (
      bTag === 'temple' ||
      bTag === 'shrine' ||
      bTag === 'church' ||
      tags.amenity === 'place_of_worship'
    ) {
      return 'temple';
    }
    if (bTag === 'industrial' || bTag === 'warehouse' || bTag === 'hangar' || bTag === 'barn') {
      return 'warehouse';
    }
    if (bTag === 'office' || bTag === 'hotel' || bTag === 'train_station' || bTag === 'public' || bTag === 'civic') {
      return 'office';
    }
    if (bTag === 'apartments' || bTag === 'residential' || bTag === 'dormitory') return 'apartment';
    if (bTag === 'commercial' || bTag === 'retail' || bTag === 'supermarket' || tags.shop) return 'shop';
    return 'house';
  };

  // 3. Extract real OSM building footprints (with real polygons, roofs, colors & building:part)
  const osmBuildings: BuildingFootprint[] = [];
  for (const el of overpassElements) {
    const tags = el.tags;
    if (!tags || (!tags.building && !tags['building:part'] && tags.amenity !== 'fuel') || !el.center) {
      continue;
    }
    const loc = geoToLocalXZ({ lat: el.center.lat, lng: el.center.lon }, origin);
    const { nearestDist, nearestHeading, nearestWidth, nearestY } = findNearestSample(loc.x, loc.z);
    if (nearestDist > 88 || nearestDist < nearestWidth / 2 + 3.8) continue;

    const kind = classifyBuildingKind(tags);
    const parsedHeight = parseOsmMeters(tags.height);
    const parsedLevels = tags['building:levels'] ? parseFloat(tags['building:levels']) : NaN;
    const defaultLevels =
      kind === 'office' ? 6 : kind === 'apartment' ? 4 : kind === 'school' || kind === 'hospital' ? 3 : 2;
    const levels = Number.isFinite(parsedLevels) && parsedLevels > 0 ? parsedLevels : defaultLevels;
    const height =
      parsedHeight !== undefined
        ? Math.max(3.2, Math.min(120, parsedHeight))
        : kind === 'canopy'
          ? 4.8
          : Math.max(4.5, Math.min(60, levels * 3.15));
    const minHeight = parseOsmMeters(tags.min_height);
    const roofHeight = parseOsmMeters(tags['roof:height']);
    const roofShape = parseOsmRoofShape(tags['roof:shape']);

    let polygon: Array<{ x: number; z: number }> | undefined;
    let width = kind === 'school' ? 10 : 7 + (el.id % 5);
    let depth = kind === 'school' ? 18 : 9 + (el.id % 6);
    if (el.geometry && el.geometry.length >= 3) {
      const pts = el.geometry.slice(0, -1).map((g) => {
        const p = geoToLocalXZ({ lat: g.lat, lng: g.lon }, origin);
        return { x: p.x - loc.x, z: p.z - loc.z };
      });
      if (pts.length >= 3 && pts.length <= 44) {
        polygon = pts;
        let minPx = Infinity, maxPx = -Infinity, minPz = Infinity, maxPz = -Infinity;
        for (const p of pts) {
          if (p.x < minPx) minPx = p.x;
          if (p.x > maxPx) maxPx = p.x;
          if (p.z < minPz) minPz = p.z;
          if (p.z > maxPz) maxPz = p.z;
        }
        width = Math.max(3, Math.min(65, maxPx - minPx));
        depth = Math.max(3, Math.min(65, maxPz - minPz));
      }
    }

    osmBuildings.push({
      id: `osm_b_${el.id}`,
      x: loc.x,
      y: nearestY,
      z: loc.z,
      width,
      depth,
      height,
      rotation: polygon ? 0 : -nearestHeading,
      kind,
      colorSeed: (el.id % 100) / 100,
      polygon,
      isBackground: nearestDist > 38,
      isOsm: true,
      roofShape,
      roofHeight,
      roofColor: tags['roof:colour'] ?? tags['roof:color'],
      wallColor: tags['building:colour'] ?? tags['building:color'],
      wallMaterial: tags['building:material'],
      minHeight,
    });
  }

  // 4. Extract OSM structures (bridges, railways, level crossings, barriers, landmarks), land cover & trees
  const osmStructures: OsmStructure[] = [];
  const osmLandAreas: OsmLandArea[] = [];
  const osmTrees: OsmTree[] = [];

  for (const el of overpassElements) {
    const tags = el.tags;
    if (!tags) continue;

    // Point nodes (trees, level crossings, power towers, chimneys, water towers, torii)
    if (el.type === 'node' && el.lat !== undefined && el.lon !== undefined) {
      const loc = geoToLocalXZ({ lat: el.lat, lng: el.lon }, origin);
      const { nearestDist, nearestHeading, nearestY } = findNearestSample(loc.x, loc.z);
      if (nearestDist > 105) continue;

      if (tags.natural === 'tree' && osmTrees.length < 350) {
        const h = parseOsmMeters(tags.height) ?? 5.5 + (el.id % 5);
        const kind = tags.leaf_type === 'needleleaved' ? 'conifer' : 'broadleaf';
        osmTrees.push({ x: loc.x, y: nearestY, z: loc.z, height: h, kind });
      } else if (tags.railway === 'level_crossing' && nearestDist < 22) {
        osmStructures.push({
          id: `osm_x_${el.id}`,
          kind: 'level_crossing',
          points: [{ x: loc.x, y: nearestY, z: loc.z }],
          heading: nearestHeading,
        });
      } else if (tags.power === 'tower') {
        osmStructures.push({
          id: `osm_pt_${el.id}`,
          kind: 'power_tower',
          points: [{ x: loc.x, y: nearestY, z: loc.z }],
          height: parseOsmMeters(tags.height) ?? 28,
        });
      } else if (tags.man_made === 'chimney' || tags.man_made === 'water_tower') {
        osmStructures.push({
          id: `osm_mm_${el.id}`,
          kind: tags.man_made,
          points: [{ x: loc.x, y: nearestY, z: loc.z }],
          height: parseOsmMeters(tags.height),
        });
      } else if (tags.barrier === 'torii') {
        osmStructures.push({
          id: `osm_torii_${el.id}`,
          kind: 'torii',
          points: [{ x: loc.x, y: nearestY, z: loc.z }],
          heading: -nearestHeading,
        });
      }
      continue;
    }

    if (el.type !== 'way' || !el.geometry || el.geometry.length < 2 || !el.center) continue;
    const centerLoc = geoToLocalXZ({ lat: el.center.lat, lng: el.center.lon }, origin);
    const { nearestDist, nearestWidth, nearestY } = findNearestSample(centerLoc.x, centerLoc.z);
    if (nearestDist > 120) continue;

    // Tree rows along streets/parks
    if (tags.natural === 'tree_row' && osmTrees.length < 350) {
      for (let i = 0; i < el.geometry.length; i++) {
        if (osmTrees.length >= 350) break;
        const p = geoToLocalXZ({ lat: el.geometry[i].lat, lng: el.geometry[i].lon }, origin);
        const ny = findNearestSample(p.x, p.z).nearestY;
        osmTrees.push({ x: p.x, y: ny, z: p.z, height: 6 + ((el.id + i) % 4), kind: 'broadleaf' });
      }
      continue;
    }

    // Railways (surface & elevated viaducts)
    if (tags.railway && /^(rail|subway|light_rail|monorail)$/.test(tags.railway) && tags.tunnel !== 'yes') {
      const layer = tags.layer ? parseInt(tags.layer, 10) : 0;
      const isElevated = tags.bridge === 'yes' || tags.railway === 'monorail' || layer > 0;
      const pts = el.geometry.slice(0, 40).map((g) => {
        const p = geoToLocalXZ({ lat: g.lat, lng: g.lon }, origin);
        return { x: p.x, y: findNearestSample(p.x, p.z).nearestY, z: p.z };
      });
      osmStructures.push({
        id: `osm_rail_${el.id}`,
        kind: isElevated ? 'railway_elevated' : 'railway',
        points: pts,
        elevationOffset: isElevated ? Math.max(5.5, layer * 5.2) : 0,
      });
      continue;
    }

    // Bridges & footbridges (skip segments completely coincident with the route's own surface unless elevated cross-bridge)
    if (tags.bridge === 'yes' && tags.highway) {
      const layer = tags.layer ? parseInt(tags.layer, 10) : 1;
      const isFoot = tags.highway === 'footway' || tags.highway === 'pedestrian' || tags.highway === 'steps';
      if (isFoot || layer >= 1) {
        const pts = el.geometry.slice(0, 32).map((g) => {
          const p = geoToLocalXZ({ lat: g.lat, lng: g.lon }, origin);
          return { x: p.x, y: findNearestSample(p.x, p.z).nearestY, z: p.z };
        });
        // Skip highway bridges that lie right on the driven route at ground level
        if (!isFoot && nearestDist < nearestWidth * 0.45 && layer <= 1) continue;
        osmStructures.push({
          id: `osm_br_${el.id}`,
          kind: isFoot ? 'footbridge' : 'bridge',
          points: pts,
          width: isFoot ? 2.6 : parseOsmMeters(tags.width) ?? 8.8,
          elevationOffset: isFoot ? 5.2 : Math.max(5.6, layer * 5.2),
        });
      }
      continue;
    }

    // Roadside barriers: retaining walls, block walls, hedges, fences
    if (
      tags.barrier === 'retaining_wall' ||
      tags.barrier === 'wall' ||
      tags.barrier === 'hedge' ||
      tags.barrier === 'fence'
    ) {
      if (nearestDist > 70 || nearestDist < nearestWidth * 0.5 + 1.4) continue;
      const pts = el.geometry.slice(0, 30).map((g) => {
        const p = geoToLocalXZ({ lat: g.lat, lng: g.lon }, origin);
        const near = findNearestSample(p.x, p.z);
        return { x: p.x, y: near.nearestY, z: p.z, clear: near.nearestDist >= near.nearestWidth * 0.5 + 1.1 };
      });
      // Reject barrier if any vertex or segment midpoint cuts across the roadway
      let barrierClear = pts.every((p) => p.clear);
      if (barrierClear) {
        for (let i = 0; i < pts.length - 1; i++) {
          const mx = (pts[i].x + pts[i + 1].x) * 0.5;
          const mz = (pts[i].z + pts[i + 1].z) * 0.5;
          const nearM = findNearestSample(mx, mz);
          if (nearM.nearestDist < nearM.nearestWidth * 0.5 + 1.1) {
            barrierClear = false;
            break;
          }
        }
      }
      if (!barrierClear) continue;
      osmStructures.push({
        id: `osm_bar_${el.id}`,
        kind: tags.barrier,
        points: pts.map(({ x, y, z }) => ({ x, y, z })),
        height: parseOsmMeters(tags.height),
      });
      continue;
    }

    // Land cover polygons (rivers/water, parks, forests, pitches, parking lots)
    let areaKind: OsmLandAreaKind | null = null;
    if (tags.natural === 'water' || tags.waterway === 'river' || tags.waterway === 'canal') {
      areaKind = 'water';
    } else if (tags.leisure === 'park' || tags.landuse === 'grass') {
      areaKind = 'park';
    } else if (tags.natural === 'wood' || tags.landuse === 'forest') {
      areaKind = 'forest';
    } else if (tags.leisure === 'pitch') {
      areaKind = 'pitch';
    } else if (tags.amenity === 'parking') {
      areaKind = 'parking';
    }

    if (areaKind && el.geometry.length >= 4 && osmLandAreas.length < 180) {
      const poly = el.geometry.slice(0, -1).map((g) => {
        const p = geoToLocalXZ({ lat: g.lat, lng: g.lon }, origin);
        return { x: p.x - centerLoc.x, z: p.z - centerLoc.z };
      });
      if (poly.length >= 3 && poly.length <= 60) {
        osmLandAreas.push({
          id: `osm_land_${el.id}`,
          kind: areaKind,
          x: centerLoc.x,
          y: nearestY,
          z: centerLoc.z,
          polygon: poly,
        });
      }
    }
  }

  const surroundingRoads = extractSurroundingRoadWays(projectedWays, samples, 115);
  const intersections = extractIntersections(samples, features, surroundingRoads, namedJunctions);
  const buildings = generateJapaneseRoadsideBuildings(
    samples,
    osmBuildings,
    Math.round(totalLen),
    surroundingRoads,
  );

  // 5. Split long routes into ~5-minute practice chapters
  const estMinutes = Math.max(2, Math.round(route0.duration / 60));
  const chapterCount = Math.max(1, Math.min(6, Math.ceil(estMinutes / 5)));
  const chapters: RouteChapter[] = [];
  for (let i = 0; i < chapterCount; i++) {
    const startS = Math.round((totalLen * i) / chapterCount);
    const endS = Math.round((totalLen * (i + 1)) / chapterCount);
    const segMin = Math.max(1, Math.round(estMinutes / chapterCount));
    chapters.push({
      id: `osm_ch_${i}`,
      title:
        chapterCount === 1
          ? '全区間（実ルート）'
          : `区間 ${i + 1} / ${chapterCount}（${(startS / 1000).toFixed(1)}〜${(endS / 1000).toFixed(1)} km）`,
      subtitle:
        i === 0
          ? `${startLabel} 周辺からスタート`
          : i === chapterCount - 1
            ? `${endLabel} 周辺へ到着`
            : '途中区間を重点練習',
      startS,
      endS,
      estimatedMinutes: segMin,
    });
  }

  const result: RouteData = {
    id: `osm_${Date.now()}`,
    name: `${startLabel} → ${endLabel}`,
    source: 'osm',
    origin,
    originElevationMeters: elevResult.originElevationMeters,
    startLabel,
    endLabel,
    totalLengthMeters: totalLen,
    estimatedMinutes: estMinutes,
    samples,
    features,
    buildings,
    surroundingRoads,
    intersections,
    osmStructures,
    osmLandAreas,
    osmTrees,
    plateauDatasets,
    chapters,
  };

  saveCachedRoute(cacheKey, result);
  return result;
}

export function loadFavoriteRoutes(): SavedFavoriteRoute[] {
  try {
    const raw = localStorage.getItem(FAVORITES_KEY);
    return raw ? (JSON.parse(raw) as SavedFavoriteRoute[]) : [];
  } catch {
    return [];
  }
}

export function saveFavoriteRoute(route: Omit<SavedFavoriteRoute, 'id' | 'savedAt'>): SavedFavoriteRoute[] {
  const list = loadFavoriteRoutes();
  const next: SavedFavoriteRoute[] = [
    {
      ...route,
      id: `fav_${Date.now()}`,
      savedAt: new Date().toISOString(),
    },
    ...list.slice(0, 9),
  ];
  try {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage error
  }
  return next;
}

export function deleteFavoriteRoute(id: string): SavedFavoriteRoute[] {
  const next = loadFavoriteRoutes().filter((r) => r.id !== id);
  try {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage error
  }
  return next;
}
