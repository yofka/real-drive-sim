import * as THREE from 'three';
import {
  DEFAULT_SCENERY_SETTINGS,
  type BuildingFootprint,
  type RouteData,
  type RouteFeature,
  type RouteSample,
  type ScenerySettings,
  type TimeOfDay,
  type WeatherMode,
} from '../types/sim';
import { localXZToGeo, rightFromHeading } from '../services/geoProjection';
import {
  fetchGsiDemSampler,
  fetchGsiOrthoComposite,
  latLngToMercatorNorm,
} from '../services/terrainTileService';
import { buildDetailedBuildingsGroup } from './OsmBuildingMeshFactory';
import { buildOsmStructuresAndLandGroup } from './OsmStructureBuilder';

export interface TerrainStatusSnapshot {
  hasDem: boolean;
  hasOrtho: boolean;
}

interface RoadSegment2D {
  ax: number;
  az: number;
  ay: number;
  bx: number;
  bz: number;
  by: number;
  halfW: number;
  hasSidewalk: boolean;
  sampleIdx: number;
}

interface NearestRoadInfo {
  dist: number;
  roadY: number;
  minLockedY: number;
  halfW: number;
  hasSidewalk: boolean;
  sampleIdx: number;
  inCorridor: boolean;
}

/**
 * Pure helper exported for unit testing: compute exact distance & elevation relationship
 * from a terrain vertex (vx, vz) to all nearby road segments (and optional intersection
 * cross-street arms) using a cell-diagonal-aware lock radius so NO terrain triangle can
 * ever span across the road surface above the asphalt.
 */
export function evaluateTerrainVertexRoadLock(
  vx: number,
  vz: number,
  segments: readonly RoadSegment2D[],
  cellDiag: number,
): NearestRoadInfo {
  let bestDistSq = Infinity;
  let bestRoadY = 0;
  let bestHalfW = 3.5;
  let bestHasSidewalk = false;
  let bestSampleIdx = 0;
  let minLockedY = Infinity;
  let inCorridor = false;

  const extraMargin = Math.max(4.5, cellDiag * 0.9);

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const abx = seg.bx - seg.ax;
    const abz = seg.bz - seg.az;
    const lenSq = abx * abx + abz * abz;
    const t =
      lenSq > 1e-6
        ? Math.max(0, Math.min(1, ((vx - seg.ax) * abx + (vz - seg.az) * abz) / lenSq))
        : 0;
    const px = seg.ax + abx * t;
    const pz = seg.az + abz * t;
    const dx = vx - px;
    const dz = vz - pz;
    const dSq = dx * dx + dz * dz;
    const py = seg.ay + (seg.by - seg.ay) * t;

    const lockR = seg.halfW + (seg.hasSidewalk ? 2.4 : 1.1) + extraMargin;
    if (dSq <= lockR * lockR) {
      inCorridor = true;
      if (py < minLockedY) minLockedY = py;
    }

    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestRoadY = py;
      bestHalfW = seg.halfW;
      bestHasSidewalk = seg.hasSidewalk;
      bestSampleIdx = seg.sampleIdx;
    }
  }

  return {
    dist: Math.sqrt(bestDistSq),
    roadY: bestRoadY,
    minLockedY: inCorridor ? minLockedY : bestRoadY,
    halfW: bestHalfW,
    hasSidewalk: bestHasSidewalk,
    sampleIdx: bestSampleIdx,
    inCorridor,
  };
}

/**
 * Compute safe terrain vertex Y given road lock info and optional relative DEM relief
 * (`demH - roadDemH`), guaranteeing the terrain stays strictly below road/sidewalk decks
 * inside the corridor and transitions smoothly outward without bulging over the curb.
 */
