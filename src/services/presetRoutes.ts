import type {
  BuildingFootprint,
  GeoPoint,
  RoadCategory,
  RouteChapter,
  RouteData,
  RouteFeature,
  RouteSample,
  SurroundingRoadWay,
} from '../types/sim';
import {
  localXZToGeo,
  normalizeAngle,
  resamplePolyline,
  rightFromHeading,
  sampleRouteAtS,
} from './geoProjection';
import { applySyntheticYokohamaHills } from './elevationService';

function seededRandom(seed: number): () => number {
  let s = seed % 2147483647;
  if (s <= 0) s += 2147483646;
  return () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

function pointInPolygon2D(px: number, pz: number, poly: ReadonlyArray<{ x: number; z: number }>): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x;
    const zi = poly[i].z;
    const xj = poly[j].x;
    const zj = poly[j].z;
    const intersect =
      zi > pz !== zj > pz && px < ((xj - xi) * (pz - zi)) / (zj - zi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function pointToSegmentDistSq2D(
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
  const cx = ax + abx * t;
  const cz = az + abz * t;
  const dx = px - cx;
  const dz = pz - cz;
  return dx * dx + dz * dz;
}

/**
 * Verify that an oriented building/wall footprint (or arbitrary OSM polygon)
 * never intrudes into the paved carriageway or sidewalk of ANY segment of the route.
 * Uses exact 2D circle-vs-polygon intersection (containment + edge distance) so even
 * 50m+ buildings or curved roads can NEVER overlap.
 */
export function isBuildingClearOfRoad(
  bx: number,
  bz: number,
  width: number,
  depth: number,
  rotation: number,
  samples: RouteSample[],
  polygon?: Array<{ x: number; z: number }>,
): boolean {
  let worldPoly: Array<{ x: number; z: number }>;
  let maxRadius = 0;

  if (polygon && polygon.length >= 3) {
    worldPoly = polygon.map((p) => {
      const r = Math.hypot(p.x, p.z);
      if (r > maxRadius) maxRadius = r;
      return { x: bx + p.x, z: bz + p.z };
    });
  } else {
    const hw = width / 2;
    const hd = depth / 2;
    const cos = Math.cos(rotation);
    const sin = Math.sin(rotation);
    maxRadius = Math.hypot(hw, hd);
    // Three.js rotation.y = r maps local (lx, lz) -> world (lx*cos + lz*sin, -lx*sin + lz*cos)
    worldPoly = [
      [-hw, -hd],
      [hw, -hd],
      [hw, hd],
      [-hw, hd],
    ].map(([lx, lz]) => ({
      x: bx + lx * cos + lz * sin,
      z: bz - lx * sin + lz * cos,
    }));
  }

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const roadClearance = s.roadWidth / 2 + (s.hasSidewalk ? 2.1 : 0.85) + 0.55;
    // Fast broad-phase rejection
    const centerDist = Math.hypot(s.x - bx, s.z - bz);
    if (centerDist > roadClearance + maxRadius + 2) continue;

    // Exact test 1: road centerline lies strictly inside the building polygon
    if (pointInPolygon2D(s.x, s.z, worldPoly)) {
      return false;
    }

    // Exact test 2: any polygon edge comes closer than roadClearance to the road sample
    const clearSq = roadClearance * roadClearance;
    for (let e = 0; e < worldPoly.length; e++) {
      const a = worldPoly[e];
      const b = worldPoly[(e + 1) % worldPoly.length];
      if (pointToSegmentDistSq2D(s.x, s.z, a.x, a.z, b.x, b.z) < clearSq) {
        return false;
      }
    }
  }
  return true;
}

function isFootprintClearOfSurroundingRoads(
  bx: number,
  bz: number,
  width: number,
  depth: number,
  surroundingRoads?: SurroundingRoadWay[],
): boolean {
  if (!surroundingRoads || surroundingRoads.length === 0) return true;
  const rBuild = Math.hypot(width * 0.5, depth * 0.5);
  for (let wi = 0; wi < surroundingRoads.length; wi++) {
    const way = surroundingRoads[wi];
    const pts = way.points;
    const minClear = way.roadWidth * 0.5 + (way.hasSidewalk ? 1.8 : 0.8) + rBuild + 0.5;
    const minClearSq = minClear * minClear;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      if (pointToSegmentDistSq2D(bx, bz, a.x, a.z, b.x, b.z) < minClearSq) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Populate realistic Japanese roadside buildings alongside route samples,
 * respecting clearance from the roadway, surrounding real OSM roads, and existing OSM buildings.
 */
export function generateJapaneseRoadsideBuildings(
  samples: RouteSample[],
  existing: BuildingFootprint[] = [],
  seed = 104729,
  surroundingRoads?: SurroundingRoadWay[],
): BuildingFootprint[] {
  const rand = seededRandom(seed);
  // Filter any existing OSM buildings that might overlap the roadway (skip check for overhead skybridges minHeight >= 4.5m)
  const result: BuildingFootprint[] = existing.filter(
    (b) =>
      (b.minHeight ?? 0) >= 4.5 ||
      isBuildingClearOfRoad(b.x, b.z, b.width, b.depth, b.rotation, samples, b.polygon),
  );
  const spacing = 11.5;
  let lastS = -spacing;

  for (const sample of samples) {
    if (sample.s - lastS < spacing) continue;
    lastS = sample.s;

    const { rx, rz } = rightFromHeading(sample.heading);
    for (const side of [-1, 1] as const) {
      if (rand() < 0.07) continue; // occasional gap/parking lot
      const halfRoad = sample.roadWidth / 2 + (sample.hasSidewalk ? 2.2 : 0.95);
      // Note: with rotation.y = -sample.heading, `width` (local X) is perpendicular to the road
      // and `depth` (local Z) runs parallel along the road!
      let width = 6 + rand() * 4.5;
      let depth = 7.5 + rand() * 4.5;
      let height = 6 + rand() * 3.5;
      let kind: BuildingFootprint['kind'] = 'house';

      if (sample.category === 'school_zone') {
        if (side === -1 && rand() < 0.35) {
          kind = 'school';
          width = 10;
          depth = 18;
          height = 12.5;
        } else if (rand() < 0.25) {
          kind = 'wall';
          width = 0.45; // thin perpendicular to road
          depth = 9.5;  // runs parallel along road edge
          height = 1.65;
        } else {
          kind = 'house';
          height = 6.2 + rand() * 2.5;
        }
      } else if (sample.category === 'shopping') {
        if (rand() < 0.14) {
          kind = 'convenience';
          width = 8;
          depth = 12;
          height = 4.6;
        } else {
          kind = rand() < 0.55 ? 'shop' : 'apartment';
          width = 7 + rand() * 4;
          depth = 8.5 + rand() * 4.5;
          height = kind === 'apartment' ? 11 + rand() * 7 : 6.5 + rand() * 4;
        }
      } else if (sample.category === 'arterial') {
        kind = rand() < 0.5 ? 'apartment' : 'shop';
        width = 8 + rand() * 5;
        depth = 10 + rand() * 6;
        height = kind === 'apartment' ? 14 + rand() * 12 : 7 + rand() * 5;
      } else if (sample.category === 'residential' || sample.category === 'drill') {
        if (rand() < 0.2) {
          kind = 'wall';
          width = 0.42; // thin perpendicular to road
          depth = 8.5;  // runs parallel along road edge
          height = 1.55;
        } else {
          kind = rand() < 0.75 ? 'house' : 'apartment';
          height = kind === 'house' ? 6.0 + rand() * 2.6 : 10 + rand() * 4;
        }
      }

      const margin = kind === 'wall' ? 0.65 : 1.05 + rand() * 1.8;
      const offset = halfRoad + width / 2 + margin;
      const bx = sample.x + rx * side * offset;
      const bz = sample.z + rz * side * offset;
      const rotation = -sample.heading;

      // Guarantee zero intrusion into ANY part of the roadway, corners, or surrounding dual carriageways
      if (
        !isBuildingClearOfRoad(bx, bz, width, depth, rotation, samples) ||
        !isFootprintClearOfSurroundingRoads(bx, bz, width, depth, surroundingRoads)
      ) {
        continue;
      }

      // Skip if too close to any existing building
      let tooClose = false;
      const rNew = Math.hypot(width / 2, depth / 2);
      for (let i = Math.max(0, result.length - 60); i < result.length; i++) {
        const b = result[i];
        const dist = Math.hypot(b.x - bx, b.z - bz);
        if (dist < (Math.hypot(b.width / 2, b.depth / 2) + rNew) * 0.68) {
          tooClose = true;
          break;
        }
      }
      if (tooClose) continue;

      result.push({
        id: `proc_b_${Math.round(sample.s)}_${side}`,
        x: bx,
        y: sample.y ?? 0,
        z: bz,
        width,
        depth,
        height,
        rotation,
        kind,
        colorSeed: rand(),
      });
    }
  }

  // 2nd & 3rd-row background buildings to give realistic urban depth
  const bgSpacing = 17;
  let lastBgS = -bgSpacing;
  for (const sample of samples) {
    if (sample.s - lastBgS < bgSpacing) continue;
    lastBgS = sample.s;

    const { rx, rz } = rightFromHeading(sample.heading);
    const halfRoad = sample.roadWidth / 2 + (sample.hasSidewalk ? 2.2 : 0.95);
    const rotation = -sample.heading;

    for (const side of [-1, 1] as const) {
      for (const row of [2, 3] as const) {
        if (rand() < (row === 2 ? 0.18 : 0.34)) continue;
        const width = 8 + rand() * 8;
        const depth = 9 + rand() * 10;
        const isTall =
          sample.category === 'arterial' ||
          sample.category === 'shopping' ||
          rand() < (row === 3 ? 0.38 : 0.24);
        const kind: BuildingFootprint['kind'] = isTall ? 'apartment' : 'house';
        const height = isTall ? 11 + rand() * 16 : 6.2 + rand() * 4.0;
        const baseBack = row === 2 ? 23 + rand() * 9 : 43 + rand() * 14;
        const offset = halfRoad + baseBack;
        const bx = sample.x + rx * side * offset;
        const bz = sample.z + rz * side * offset;

        if (
          !isBuildingClearOfRoad(bx, bz, width, depth, rotation, samples) ||
          !isFootprintClearOfSurroundingRoads(bx, bz, width, depth, surroundingRoads)
        ) {
          continue;
        }

        let tooClose = false;
        const rNew = Math.hypot(width / 2, depth / 2);
        for (let i = Math.max(0, result.length - 90); i < result.length; i++) {
          const b = result[i];
          const dist = Math.hypot(b.x - bx, b.z - bz);
          if (dist < (Math.hypot(b.width / 2, b.depth / 2) + rNew) * 0.65) {
            tooClose = true;
            break;
          }
        }
        if (tooClose) continue;

        result.push({
          id: `proc_bg_${Math.round(sample.s)}_${side}_r${row}`,
          x: bx,
          y: sample.y ?? 0,
          z: bz,
          width,
          depth,
          height,
          rotation,
          kind,
          colorSeed: rand(),
          isBackground: true,
        });
      }
    }
  }

  return result;
}

interface SegmentBlueprint {
  length: number;
  turnDeltaDeg: number; // angle turned at the start of segment (+ right, - left)
  roadWidth: number;
  lanes: number;
  speedLimit: number;
  category: RoadCategory;
  yellowCenterLine: boolean;
  hasSidewalk: boolean;
  featureAtStart?: {
    kind: RouteFeature['kind'];
    label: string;
    description?: string;
  };
}

function buildRouteFromBlueprints(
  id: string,
  name: string,
  source: RouteData['source'],
  origin: GeoPoint,
  startLabel: string,
  endLabel: string,
  blueprints: SegmentBlueprint[],
  chaptersSpec: Array<{ title: string; subtitle: string; startFrac: number; endFrac: number }>,
  extraFeatures: Array<{ frac: number; kind: RouteFeature['kind']; label: string; description?: string }>,
  seed: number,
): RouteData {
  let x = 0;
  let z = 0;
  let heading = 0; // North (-Z)

  const rawPoints: Array<{
    lat: number;
    lng: number;
    roadWidth: number;
    lanes: number;
    speedLimit: number;
    category: RoadCategory;
    yellowCenterLine: boolean;
    hasSidewalk: boolean;
  }> = [];

  const featureAnchors: Array<{
    x: number;
    z: number;
    heading: number;
    kind: RouteFeature['kind'];
    label: string;
    description?: string;
  }> = [];

  const pushPoint = (bp: SegmentBlueprint, px: number, pz: number) => {
    const geo = localXZToGeo(px, pz, origin);
    rawPoints.push({
      lat: geo.lat,
      lng: geo.lng,
      roadWidth: bp.roadWidth,
      lanes: bp.lanes,
      speedLimit: bp.speedLimit,
      category: bp.category,
      yellowCenterLine: bp.yellowCenterLine,
      hasSidewalk: bp.hasSidewalk,
    });
  };

  pushPoint(blueprints[0], x, z);

  for (const bp of blueprints) {
    if (bp.featureAtStart) {
      featureAnchors.push({
        x,
        z,
        heading,
        kind: bp.featureAtStart.kind,
        label: bp.featureAtStart.label,
        description: bp.featureAtStart.description,
      });
    }
    heading = normalizeAngle(heading + (bp.turnDeltaDeg * Math.PI) / 180);

    // Subdivide gently curved or long segments for authentic roads
    const subSteps = Math.max(1, Math.round(bp.length / 75));
    for (let k = 1; k <= subSteps; k++) {
      const stepLen = bp.length / subSteps;
      // Add subtle natural road undulation on long arterials
      if (subSteps >= 3 && k > 1 && k < subSteps) {
        heading = normalizeAngle(heading + Math.sin(k * 1.4 + seed) * 0.035);
      }
      x += Math.sin(heading) * stepLen;
      z += -Math.cos(heading) * stepLen;
      pushPoint(bp, x, z);
    }
  }

  const samples = resamplePolyline(rawPoints, origin, 4);
  applySyntheticYokohamaHills(samples);
  const totalLen = samples[samples.length - 1]?.s ?? 0;

  const features: RouteFeature[] = [];
  let featIdx = 0;

  // Map blueprint features to exact s along resampled route
  for (const anchor of featureAnchors) {
    let bestS = 0;
    let bestDist = Infinity;
    for (const smp of samples) {
      const d = Math.hypot(smp.x - anchor.x, smp.z - anchor.z);
      if (d < bestDist) {
        bestDist = d;
        bestS = smp.s;
      }
    }
    const sClamped = Math.max(35, Math.min(totalLen - 35, bestS));
    const smp = sampleRouteAtS(samples, sClamped);
    features.push({
      id: `feat_${id}_${featIdx++}`,
      kind: anchor.kind,
      s: sClamped,
      lat: smp.lat,
      lng: smp.lng,
      x: smp.x,
      y: smp.y,
      z: smp.z,
      heading: smp.heading,
      grade: smp.grade,
      label: anchor.label,
      description: anchor.description,
    });
  }

  // Add extra mid-segment features (crosswalks, signals, stop signs, school zones)
  for (const ef of extraFeatures) {
    const s = Math.max(40, Math.min(totalLen - 40, totalLen * ef.frac));
    const smp = sampleRouteAtS(samples, s);
    features.push({
      id: `feat_${id}_${featIdx++}`,
      kind: ef.kind,
      s,
      lat: smp.lat,
      lng: smp.lng,
      x: smp.x,
      y: smp.y,
      z: smp.z,
      heading: smp.heading,
      grade: smp.grade,
      label: ef.label,
      description: ef.description,
    });
  }

  features.sort((a, b) => a.s - b.s);

  const avgSpeedKmh = source === 'preset_commute' ? 21 : 18;
  const estimatedMinutes = Math.max(2, Math.round((totalLen / 1000 / avgSpeedKmh) * 60));

  const chapters: RouteChapter[] = chaptersSpec.map((c, idx) => {
    const startS = Math.round(totalLen * c.startFrac);
    const endS = Math.round(totalLen * c.endFrac);
    const segMin = Math.max(1, Math.round((((endS - startS) / 1000) / avgSpeedKmh) * 60));
    return {
      id: `ch_${id}_${idx}`,
      title: c.title,
      subtitle: c.subtitle,
      startS,
      endS,
      estimatedMinutes: segMin,
    };
  });

  const buildings = generateJapaneseRoadsideBuildings(samples, [], seed);

  return {
    id,
    name,
    source,
    origin,
    startLabel,
    endLabel,
    totalLengthMeters: totalLen,
    estimatedMinutes,
    samples,
    features,
    buildings,
    chapters,
  };
}

/**
 * Built-in 30-minute realistic Japanese suburban commute route (Home -> Child's High School).
 */
export function buildPresetCommuteRoute(): RouteData {
  // Centered in suburban western Tokyo (Chofu / Mitaka area) for authentic Japanese map context
  const origin: GeoPoint = { lat: 35.6585, lng: 139.5435 };

  const blueprints: SegmentBlueprint[] = [
    // Chapter 1: Narrow residential streets (~2.1km)
    { length: 240, turnDeltaDeg: 0, roadWidth: 5.0, lanes: 2, speedLimit: 30, category: 'residential', yellowCenterLine: false, hasSidewalk: false },
    { length: 280, turnDeltaDeg: 90, roadWidth: 4.8, lanes: 2, speedLimit: 30, category: 'residential', yellowCenterLine: false, hasSidewalk: false, featureAtStart: { kind: 'stop_sign', label: '住宅街 一時停止・右折', description: '見通しの悪い角。停止線手前で完全停止し左右確認。' } },
    { length: 320, turnDeltaDeg: -90, roadWidth: 5.0, lanes: 2, speedLimit: 30, category: 'residential', yellowCenterLine: false, hasSidewalk: false, featureAtStart: { kind: 'turn_left', label: '生活道路 左折', description: '左後方からの自転車巻き込みに注意。' } },
    { length: 360, turnDeltaDeg: 25, roadWidth: 5.4, lanes: 2, speedLimit: 30, category: 'residential', yellowCenterLine: false, hasSidewalk: false, featureAtStart: { kind: 'narrow_section', label: 'すれ違い注意区間', description: '幅員5m弱。対向車が来たら左に寄って減速・譲り合い。' } },
    { length: 420, turnDeltaDeg: -25, roadWidth: 6.2, lanes: 2, speedLimit: 40, category: 'residential', yellowCenterLine: false, hasSidewalk: true, featureAtStart: { kind: 'stop_sign', label: '生活道路出口 一時停止', description: '幹線への合流前。完全停止と左右確認。' } },

    // Chapter 2: Shopping street & parked cars / cyclists (~2.6km)
    { length: 520, turnDeltaDeg: 85, roadWidth: 7.4, lanes: 2, speedLimit: 40, category: 'shopping', yellowCenterLine: true, hasSidewalk: true, featureAtStart: { kind: 'traffic_signal', label: '商店街入口 信号交差点（右折）', description: '対向直進車と横断歩行者に注意して右折。' } },
    { length: 580, turnDeltaDeg: -12, roadWidth: 7.4, lanes: 2, speedLimit: 40, category: 'shopping', yellowCenterLine: true, hasSidewalk: true, featureAtStart: { kind: 'crosswalk', label: '駅前通り 信号なし横断歩道', description: '歩行者が渡ろうとしていれば必ず一時停止。' } },
    { length: 540, turnDeltaDeg: 18, roadWidth: 7.2, lanes: 2, speedLimit: 40, category: 'shopping', yellowCenterLine: true, hasSidewalk: true, featureAtStart: { kind: 'traffic_signal', label: '商店街中央 信号', description: '路駐トラックを避けて膨らむ自転車に要注意。' } },
    { length: 560, turnDeltaDeg: -75, roadWidth: 7.6, lanes: 2, speedLimit: 40, category: 'shopping', yellowCenterLine: true, hasSidewalk: true, featureAtStart: { kind: 'turn_left', label: '商店街出口 左折', description: '左折前の30mウインカーと左ミラー巻き込み確認。' } },

    // Chapter 3: 4-lane & 6-lane Arterial road & right turn (~3.2km)
    { length: 780, turnDeltaDeg: 0, roadWidth: 12.8, lanes: 4, speedLimit: 50, category: 'arterial', yellowCenterLine: true, hasSidewalk: true, featureAtStart: { kind: 'traffic_signal', label: '幹線道路合流 信号（片側2車線）', description: '制限速度50km/h。前走車との車間2秒・ミラー確認を意識。' } },
    { length: 820, turnDeltaDeg: 15, roadWidth: 18.4, lanes: 6, speedLimit: 60, category: 'arterial', yellowCenterLine: true, hasSidewalk: true, featureAtStart: { kind: 'traffic_signal', label: '中央大通り 信号交差点（片側3車線）', description: '左右車線の後続車に注意して安全に車線変更しましょう。' } },
    { length: 760, turnDeltaDeg: -18, roadWidth: 12.8, lanes: 4, speedLimit: 50, category: 'arterial', yellowCenterLine: true, hasSidewalk: true, featureAtStart: { kind: 'traffic_signal', label: '公園前 信号交差点', description: '右折前に早めに右折レーンへ進入しましょう。' } },
    { length: 520, turnDeltaDeg: 90, roadWidth: 8.0, lanes: 2, speedLimit: 40, category: 'arterial', yellowCenterLine: true, hasSidewalk: true, featureAtStart: { kind: 'turn_right', label: '高校方面へ右折（対向車注意）', description: '対向直進車とバイクが切れるまで交差点中央手前で待機。' } },

    // Chapter 4: High School approach & school zone (~2.1km)
    { length: 480, turnDeltaDeg: 0, roadWidth: 6.4, lanes: 2, speedLimit: 30, category: 'school_zone', yellowCenterLine: false, hasSidewalk: true, featureAtStart: { kind: 'school_zone', label: '通学路・スクールゾーン開始', description: '制限30km/h。制服の生徒や通学自転車が多数通行。' } },
    { length: 460, turnDeltaDeg: -85, roadWidth: 5.4, lanes: 2, speedLimit: 30, category: 'school_zone', yellowCenterLine: false, hasSidewalk: false, featureAtStart: { kind: 'stop_sign', label: '通学路 一時停止・左折', description: '左後方の通学自転車に注意して慎重に左折。' } },
    { length: 440, turnDeltaDeg: 15, roadWidth: 5.2, lanes: 2, speedLimit: 30, category: 'school_zone', yellowCenterLine: false, hasSidewalk: false, featureAtStart: { kind: 'crosswalk', label: '高校前 横断歩道', description: '渡ろうとしている生徒がいたら確実に停止。' } },
    { length: 360, turnDeltaDeg: 0, roadWidth: 5.8, lanes: 2, speedLimit: 30, category: 'school_zone', yellowCenterLine: false, hasSidewalk: true, featureAtStart: { kind: 'parking_target', label: '高校正門付近 送迎降車ポイント', description: '左ウインカーを出して安全に左端へ幅寄せ停車。' } },
  ];

  return buildRouteFromBlueprints(
    'preset-commute-30m',
    '【標準モデル】自宅 → 子供の高校（約30分・10km）',
    'preset_commute',
    origin,
    '自宅（住宅街）',
    '県立高校 正門付近',
    blueprints,
    [
      { title: '区間1：自宅周辺の狭い住宅街', subtitle: '一時停止・すれ違い・飛び出し予測', startFrac: 0, endFrac: 0.22 },
      { title: '区間2：商店街（路駐＆自転車多発）', subtitle: '路駐回避・膨らむ自転車・横断歩道', startFrac: 0.22, endFrac: 0.48 },
      { title: '区間3：片側2車線 幹線道路＆右折', subtitle: '信号・車間距離・右折対向車待ち', startFrac: 0.48, endFrac: 0.78 },
      { title: '区間4：高校周辺・通学路ゾーン', subtitle: '30km/h規制・生徒飛び出し・左幅寄せ', startFrac: 0.78, endFrac: 1.0 },
    ],
    [
      { frac: 0.08, kind: 'crosswalk', label: '住宅街の横断歩道', description: '見通しの悪い路地先の横断歩道' },
      { frac: 0.34, kind: 'crosswalk', label: 'コンビニ前 横断歩道', description: '路駐車の陰からの歩行者飛び出しに注意' },
      { frac: 0.62, kind: 'crosswalk', label: '幹線道路 歩行者横断箇所', description: '信号連動の横断歩道' },
      { frac: 0.9, kind: 'stop_sign', label: '高校裏門手前 一時停止', description: '通学自転車の飛び出し多発ポイント' },
    ],
    202604,
  );
}

/**
 * Warm-up Drill 1 (inspired by City Car Driving Autodrome):
 * Narrow residential street passing & parked car / swerving cyclist avoidance.
 */
export function buildDrillNarrowRoute(): RouteData {
  const origin: GeoPoint = { lat: 35.661, lng: 139.548 };
  const blueprints: SegmentBlueprint[] = [
    { length: 240, turnDeltaDeg: 0, roadWidth: 5.0, lanes: 2, speedLimit: 30, category: 'residential', yellowCenterLine: false, hasSidewalk: false },
    { length: 260, turnDeltaDeg: 18, roadWidth: 4.8, lanes: 2, speedLimit: 30, category: 'residential', yellowCenterLine: false, hasSidewalk: false, featureAtStart: { kind: 'narrow_section', label: '狭路すれ違い練習エリア', description: '左端との車幅感覚を掴み、対向車が来たら減速して譲り合い。' } },
    { length: 280, turnDeltaDeg: -18, roadWidth: 6.4, lanes: 2, speedLimit: 30, category: 'shopping', yellowCenterLine: false, hasSidewalk: true, featureAtStart: { kind: 'crosswalk', label: '路駐＆自転車回避エリア', description: '右ウインカー→対向車確認→側方1.5m確保で通過。' } },
    { length: 240, turnDeltaDeg: 90, roadWidth: 5.0, lanes: 2, speedLimit: 30, category: 'residential', yellowCenterLine: false, hasSidewalk: false, featureAtStart: { kind: 'stop_sign', label: '一時停止・右折テスト', description: '完全停止1.5秒＋左右目視確認。' } },
    { length: 220, turnDeltaDeg: 0, roadWidth: 5.4, lanes: 2, speedLimit: 30, category: 'school_zone', yellowCenterLine: false, hasSidewalk: false, featureAtStart: { kind: 'crosswalk', label: '横断歩道 歩行者優先テスト', description: '待機している歩行者に譲って停止。' } },
  ];

  return buildRouteFromBlueprints(
    'drill-narrow-hazards',
    '【基礎ドリル①】狭路すれ違い・路駐・自転車回避（約4分）',
    'drill_narrow',
    origin,
    '基礎練習スタート',
    '基礎練習ゴール',
    blueprints,
    [
      { title: '全区間（基礎ドリル①）', subtitle: '車両感覚・すれ違い・路駐回避・一時停止を凝縮練習', startFrac: 0, endFrac: 1 },
    ],
    [],
    77123,
  );
}

/**
 * Warm-up Drill 2: High-school drop-off curb pull-over & slow-speed / reverse control.
 */
export function buildDrillPickupRoute(): RouteData {
  const origin: GeoPoint = { lat: 35.664, lng: 139.552 };
  const blueprints: SegmentBlueprint[] = [
    { length: 200, turnDeltaDeg: 0, roadWidth: 6.2, lanes: 2, speedLimit: 30, category: 'school_zone', yellowCenterLine: false, hasSidewalk: true },
    { length: 220, turnDeltaDeg: -90, roadWidth: 5.6, lanes: 2, speedLimit: 30, category: 'school_zone', yellowCenterLine: false, hasSidewalk: true, featureAtStart: { kind: 'turn_left', label: '左折巻き込み確認ポイント', description: '左ミラーと目視で自転車を確認して小回りに左折。' } },
    { length: 220, turnDeltaDeg: 0, roadWidth: 6.4, lanes: 2, speedLimit: 30, category: 'school_zone', yellowCenterLine: false, hasSidewalk: true, featureAtStart: { kind: 'parking_target', label: '送迎・左幅寄せ停車ゾーン', description: '左ウインカーを出して左縁石から50cm以内にゆっくり停車（Pまたはハザード）。' } },
    { length: 200, turnDeltaDeg: 0, roadWidth: 6.4, lanes: 2, speedLimit: 30, category: 'school_zone', yellowCenterLine: false, hasSidewalk: true, featureAtStart: { kind: 'crosswalk', label: '再発進＆横断歩道確認', description: '右ウインカーと右ミラーで後方確認して再発進。' } },
  ];

  return buildRouteFromBlueprints(
    'drill-school-pickup',
    '【基礎ドリル②】高校送迎・左折巻き込み＆幅寄せ停車（約3分）',
    'drill_pickup',
    origin,
    '学校手前スタート',
    '送迎完了ポイント',
    blueprints,
    [
      { title: '全区間（基礎ドリル②）', subtitle: '左折巻き込み・クリープ微調整・安全な左幅寄せ停車と再発進', startFrac: 0, endFrac: 1 },
    ],
    [],
    88451,
  );
}
