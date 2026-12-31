import * as THREE from 'three';
import {
  DEFAULT_SCENERY_SETTINGS,
  type RouteData,
  type RouteSample,
  type ScenerySettings,
  type TimeOfDay,
  type WeatherMode,
} from '../types/sim';
import { localXZToGeo } from '../services/geoProjection';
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

export class SceneryBuilder {
  public group = new THREE.Group();
  public rainPoints: THREE.Points | null = null;

  private rainPositions: Float32Array | null = null;
  private osmBuildingsGroup = new THREE.Group();
  private osmStructuresGroup = new THREE.Group();
  private terrainMesh: THREE.Mesh | null = null;
  private orthoTexture: THREE.CanvasTexture | null = null;
  private disposed = false;
  private hasDem = false;
  private hasOrtho = false;

  constructor(
    scene: THREE.Scene,
    route: RouteData,
    startS: number,
    endS: number,
    timeOfDay: TimeOfDay,
    weather: WeatherMode,
    scenery: ScenerySettings = DEFAULT_SCENERY_SETTINGS,
  ) {
    this.setupLightingAndSky(scene, timeOfDay, weather);
    this.group.add(this.osmBuildingsGroup, this.osmStructuresGroup);

    const active = route.samples.filter((s) => s.s >= startS - 140 && s.s <= endS + 180);
    const lightweight = scenery.preset === 'lightweight';

    this.buildTerrain(route, active, scenery);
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
   * PlateauTilesManager hides these automatically once PLATEAU 3D Tiles buildings load,
   * preventing duplicate geometry & Z-fighting while guaranteeing instant fallback.
   */
  public setOsmBuildingsVisible(visible: boolean): void {
    this.osmBuildingsGroup.visible = visible;
  }

  public getTerrainStatus(): TerrainStatusSnapshot {
    return { hasDem: this.hasDem, hasOrtho: this.hasOrtho };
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
  }

  private buildTerrain(
    route: RouteData,
    active: RouteSample[],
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

    const pad = 160;
    minX -= pad;
    maxX += pad;
    minZ -= pad;
    maxZ += pad;

    const spanX = Math.max(10, maxX - minX);
    const spanZ = Math.max(10, maxZ - minZ);
    const cols = scenery.preset === 'lightweight' ? 64 : 104;
    const rows = scenery.preset === 'lightweight' ? 64 : 104;

    // Subsample route for fast road-distance & fallback IDW elevation lookup
    const refPts: Array<{ x: number; z: number; y: number; halfW: number }> = [];
    for (let i = 0; i < active.length; i += 2) {
      const s = active[i];
      refPts.push({ x: s.x, z: s.z, y: s.y ?? 0, halfW: s.roadWidth * 0.5 });
    }
    const lastSmp = active[active.length - 1];
    refPts.push({ x: lastSmp.x, z: lastSmp.z, y: lastSmp.y ?? 0, halfW: lastSmp.roadWidth * 0.5 });

    const sampleRoadFallback = (vx: number, vz: number) => {
      let d0 = Infinity;
      let d1 = Infinity;
      let d2 = Infinity;
      let d3 = Infinity;
      let y0 = 0;
      let y1 = 0;
      let y2 = 0;
      let y3 = 0;
      let hw0 = 3.5;
      for (let k = 0; k < refPts.length; k++) {
        const p = refPts[k];
        const dx = vx - p.x;
        const dz = vz - p.z;
        const dSq = dx * dx + dz * dz;
        if (dSq < d0) {
          d3 = d2; y3 = y2;
          d2 = d1; y2 = y1;
          d1 = d0; y1 = y0;
          d0 = dSq; y0 = p.y; hw0 = p.halfW;
        } else if (dSq < d1) {
          d3 = d2; y3 = y2;
          d2 = d1; y2 = y1;
          d1 = dSq; y1 = p.y;
        } else if (dSq < d2) {
          d3 = d2; y3 = y2;
          d2 = dSq; y2 = p.y;
        } else if (dSq < d3) {
          d3 = dSq; y3 = p.y;
        }
      }
      const dist = Math.sqrt(d0);
      if (d0 < 36) return { y: y0 - 0.16, dist, roadY: y0, halfW: hw0 };
      const w0 = 1 / (d0 + 25);
      const w1 = d1 < Infinity ? 1 / (d1 + 25) : 0;
      const w2 = d2 < Infinity ? 1 / (d2 + 25) : 0;
      const w3 = d3 < Infinity ? 1 / (d3 + 25) : 0;
      const wSum = w0 + w1 + w2 + w3;
      const y = (y0 * w0 + y1 * w1 + y2 * w2 + y3 * w3) / wSum - 0.22;
      return { y, dist, roadY: y0, halfW: hw0 };
    };

    const vertCount = (cols + 1) * (rows + 1);
    const pos = new Float32Array(vertCount * 3);
    const uvs = new Float32Array(vertCount * 2);
    const roadLockData = new Float32Array(vertCount * 3); // [dist, roadY, halfW]
    const idxArr: number[] = [];

    for (let rz = 0; rz <= rows; rz++) {
      const vz = minZ + (rz / rows) * spanZ;
      for (let cx = 0; cx <= cols; cx++) {
        const vx = minX + (cx / cols) * spanX;
        const v = rz * (cols + 1) + cx;
        const fb = sampleRoadFallback(vx, vz);
        pos[v * 3] = vx;
        pos[v * 3 + 1] = fb.y;
        pos[v * 3 + 2] = vz;
        uvs[v * 2] = cx / cols;
        uvs[v * 2 + 1] = 1 - rz / rows;
        roadLockData[v * 3] = fb.dist;
        roadLockData[v * 3 + 1] = fb.roadY;
        roadLockData[v * 3 + 2] = fb.halfW;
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
      polygonOffsetFactor: 2,
      polygonOffsetUnits: 2,
    });
    this.terrainMesh = new THREE.Mesh(terrainGeo, terrainMat);
    this.group.add(this.terrainMesh);

    // Far-horizon base ground plane safely below lowest valley so valleys never clip
    const baseGround = new THREE.Mesh(
      new THREE.PlaneGeometry(5000, 5000),
      new THREE.MeshStandardMaterial({ color: 0x566651, roughness: 0.96 }),
    );
    baseGround.rotation.x = -Math.PI / 2;
    baseGround.position.set(mid.x, minY - 14.0, mid.z);
    this.group.add(baseGround);

    // Asynchronously upgrade real OSM routes with 2D GSI DEM 5m/10m relief + draped aerial imagery
    // Works seamlessly on steep Yokohama hills as well as flat coastal plains!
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
        terrainGeo,
        terrainMat,
        roadLockData,
        vertCount,
        geoBounds,
      );
    }
  }

  private async upgradeTerrainWithGsiAsync(
    route: RouteData,
    terrainGeo: THREE.BufferGeometry,
    terrainMat: THREE.MeshStandardMaterial,
    roadLockData: Float32Array,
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

    // 1. Apply 2D GSI DEM 5m/10m elevation with smooth corridor lock along the driven road
    if (demSampler) {
      const originDem =
        demSampler.sampleElevation(route.origin.lat, route.origin.lng) ??
        route.originElevationMeters ??
        0;
      const arr = posAttr.array as Float32Array;
      for (let v = 0; v < vertCount; v++) {
        const vx = arr[v * 3];
        const vz = arr[v * 3 + 2];
        const dist = roadLockData[v * 3];
        const roadY = roadLockData[v * 3 + 1];
        const halfW = roadLockData[v * 3 + 2];
        const innerLock = halfW + 3.6;
        const outerBlend = halfW + 17.0;

        if (dist <= innerLock) {
          arr[v * 3 + 1] = roadY - 0.14;
          continue;
        }
        const geo = localXZToGeo(vx, vz, route.origin);
        const demH = demSampler.sampleElevation(geo.lat, geo.lng);
        if (demH === null) continue;
        const localDemY = demH - originDem;

        if (dist < outerBlend) {
          const t = (dist - innerLock) / (outerBlend - innerLock);
          const smoothT = t * t * (3 - 2 * t);
          arr[v * 3 + 1] = (roadY - 0.14) * (1 - smoothT) + localDemY * smoothT;
        } else {
          arr[v * 3 + 1] = localDemY;
        }
      }
      posAttr.needsUpdate = true;
      terrainGeo.computeVertexNormals();
      this.hasDem = true;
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

    const batchedGroup = buildDetailedBuildingsGroup(filtered, timeOfDay, lightweight);
    this.osmBuildingsGroup.add(batchedGroup);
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