export function computeSafeTerrainY(
  lock: NearestRoadInfo,
  cellDiag: number,
  relativeDemRelief?: number | null,
): number {
  const ROAD_UNDER_CLEARANCE = 0.45;
  if (lock.inCorridor) {
    return lock.minLockedY - ROAD_UNDER_CLEARANCE;
  }

  const extraMargin = Math.max(4.5, cellDiag * 0.9);
  const innerLock = lock.halfW + (lock.hasSidewalk ? 2.4 : 1.1) + extraMargin;
  const distBeyond = Math.max(0, lock.dist - innerLock);
  // Tight transition band so terraced hillsides & retaining walls (e.g. Yokohama Mitsuzawa)
  // climb promptly to real GSI DEM elevation right under hillside buildings!
  const outerBlend = Math.max(12, cellDiag * 1.1);

  if (relativeDemRelief === undefined || relativeDemRelief === null || !Number.isFinite(relativeDemRelief)) {
    return lock.roadY - ROAD_UNDER_CLEARANCE;
  }

  // Allow up to ~61° retaining-wall slopes away from the road corridor while blocking vertical LiDAR spikes
  const maxRise = distBeyond * 1.8;
  const maxDrop = distBeyond * 1.8 + 6.0;
  const clampedRelief = Math.max(-maxDrop, Math.min(maxRise, relativeDemRelief));

  const t = Math.max(0, Math.min(1, distBeyond / outerBlend));
  const smoothT = t * t * (3 - 2 * t);
  const baseY = lock.roadY - ROAD_UNDER_CLEARANCE;
  const targetY = lock.roadY + clampedRelief - 0.15;
  return baseY * (1 - smoothT) + targetY * smoothT;
}

interface TerrainGridMeta {
  minX: number;
  minZ: number;
  spanX: number;
  spanZ: number;
  cols: number;
  rows: number;
}

export class SceneryBuilder {
  public group = new THREE.Group();
  public rainPoints: THREE.Points | null = null;

  private rainPositions: Float32Array | null = null;
  private osmBuildingsGroup = new THREE.Group();
  private osmStructuresGroup = new THREE.Group();
  private terrainMesh: THREE.Mesh | null = null;
  private terrainGridMeta: TerrainGridMeta | null = null;
  private orthoTexture: THREE.CanvasTexture | null = null;
  private disposed = false;
  private hasDem = false;
  private hasOrtho = false;
  private terrainUpgradeSettled = false;
  private activeBuildings: BuildingFootprint[] = [];
  private activeTimeOfDay: TimeOfDay = 'day';
  private activeLightweight = false;
  private onTerrainUpgraded?: () => void;

  constructor(
    scene: THREE.Scene,
    route: RouteData,
    startS: number,
    endS: number,
    timeOfDay: TimeOfDay,
    weather: WeatherMode,
    scenery: ScenerySettings = DEFAULT_SCENERY_SETTINGS,
    onTerrainUpgraded?: () => void,
  ) {
    this.onTerrainUpgraded = onTerrainUpgraded;
    this.terrainUpgradeSettled = !(scenery.enableDemTerrain && route.source === 'osm');
    this.setupLightingAndSky(scene, timeOfDay, weather);
    this.group.add(this.osmBuildingsGroup, this.osmStructuresGroup);

    const active = route.samples.filter((s) => s.s >= startS - 140 && s.s <= endS + 180);
    const activeFeatures = route.features.filter((f) => f.s >= startS - 120 && f.s <= endS + 180);
    const lightweight = scenery.preset === 'lightweight';

    this.buildTerrain(route, active, activeFeatures, scenery);
    this.buildBuildings(route, active, timeOfDay, lightweight);

    if (!lightweight) {
      const structuresGroup = buildOsmStructuresAndLandGroup(
        route.osmStructures,
        route.osmLandAreas,
        route.osmTrees,
        active,
        scenery.enableDemTerrain && route.source === 'osm',
      );
      this.osmStructuresGroup.add(structuresGroup);
    }

    if (weather === 'rain') {
      this.buildRainSystem();
    }
  }

  /**
   * Toggle OSM / procedural roadside buildings visibility.
   * PlateauTilesManager hides these automatically once nearby PLATEAU 3D Tiles buildings load,
   * preventing duplicate geometry & Z-fighting while guaranteeing instant fallback.
   */
  public setOsmBuildingsVisible(visible: boolean): void {
    this.osmBuildingsGroup.visible = visible;
  }

