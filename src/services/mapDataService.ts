import type {
  BuildingFootprint,
  GeoPoint,
  RoadCategory,
  RouteChapter,
  RouteData,
  RouteFeature,
  SavedFavoriteRoute,
} from '../types/sim';
import {
  geoToLocalXZ,
  headingToCompassDegrees,
  resamplePolyline,
  sampleRouteAtS,
} from './geoProjection';
import { generateJapaneseRoadsideBuildings } from './presetRoutes';
import { enrichRouteWithRealElevation } from './elevationService';

const FAVORITES_KEY = 'real_drive_sim_favorite_routes_v1';
const ROUTE_CACHE_KEY = 'real_drive_sim_osm_cache_v5';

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

function classifyRoadFromTags(tags?: Record<string, string>): {
  roadWidth: number;
  lanes: number;
  speedLimit: number;
  category: RoadCategory;
  yellowCenterLine: boolean;
  hasSidewalk: boolean;
} {
  const hw = tags?.highway ?? 'unclassified';
  const parsedWidth = tags?.width ? parseFloat(tags.width) : NaN;
  const parsedTotal = tags?.lanes ? parseInt(tags.lanes, 10) : NaN;
  const parsedFwd = tags?.['lanes:forward'] ? parseInt(tags['lanes:forward'], 10) : NaN;
  const parsedBack = tags?.['lanes:backward'] ? parseInt(tags['lanes:backward'], 10) : NaN;
  const parsedSpeed = tags?.maxspeed ? parseInt(tags.maxspeed, 10) : NaN;

  // Infer total carriageway lanes (even number 2 / 4 / 6 for symmetric left-right rendering)
  let rawLanes = NaN;
  if (Number.isFinite(parsedTotal) && parsedTotal > 0) {
    rawLanes = tags?.oneway === 'yes' ? parsedTotal * 2 : parsedTotal;
  } else if (Number.isFinite(parsedFwd) && parsedFwd > 0) {
    rawLanes = parsedFwd + (Number.isFinite(parsedBack) && parsedBack > 0 ? parsedBack : parsedFwd);
  }
  const snapEvenLanes = (n: number): number => {
    if (n >= 5) return 6; // 片側3車線
    if (n >= 3) return 4; // 片側2車線
    return 2; // 片側1車線
  };

  if (hw === 'trunk' || hw === 'primary' || hw === 'secondary') {
    const inferredDefault = hw === 'trunk' ? 6 : 4; // 片側3車線 (trunk) / 片側2車線 (primary/secondary)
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
    };
  }

  return {
    roadWidth: Number.isFinite(parsedWidth) ? Math.max(4.6, Math.min(8.0, parsedWidth)) : 5.4,
    lanes: 2,
    speedLimit: Number.isFinite(parsedSpeed) ? parsedSpeed : 30,
    category: 'residential',
    yellowCenterLine: false,
    hasSidewalk: false,
  };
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
    onProgress?.('OpenStreetMap（Overpass）から信号・一時停止・横断歩道・沿道建物を取得中...');
    const query = `
      [out:json][timeout:14];
      (
        node["highway"~"traffic_signals|stop|crossing"](${bbox});
        way["highway"~"primary|secondary|tertiary|residential|unclassified|trunk"](${bbox});
        way["amenity"="school"](${bbox});
        way["building"](${bbox});
      );
      out geom tags 1200;
    `;
    try {
      const ovRes = await fetch('https://overpass-api.de/api/interpreter', {
        method: 'POST',
        body: `data=${encodeURIComponent(query)}`,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        signal: AbortSignal.timeout(15000),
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

  const wayRefs = overpassElements.filter((e) => e.type === 'way' && e.tags?.highway && e.center);
  const schoolCenters = overpassElements.filter((e) => e.tags?.amenity === 'school' && (e.center || (e.lat && e.lon)));

  // Build raw waypoint attributes by matching nearest Overpass way
  const rawPoints = coords.map(([lng, lat], idx) => {
    let bestWay: OverpassElement | null = null;
    let bestDist = 0.0012; // ~120m
    for (const w of wayRefs) {
      if (!w.center) continue;
      const d = Math.hypot(w.center.lat - lat, w.center.lon - lng);
      if (d < bestDist) {
        bestDist = d;
        bestWay = w;
      }
    }

    const attrs = bestWay
      ? classifyRoadFromTags(bestWay.tags)
      : {
          roadWidth: idx < 4 || idx > coords.length - 5 ? 5.2 : 7.4,
          lanes: 2,
          speedLimit: idx < 4 || idx > coords.length - 5 ? 30 : 40,
          category: (idx < 4 || idx > coords.length - 5 ? 'residential' : 'shopping') as RoadCategory,
          yellowCenterLine: idx >= 4 && idx <= coords.length - 5,
          hasSidewalk: idx >= 4 && idx <= coords.length - 5,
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

  const samples = resamplePolyline(rawPoints, origin, 4);
  await enrichRouteWithRealElevation(samples, onProgress);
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
      label:
        kind === 'traffic_signal'
          ? '信号交差点（OSM実データ）'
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

  // 3. Extract real OSM building footprints (with real polygon outlines!) within 78m of route
  const osmBuildings: BuildingFootprint[] = [];
  for (const el of overpassElements) {
    if (!el.tags?.building || !el.center) continue;
    const loc = geoToLocalXZ({ lat: el.center.lat, lng: el.center.lon }, origin);
    let nearestDist = Infinity;
    let nearestHeading = 0;
    let nearestWidth = 6;
    let nearestY = 0;
    for (let i = 0; i < samples.length; i += 4) {
      const d = Math.hypot(samples[i].x - loc.x, samples[i].z - loc.z);
      if (d < nearestDist) {
        nearestDist = d;
        nearestHeading = samples[i].heading;
        nearestWidth = samples[i].roadWidth;
        nearestY = samples[i].y ?? 0;
      }
    }
    if (nearestDist > 78 || nearestDist < nearestWidth / 2 + 4.0) continue;

    const levels = el.tags['building:levels'] ? parseInt(el.tags['building:levels'], 10) : 2;
    const height = Math.max(4.5, Math.min(34, (Number.isFinite(levels) ? levels : 2) * 3.1));
    const kind: BuildingFootprint['kind'] =
      el.tags.amenity === 'school' || el.tags.building === 'school'
        ? 'school'
        : el.tags.shop === 'convenience'
          ? 'convenience'
          : el.tags.building === 'apartments'
            ? 'apartment'
            : el.tags.building === 'commercial' || el.tags.building === 'retail'
              ? 'shop'
              : 'house';

    let polygon: Array<{ x: number; z: number }> | undefined;
    let width = kind === 'school' ? 10 : 7 + (el.id % 5);
    let depth = kind === 'school' ? 18 : 9 + (el.id % 6);
    if (el.geometry && el.geometry.length >= 3) {
      const pts = el.geometry.slice(0, -1).map((g) => {
        const p = geoToLocalXZ({ lat: g.lat, lng: g.lon }, origin);
        return { x: p.x - loc.x, z: p.z - loc.z };
      });
      if (pts.length >= 3 && pts.length <= 40) {
        polygon = pts;
        let minPx = Infinity, maxPx = -Infinity, minPz = Infinity, maxPz = -Infinity;
        for (const p of pts) {
          if (p.x < minPx) minPx = p.x;
          if (p.x > maxPx) maxPx = p.x;
          if (p.z < minPz) minPz = p.z;
          if (p.z > maxPz) maxPz = p.z;
        }
        width = Math.max(3, Math.min(48, maxPx - minPx));
        depth = Math.max(3, Math.min(48, maxPz - minPz));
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
      isBackground: nearestDist > 34,
    });
  }

  const buildings = generateJapaneseRoadsideBuildings(samples, osmBuildings, Math.round(totalLen));

  // 4. Split long routes into ~5-minute practice chapters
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
    startLabel,
    endLabel,
    totalLengthMeters: totalLen,
    estimatedMinutes: estMinutes,
    samples,
    features,
    buildings,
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