  public getTerrainStatus(): TerrainStatusSnapshot {
    return { hasDem: this.hasDem, hasOrtho: this.hasOrtho };
  }

  public isTerrainReady(): boolean {
    return this.terrainUpgradeSettled;
  }

  public getOsmBuildingsGroup(): THREE.Group {
    return this.osmBuildingsGroup;
  }

  public getOsmStructuresGroup(): THREE.Group {
    return this.osmStructuresGroup;
  }

  /**
   * Evaluate the exact barycentric triangle height of the current 3D terrain mesh at world (x, z).
   * Used by both PlateauTilesManager (flat-roadside check) and SceneIntegrityAuditor.
   */
  public sampleTerrainHeightAt(x: number, z: number): number | null {
    if (!this.terrainMesh || !this.terrainGridMeta) return null;
    const { minX, minZ, spanX, spanZ, cols, rows } = this.terrainGridMeta;
    const u = ((x - minX) / spanX) * cols;
    const v = ((z - minZ) / spanZ) * rows;
    if (u < 0 || u > cols || v < 0 || v > rows) return null;

    const cx = Math.min(cols - 1, Math.floor(u));
    const rz = Math.min(rows - 1, Math.floor(v));
    const fx = u - cx;
    const fz = v - rz;

    const pos = this.terrainMesh.geometry.getAttribute('position') as THREE.BufferAttribute;
    const stride = cols + 1;
    const a = rz * stride + cx;
    const b = a + 1;
    const c = a + stride;
    const d = c + 1;

    const ya = pos.getY(a);
    const yb = pos.getY(b);
    const yc = pos.getY(c);
    const yd = pos.getY(d);

    // Matches index triangulation: (a, c, b) for fx + fz <= 1, (b, c, d) for fx + fz > 1
    if (fx + fz <= 1) {
      return ya + fx * (yb - ya) + fz * (yc - ya);
    }
    return yd + (1 - fx) * (yc - yd) + (1 - fz) * (yb - yd);
  }

  private setupLightingAndSky(
    scene: THREE.Scene,
    timeOfDay: TimeOfDay,
    weather: WeatherMode,
  ): void {
    let skyHex = 0x9ec5e8;
    let fogHex = 0xc5d8ea;
    let sunColor = 0xfff8eb;
    let sunIntensity = 1.6;
    let hemiIntensity = 0.85;
    const sunPos = new THREE.Vector3(80, 120, 60);

    if (timeOfDay === 'morning') {
      skyHex = 0xb5d6f0;
      fogHex = 0xd6e6f5;
      sunColor = 0xffeed6;
      sunIntensity = 1.45;
      sunPos.set(120, 65, 50);
    } else if (timeOfDay === 'dusk') {
      skyHex = 0xd98a5b;
      fogHex = 0xb87659;
      sunColor = 0xff9b54;
      sunIntensity = 1.05;
      hemiIntensity = 0.5;
      sunPos.set(-140, 28, -40);
    } else if (timeOfDay === 'night') {
      skyHex = 0x0b1322;
      fogHex = 0x0f1829;
      sunColor = 0x64748b;
      sunIntensity = 0.28;
      hemiIntensity = 0.28;
      sunPos.set(40, 90, 40);
    }

    if (weather === 'cloudy') {
      skyHex = timeOfDay === 'night' ? 0x0b1322 : 0x9aa8b8;
      fogHex = timeOfDay === 'night' ? 0x0f1829 : 0xb2becb;
      sunIntensity *= 0.65;
    } else if (weather === 'rain') {
      skyHex = timeOfDay === 'night' ? 0x09101c : 0x6b7c8e;
      fogHex = timeOfDay === 'night' ? 0x0d1524 : 0x7e8f9f;
      sunIntensity *= 0.45;
    }

    scene.background = new THREE.Color(skyHex);
    const fogFar = weather === 'rain' ? 165 : timeOfDay === 'night' ? 155 : 420;
    scene.fog = new THREE.Fog(fogHex, 30, fogFar);

    const hemi = new THREE.HemisphereLight(skyHex, 0x3b444f, hemiIntensity);
    scene.add(hemi);

    const sun = new THREE.DirectionalLight(sunColor, sunIntensity);
    sun.position.copy(sunPos);
    scene.add(sun);

    // Subtle opposite-azimuth sky bounce light so shaded building facades keep crisp 3D depth
    if (timeOfDay !== 'night') {
      const fill = new THREE.DirectionalLight(0xdbeafe, sunIntensity * 0.28);
      fill.position.set(-sunPos.x * 0.85, Math.max(45, sunPos.y * 0.6), -sunPos.z * 0.85);
      scene.add(fill);
    }
  }

  private buildTerrain(
    route: RouteData,
    active: RouteSample[],
    activeFeatures: RouteFeature[],
    scenery: ScenerySettings,
  ): void {
    if (active.length < 2) return;
    const mid = active[Math.floor(active.length / 2)] ?? route.samples[0];

    let minY = Infinity;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const s of active) {
      if ((s.y ?? 0) < minY) minY = s.y ?? 0;
      if (s.x < minX) minX = s.x;
      if (s.x > maxX) maxX = s.x;
      if (s.z < minZ) minZ = s.z;
      if (s.z > maxZ) maxZ = s.z;
    }
    if (!Number.isFinite(minY)) minY = 0;

    const pad = 145;
    minX -= pad;
    maxX += pad;
    minZ -= pad;
    maxZ += pad;

    const spanX = Math.max(10, maxX - minX);
    const spanZ = Math.max(10, maxZ - minZ);

    // Target ~8m cell resolution (capped at 210x210 = ~44k verts, 1 single draw call)
    const maxCells = scenery.preset === 'lightweight' ? 72 : 210;
    const minCells = scenery.preset === 'lightweight' ? 56 : 112;
    const cols = Math.max(minCells, Math.min(maxCells, Math.ceil(spanX / 8)));
    const rows = Math.max(minCells, Math.min(maxCells, Math.ceil(spanZ / 8)));
    const cellDiag = Math.hypot(spanX / cols, spanZ / rows);

    // Build exact road segments (main route + intersection cross-street arms)
    const segments: RoadSegment2D[] = [];
    for (let i = 0; i < active.length - 1; i++) {
      const a = active[i];
      const b = active[i + 1];
      segments.push({
        ax: a.x,
        az: a.z,
        ay: a.y ?? 0,
        bx: b.x,
        bz: b.z,
        by: b.y ?? 0,
        halfW: Math.max(a.roadWidth, b.roadWidth) * 0.5,
        hasSidewalk: a.hasSidewalk || b.hasSidewalk,
        sampleIdx: i,
      });
    }

    // Also carve corridor clearance for 3D intersecting cross-roads built by RoadBuilder
    for (const f of activeFeatures) {
      if (
        f.kind !== 'stop_sign' &&
        f.kind !== 'traffic_signal' &&
        f.kind !== 'turn_left' &&
        f.kind !== 'turn_right'
      ) {
        continue;
      }
      let nearestIdx = 0;
      let bestS = Infinity;
      for (let i = 0; i < active.length; i++) {
        const ds = Math.abs(active[i].s - f.s);
        if (ds < bestS) {
          bestS = ds;
          nearestIdx = i;
        }
      }
      const smp = active[nearestIdx];
      const { rx, rz } = rightFromHeading(f.heading);
      const crossHalfLen = 36;
      const crossHalfW = Math.max(3.5, Math.min(6.0, smp.roadWidth * 0.45));
      const fy = smp.y ?? 0;
      segments.push({
        ax: f.x - rx * crossHalfLen,
        az: f.z - rz * crossHalfLen,
        ay: fy,
        bx: f.x + rx * crossHalfLen,
        bz: f.z + rz * crossHalfLen,
        by: fy,
        halfW: crossHalfW,
        hasSidewalk: true,
        sampleIdx: nearestIdx,
      });
    }

    // Also carve corridor clearance for surrounding real OSM roads (opposite dual-carriageway & cross streets)
    if (route.surroundingRoads && route.surroundingRoads.length > 0) {
      for (const way of route.surroundingRoads) {
        const pts = way.points;
        const halfW = way.roadWidth * 0.5;
        for (let i = 0; i < pts.length - 1; i++) {
          const a = pts[i];
          const b = pts[i + 1];
          if (
            Math.max(a.x, b.x) < minX ||
            Math.min(a.x, b.x) > maxX ||
            Math.max(a.z, b.z) < minZ ||
            Math.min(a.z, b.z) > maxZ
          ) {
            continue;
          }
          // Find nearest active sample index for relative DEM elevation reference
          const mx = (a.x + b.x) * 0.5;
          const mz = (a.z + b.z) * 0.5;
          let nearestIdx = 0;
          let bestDistSq = Infinity;
          for (let si = 0; si < active.length; si += 2) {
            const s = active[si];
            const dSq = (s.x - mx) * (s.x - mx) + (s.z - mz) * (s.z - mz);
            if (dSq < bestDistSq) {
              bestDistSq = dSq;
              nearestIdx = si;
            }
          }
          segments.push({
            ax: a.x,
            az: a.z,
            ay: a.y,
            bx: b.x,
            bz: b.z,
            by: b.y,
            halfW,
            hasSidewalk: way.hasSidewalk,
            sampleIdx: nearestIdx,
          });
        }
      }
    }

    // Spatial hash bucket for O(1) fast nearest-segment lookup across 44k terrain vertices
    const bucketSize = 60;
    const spatialBuckets = new Map<string, RoadSegment2D[]>();
    const bKey = (bx: number, bz: number) => `${bx},${bz}`;
    for (const seg of segments) {
      const sMinX = Math.floor((Math.min(seg.ax, seg.bx) - 45) / bucketSize);
      const sMaxX = Math.floor((Math.max(seg.ax, seg.bx) + 45) / bucketSize);
      const sMinZ = Math.floor((Math.min(seg.az, seg.bz) - 45) / bucketSize);
      const sMaxZ = Math.floor((Math.max(seg.az, seg.bz) + 45) / bucketSize);
      for (let bz = sMinZ; bz <= sMaxZ; bz++) {
        for (let bx = sMinX; bx <= sMaxX; bx++) {
          const k = bKey(bx, bz);
          let arr = spatialBuckets.get(k);
          if (!arr) {
            arr = [];
            spatialBuckets.set(k, arr);
          }
          arr.push(seg);
        }
      }
    }

    // Coarse fallback stations for vertices far outside the 45m spatial bucket band
    const farStations: Array<{ x: number; z: number; y: number; halfW: number; sampleIdx: number }> = [];
    for (let i = 0; i < active.length; i += 4) {
      const s = active[i];
      farStations.push({ x: s.x, z: s.z, y: s.y ?? 0, halfW: s.roadWidth * 0.5, sampleIdx: i });
    }
    const lastActive = active[active.length - 1];
    farStations.push({
      x: lastActive.x,
      z: lastActive.z,
      y: lastActive.y ?? 0,
      halfW: lastActive.roadWidth * 0.5,
      sampleIdx: active.length - 1,
    });

    const queryRoadLock = (vx: number, vz: number): NearestRoadInfo => {
      const bx = Math.floor(vx / bucketSize);
      const bz = Math.floor(vz / bucketSize);
      const localSegs = spatialBuckets.get(bKey(bx, bz));
      if (localSegs && localSegs.length > 0) {
        return evaluateTerrainVertexRoadLock(vx, vz, localSegs, cellDiag);
      }
      // Vertex is > 45m away from any road segment -> smooth IDW over coarse stations
      let d0 = Infinity;
      let d1 = Infinity;
      let d2 = Infinity;
      let y0 = 0;
      let y1 = 0;
      let y2 = 0;
      let hw0 = 3.5;
      let idx0 = 0;
      for (let k = 0; k < farStations.length; k++) {
        const p = farStations[k];
        const dx = vx - p.x;
        const dz = vz - p.z;
        const dSq = dx * dx + dz * dz;
        if (dSq < d0) {
          d2 = d1; y2 = y1;
          d1 = d0; y1 = y0;
          d0 = dSq; y0 = p.y; hw0 = p.halfW; idx0 = p.sampleIdx;
        } else if (dSq < d1) {
          d2 = d1; y2 = y1;
          d1 = dSq; y1 = p.y;
        } else if (dSq < d2) {
          d2 = dSq; y2 = p.y;
        }
      }
      const w0 = 1 / (d0 + 25);
      const w1 = d1 < Infinity ? 1 / (d1 + 25) : 0;
      const w2 = d2 < Infinity ? 1 / (d2 + 25) : 0;
      const blendedY = (y0 * w0 + y1 * w1 + y2 * w2) / (w0 + w1 + w2);
      return {
        dist: Math.sqrt(d0),
        roadY: blendedY,
        minLockedY: blendedY,
        halfW: hw0,
        hasSidewalk: false,
        sampleIdx: idx0,
        inCorridor: false,
      };
    };

    const vertCount = (cols + 1) * (rows + 1);
    const pos = new Float32Array(vertCount * 3);
    const uvs = new Float32Array(vertCount * 2);
    const lockInfos: NearestRoadInfo[] = new Array(vertCount);
    const idxArr: number[] = [];

    for (let rz = 0; rz <= rows; rz++) {
      const vz = minZ + (rz / rows) * spanZ;
      for (let cx = 0; cx <= cols; cx++) {
        const vx = minX + (cx / cols) * spanX;
        const v = rz * (cols + 1) + cx;
        const lock = queryRoadLock(vx, vz);
        lockInfos[v] = lock;
        pos[v * 3] = vx;
        pos[v * 3 + 1] = computeSafeTerrainY(lock, cellDiag, null);
        pos[v * 3 + 2] = vz;
        uvs[v * 2] = cx / cols;
        uvs[v * 2 + 1] = 1 - rz / rows;
      }
    }
    for (let rz = 0; rz < rows; rz++) {
      for (let cx = 0; cx < cols; cx++) {
        const a = rz * (cols + 1) + cx;
        const b = a + 1;
        const c = a + (cols + 1);
        const d = c + 1;
        idxArr.push(a, c, b, b, c, d);
      }
    }

    const terrainGeo = new THREE.BufferGeometry();
    terrainGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    terrainGeo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    terrainGeo.setIndex(idxArr);
    terrainGeo.computeVertexNormals();

    const terrainMat = new THREE.MeshStandardMaterial({
      color: 0x62735c,
      roughness: 0.96,
      polygonOffset: true,
      polygonOffsetFactor: 4,
      polygonOffsetUnits: 4,
    });
    this.terrainMesh = new THREE.Mesh(terrainGeo, terrainMat);
    this.terrainGridMeta = { minX, minZ, spanX, spanZ, cols, rows };
    this.group.add(this.terrainMesh);

    // Far-horizon base ground plane safely below lowest valley so valleys never clip
    const baseGround = new THREE.Mesh(
      new THREE.PlaneGeometry(5000, 5000),
      new THREE.MeshStandardMaterial({ color: 0x566651, roughness: 0.96 }),
    );
    baseGround.rotation.x = -Math.PI / 2;
    baseGround.position.set(mid.x, minY - 14.0, mid.z);
    this.group.add(baseGround);

    // Asynchronously upgrade real OSM routes with 2D GSI DEM 5m/10m relative relief + draped aerial imagery
    if (scenery.enableDemTerrain && scenery.preset !== 'lightweight' && route.source === 'osm') {
      const geoNW = localXZToGeo(minX, minZ, route.origin);
      const geoSE = localXZToGeo(maxX, maxZ, route.origin);
      const geoBounds = {
        minLat: Math.min(geoNW.lat, geoSE.lat),
        maxLat: Math.max(geoNW.lat, geoSE.lat),
        minLng: Math.min(geoNW.lng, geoSE.lng),
        maxLng: Math.max(geoNW.lng, geoSE.lng),
      };
      void this.upgradeTerrainWithGsiAsync(
        route,
        active,
        terrainGeo,
        terrainMat,
        lockInfos,
        cellDiag,
        vertCount,
        geoBounds,
      );
    }
  }

  private async upgradeTerrainWithGsiAsync(
    route: RouteData,
    active: RouteSample[],
    terrainGeo: THREE.BufferGeometry,
    terrainMat: THREE.MeshStandardMaterial,
    lockInfos: NearestRoadInfo[],
    cellDiag: number,
    vertCount: number,
    geoBounds: { minLat: number; maxLat: number; minLng: number; maxLng: number },
  ): Promise<void> {
    const [demSampler, ortho] = await Promise.all([
      fetchGsiDemSampler(geoBounds).catch(() => null),
      fetchGsiOrthoComposite(geoBounds).catch(() => null),
    ]);
    if (this.disposed) {
      ortho?.texture.dispose();
      return;
    }

    const posAttr = terrainGeo.getAttribute('position') as THREE.BufferAttribute;
    const uvAttr = terrainGeo.getAttribute('uv') as THREE.BufferAttribute;

    // 1. Apply 2D GSI DEM as RELATIVE roadside relief (demH - nearestRoadDemH) so datum drift
    //    between road elevation and GSI 5m LiDAR can NEVER lift terrain over the road!
    if (demSampler) {
      const sampleDemH = new Float64Array(active.length);
      for (let i = 0; i < active.length; i++) {
        const h = demSampler.sampleElevation(active[i].lat, active[i].lng);
        sampleDemH[i] = h !== null ? h : Number.NaN;
      }

      const arr = posAttr.array as Float32Array;
      for (let v = 0; v < vertCount; v++) {
        const lock = lockInfos[v];
        if (lock.inCorridor) {
          arr[v * 3 + 1] = computeSafeTerrainY(lock, cellDiag, null);
          continue;
        }
        const roadDem = sampleDemH[lock.sampleIdx];
        if (!Number.isFinite(roadDem)) continue;

        const geo = localXZToGeo(arr[v * 3], arr[v * 3 + 2], route.origin);
        const demH = demSampler.sampleElevation(geo.lat, geo.lng);
        if (demH === null) continue;

        const relativeRelief = demH - roadDem;
        arr[v * 3 + 1] = computeSafeTerrainY(lock, cellDiag, relativeRelief);
      }
      posAttr.needsUpdate = true;
      terrainGeo.computeVertexNormals();
      this.hasDem = true;
      this.regroundOsmBuildingsToTerrain();
    }

    // 2. Drape GSI Seamless Aerial Photo onto the 3D terrain mesh via exact Web Mercator UVs
    if (ortho) {
      const posArr = posAttr.array as Float32Array;
      const uvArr = uvAttr.array as Float32Array;
      const spanMx = Math.max(1e-9, ortho.maxMx - ortho.minMx);
      const spanMy = Math.max(1e-9, ortho.maxMy - ortho.minMy);

      for (let v = 0; v < vertCount; v++) {
        const geo = localXZToGeo(posArr[v * 3], posArr[v * 3 + 2], route.origin);
        const { mx, my } = latLngToMercatorNorm(geo.lat, geo.lng);
        uvArr[v * 2] = Math.max(0, Math.min(1, (mx - ortho.minMx) / spanMx));
        uvArr[v * 2 + 1] = Math.max(0, Math.min(1, 1 - (my - ortho.minMy) / spanMy));
      }
      uvAttr.needsUpdate = true;

      this.orthoTexture = ortho.texture;
      terrainMat.map = ortho.texture;
      terrainMat.color.setHex(0xffffff);
      terrainMat.needsUpdate = true;
      this.hasOrtho = true;
    }

    this.terrainUpgradeSettled = true;
    this.onTerrainUpgraded?.();
  }

  private buildBuildings(
    route: RouteData,
    active: RouteSample[],
    timeOfDay: TimeOfDay,
    lightweight: boolean,
  ): void {
    if (active.length === 0) return;

    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const s of active) {
      if (s.x < minX) minX = s.x;
      if (s.x > maxX) maxX = s.x;
      if (s.z < minZ) minZ = s.z;
      if (s.z > maxZ) maxZ = s.z;
    }

    const filtered = route.buildings.filter(
      (b) =>
        b.x >= minX - 105 &&
        b.x <= maxX + 105 &&
        b.z >= minZ - 105 &&
        b.z <= maxZ + 105,
    );

    this.activeBuildings = filtered;
    this.activeTimeOfDay = timeOfDay;
    this.activeLightweight = lightweight;
    const batchedGroup = buildDetailedBuildingsGroup(filtered, timeOfDay, lightweight);
    this.osmBuildingsGroup.add(batchedGroup);
  }

  private regroundOsmBuildingsToTerrain(): void {
    if (this.activeBuildings.length === 0 || !this.terrainMesh) return;
    const grounded = this.activeBuildings.map((b) => {
      const samplePts: Array<{ x: number; z: number }> = [{ x: b.x, z: b.z }];
      if (b.polygon && b.polygon.length >= 3) {
        for (const p of b.polygon) {
          samplePts.push({ x: b.x + p.x, z: b.z + p.z });
        }
      } else {
        const hw = b.width * 0.5;
        const hd = b.depth * 0.5;
        samplePts.push(
          { x: b.x - hw, z: b.z - hd },
          { x: b.x + hw, z: b.z - hd },
          { x: b.x + hw, z: b.z + hd },
          { x: b.x - hw, z: b.z + hd },
        );
      }
      let minTy = Infinity;
      for (const pt of samplePts) {
        const ty = this.sampleTerrainHeightAt(pt.x, pt.z);
        if (ty !== null && ty < minTy) minTy = ty;
      }
      return Number.isFinite(minTy) ? { ...b, y: minTy } : b;
    });

    // Dispose old fallback meshes before replacing with DEM-grounded meshes
    this.osmBuildingsGroup.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        obj.geometry?.dispose();
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) {
          if (m && 'dispose' in m) m.dispose();
        }
      }
    });
    this.osmBuildingsGroup.clear();
    this.osmBuildingsGroup.add(
      buildDetailedBuildingsGroup(grounded, this.activeTimeOfDay, this.activeLightweight),
    );
  }

  private buildRainSystem(): void {
    const count = 900;
    const positions = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      positions[i * 3] = (Math.random() - 0.5) * 44;
      positions[i * 3 + 1] = Math.random() * 18;
      positions[i * 3 + 2] = (Math.random() - 0.5) * 44;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const mat = new THREE.PointsMaterial({
      color: 0xcbd5e1,
      size: 0.14,
      transparent: true,
      opacity: 0.65,
    });
    this.rainPositions = positions;
    this.rainPoints = new THREE.Points(geo, mat);
    this.group.add(this.rainPoints);
  }

  public updateRain(dt: number, centerX: number, centerZ: number, centerY = 0): void {
    if (!this.rainPoints || !this.rainPositions) return;
    this.rainPoints.position.set(centerX, centerY, centerZ);
    for (let i = 0; i < this.rainPositions.length; i += 3) {
      this.rainPositions[i + 1] -= 18 * dt;
      if (this.rainPositions[i + 1] < -2) {
        this.rainPositions[i + 1] = 18;
      }
    }
    this.rainPoints.geometry.attributes.position.needsUpdate = true;
  }

  public dispose(): void {
    this.disposed = true;
    if (this.orthoTexture) {
      this.orthoTexture.dispose();
      this.orthoTexture = null;
    }
    this.group.traverse((obj) => {
      if (obj instanceof THREE.Mesh || obj instanceof THREE.Points) {
        obj.geometry?.dispose();
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) {
          if (m && 'dispose' in m) {
            m.dispose();
          }
        }
      }
    });
  }
}
