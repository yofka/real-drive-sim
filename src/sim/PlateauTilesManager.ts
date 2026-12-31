import * as THREE from 'three';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { TilesRenderer } from '3d-tiles-renderer/three';
import { GLTFExtensionsPlugin } from '3d-tiles-renderer/three/plugins';
import type {
  PlateauDatasetRef,
  RouteData,
  ScenerySettings,
  TimeOfDay,
} from '../types/sim';
import { computeEcefToLocalEusMatrixElements } from '../services/geoProjection';
import { estimateJapanGeoidHeight } from '../services/japanGeoid';
import {
  resolvePlateauDatasetsForRoute,
  selectPlateauDatasetsForSettings,
} from '../services/plateauService';

/**
 * Layer 1 is rendered by the main forward camera but skipped by the 3 rear-view mirror
 * cameras in CockpitAndMirrors, cutting mirror GPU cost by 30-40% on detailed frn/veg tiles.
 */
export const DETAIL_ONLY_LAYER = 1;

const DRACO_DECODER_CDN = 'https://www.gstatic.com/draco/versioned/decoders/1.5.7/';

export interface PlateauStatusSnapshot {
  enabled: boolean;
  state: 'idle' | 'loading' | 'active' | 'unavailable';
  activeBuildingTiles: number;
  activeExtraTiles: number;
  muniCodes: string[];
  autoHeightCorrection: number;
  manualHeightOffset: number;
}

interface ManagedTileset {
  ref: PlateauDatasetRef;
  renderer: TilesRenderer;
  isDetailOnly: boolean;
}

/**
 * Streams official Project PLATEAU 3D Tiles (bldg, brid, frn, veg) directly into the
 * Three.js driving simulator world, aligned to real-drive-sim's local EUS coordinate frame.
 */
export class PlateauTilesManager {
  public readonly group = new THREE.Group();

  private readonly route: RouteData;
  private readonly settings: ScenerySettings;
  private readonly timeOfDay: TimeOfDay;
  private readonly onBuildingsVisibleChange?: (visible: boolean) => void;

  private readonly transformGroup = new THREE.Group();
  private readonly tilesets: ManagedTileset[] = [];
  private dracoLoader: DRACOLoader | null = null;
  private disposed = false;

  private camera: THREE.Camera | null = null;
  private webglRenderer: THREE.WebGLRenderer | null = null;
  private initialized = false;
  private buildingsVisibleNotified = false;
  private hasNearbyBuildingTile = false;
  private autoHeightCorrection = 0;
  private bestCalibrationDistSq = Infinity;
  private calibrationAttempts = 0;
  private manualHeightOffset: number;
  private state: PlateauStatusSnapshot['state'] = 'idle';
  private muniCodes: string[] = [];

  constructor(
    route: RouteData,
    settings: ScenerySettings,
    timeOfDay: TimeOfDay,
    onBuildingsVisibleChange?: (visible: boolean) => void,
  ) {
    this.route = route;
    this.settings = settings;
    this.timeOfDay = timeOfDay;
    this.manualHeightOffset = settings.plateauHeightOffset ?? 0;
    this.onBuildingsVisibleChange = onBuildingsVisibleChange;

    this.transformGroup.matrixAutoUpdate = false;
    this.updateTransformMatrix();
    this.group.add(this.transformGroup);
  }

  /**
   * Begin streaming PLATEAU tilesets if enabled and route is a real-world OSM route.
   * Synthetic preset courses never overlay real-world PLATEAU meshes onto synthetic roads.
   */
  public start(camera: THREE.Camera, renderer: THREE.WebGLRenderer): void {
    this.camera = camera;
    this.webglRenderer = renderer;

    if (
      this.route.source !== 'osm' ||
      this.settings.preset === 'osm_detailed' ||
      this.settings.preset === 'lightweight'
    ) {
      this.state = 'unavailable';
      return;
    }

    this.state = 'loading';
    void this.initTilesets();
  }

  public setManualHeightOffset(offsetMeters: number): void {
    this.manualHeightOffset = Math.max(-50, Math.min(50, Math.round(offsetMeters * 2) / 2));
    this.updateTransformMatrix();
  }

  public adjustManualHeightOffset(deltaMeters: number): number {
    this.setManualHeightOffset(this.manualHeightOffset + deltaMeters);
    return this.manualHeightOffset;
  }

  public onResize(): void {
    if (!this.camera || !this.webglRenderer) return;
    for (const item of this.tilesets) {
      item.renderer.setResolutionFromRenderer(this.camera, this.webglRenderer);
    }
  }

  public update(): void {
    if (this.disposed || !this.initialized || !this.camera) return;

    this.camera.updateMatrixWorld();
    let bldgVisible = 0;
    let extraVisible = 0;

    for (const item of this.tilesets) {
      item.renderer.update();
      const count = item.renderer.visibleTiles.size;
      if (item.ref.featureType === 'bldg') bldgVisible += count;
      else extraVisible += count;
    }

    if (bldgVisible > 0) {
      this.state = 'active';
      if (this.hasNearbyBuildingTile && !this.buildingsVisibleNotified) {
        this.buildingsVisibleNotified = true;
        this.onBuildingsVisibleChange?.(true);
      }
    } else if (extraVisible > 0 && this.state === 'loading') {
      this.state = 'active';
    }
  }

  public getStatus(): PlateauStatusSnapshot {
    let activeBuildingTiles = 0;
    let activeExtraTiles = 0;
    for (const item of this.tilesets) {
      const n = item.renderer.visibleTiles.size;
      if (item.ref.featureType === 'bldg') activeBuildingTiles += n;
      else activeExtraTiles += n;
    }
    return {
      enabled:
        this.route.source === 'osm' &&
        (this.settings.preset === 'plateau_standard' || this.settings.preset === 'plateau_ultra'),
      state: this.state,
      activeBuildingTiles,
      activeExtraTiles,
      muniCodes: this.muniCodes,
      autoHeightCorrection: this.autoHeightCorrection,
      manualHeightOffset: this.manualHeightOffset,
    };
  }

  private updateTransformMatrix(): void {
    const originElev = this.route.originElevationMeters ?? 0;
    const geoidN = estimateJapanGeoidHeight(this.route.origin.lat, this.route.origin.lng);
    // Subtract totalHeightOffset from origin ellipsoidal height => shifts PLATEAU upward by +offset
    const totalOffset = this.autoHeightCorrection + this.manualHeightOffset;
    const originEllipsoidalH = originElev + geoidN - totalOffset;

    const elems = computeEcefToLocalEusMatrixElements(this.route.origin, originEllipsoidalH);
    this.transformGroup.matrix.fromArray(elems);
    this.transformGroup.matrixWorldNeedsUpdate = true;
    this.transformGroup.updateMatrixWorld(true);
  }

  private async initTilesets(): Promise<void> {
    let selected = selectPlateauDatasetsForSettings(this.route.plateauDatasets, this.settings);

    // If the route came from an older cache or plateauDatasets wasn't resolved yet, resolve now
    if (selected.length === 0) {
      const resolved = await resolvePlateauDatasetsForRoute(this.route.samples, {
        preset: this.settings.preset,
        includeStructures: this.settings.enablePlateauStructures,
        textured: this.settings.plateauTexture,
      });
      if (this.disposed) return;
      selected = selectPlateauDatasetsForSettings(resolved, this.settings);
    }

    if (this.disposed) return;
    if (selected.length === 0) {
      this.state = 'unavailable';
      return;
    }

    this.muniCodes = Array.from(new Set(selected.map((d) => d.muniCode)));

    const draco = new DRACOLoader();
    draco.setDecoderPath(DRACO_DECODER_CDN);
    this.dracoLoader = draco;

    const isUltra = this.settings.preset === 'plateau_ultra';
    const maxCacheBytes = isUltra ? 260 * 1024 * 1024 : 165 * 1024 * 1024;
    let sharedLead: TilesRenderer | null = null;

    for (const ref of selected) {
      const tr = new TilesRenderer(ref.tilesetUrl);
      tr.registerPlugin(
        new GLTFExtensionsPlugin({
          rtc: true,
          dracoLoader: draco,
          autoDispose: false,
        }),
      );

      // Share LRU cache & download/parse queues across all tilesets to cap VRAM & avoid stalls
      if (sharedLead) {
        tr.lruCache = sharedLead.lruCache;
        tr.downloadQueue = sharedLead.downloadQueue;
        tr.parseQueue = sharedLead.parseQueue;
      } else {
        tr.lruCache.maxBytesSize = maxCacheBytes;
        tr.lruCache.maxSize = isUltra ? 700 : 450;
        sharedLead = tr;
      }

      // Performance tuning: throttle per-frame tile parsing to keep driving 60 FPS smooth
      tr.errorTarget = ref.featureType === 'bldg' ? (isUltra ? 8 : 13) : 14;
      tr.loadSiblings = false;
      tr.maxTilesProcessed = isUltra ? 24 : 14;

      const isDetailOnly = ref.featureType === 'frn' || ref.featureType === 'veg';

      tr.addEventListener('load-model', ({ scene: modelScene }) => {
        if (this.disposed) return;
        this.styleLoadedTile(modelScene, isDetailOnly);
      });

      // Calibrate height once a building tile is actually parented into transformGroup & visible in world space!
      tr.addEventListener('tile-visibility-change', ({ scene: modelScene, visible }) => {
        if (this.disposed || !visible || ref.featureType !== 'bldg' || !modelScene) return;
        this.inspectVisibleBuildingTile(modelScene);
      });

      tr.addEventListener('load-error', () => {
        // Silently tolerate individual tile network timeouts/404s; OSM fallback stays active if needed
      });

      if (this.camera && this.webglRenderer) {
        tr.setCamera(this.camera);
        tr.setResolutionFromRenderer(this.camera, this.webglRenderer);
      }

      this.transformGroup.add(tr.group);
      this.tilesets.push({ ref, renderer: tr, isDetailOnly });
    }

    this.initialized = true;
    this.updateTransformMatrix();
  }

  private styleLoadedTile(modelScene: THREE.Object3D, isDetailOnly: boolean): void {
    const isNight = this.timeOfDay === 'night';
    const isDusk = this.timeOfDay === 'dusk';

    modelScene.traverse((obj) => {
      if (isDetailOnly) {
        obj.layers.set(DETAIL_ONLY_LAYER);
      }
      if (obj instanceof THREE.Mesh) {
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const mat of mats) {
          if (!mat) continue;
          if ('fog' in mat) {
            (mat as THREE.MeshStandardMaterial).fog = true;
          }
          if (mat instanceof THREE.MeshStandardMaterial) {
            // Avoid overly plastic/metallic sheen on untextured PLATEAU CityGML materials
            mat.roughness = Math.max(mat.roughness, 0.78);
            mat.metalness = Math.min(mat.metalness, 0.15);
            if (isNight) {
              mat.emissive.setHex(0x1e293b);
              mat.emissiveIntensity = 0.22;
            } else if (isDusk) {
              mat.emissive.setHex(0x2a1d15);
              mat.emissiveIntensity = 0.08;
            }
          }
        }
      }
    });
  }

  /**
   * Inspect a visible PLATEAU building tile in local EUS world space:
   * 1) Confirm it is near the route corridor before hiding OSM fallback buildings.
   * 2) Compare per-mesh ground contact heights against nearest road samples and apply
   *    auto-calibration (handles datum/geoid/DEM drift up to +/-65 m).
   */
  private inspectVisibleBuildingTile(modelScene: THREE.Object3D): void {
    if (this.route.samples.length === 0) return;

    this.group.updateMatrixWorld(true);
    this.transformGroup.updateMatrixWorld(true);
    modelScene.updateMatrixWorld(true);

    const worldBox = new THREE.Box3().setFromObject(modelScene);
    if (worldBox.isEmpty()) return;

    const tileCenter = new THREE.Vector3();
    worldBox.getCenter(tileCenter);

    let tileBestDistSq = Infinity;
    for (let i = 0; i < this.route.samples.length; i += 3) {
      const s = this.route.samples[i];
      const dx = tileCenter.x - s.x;
      const dz = tileCenter.z - s.z;
      const dSq = dx * dx + dz * dz;
      if (dSq < tileBestDistSq) tileBestDistSq = dSq;
    }

    // Mark nearby buildings active only if the tile overlaps within 240m of the route
    if (tileBestDistSq <= 240 * 240) {
      this.hasNearbyBuildingTile = true;
    }

    // Refine vertical calibration up to 3 times using the closest building tiles to the route
    if (this.calibrationAttempts >= 3 && tileBestDistSq >= this.bestCalibrationDistSq) return;
    if (tileBestDistSq > 220 * 220) return;

    // Bin vertex bottoms into 8m XZ cells within 55m of the road so even a single batched
    // b3dm mesh spanning a 250m hillside compares each building's base against its adjacent road!
    const cellBottoms = new Map<string, { minY: number; roadY: number }>();
    const vPos = new THREE.Vector3();

    modelScene.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh) || !obj.geometry) return;
      const posAttr = obj.geometry.getAttribute('position');
      if (!posAttr || posAttr.count < 3) return;
      const stride = Math.max(1, Math.floor(posAttr.count / 900));

      for (let vi = 0; vi < posAttr.count; vi += stride) {
        vPos.fromBufferAttribute(posAttr, vi).applyMatrix4(obj.matrixWorld);
        if (!Number.isFinite(vPos.y)) continue;

        let nearDistSq = Infinity;
        let nearY = 0;
        for (let si = 0; si < this.route.samples.length; si += 2) {
          const s = this.route.samples[si];
          const dx = vPos.x - s.x;
          const dz = vPos.z - s.z;
          const dSq = dx * dx + dz * dz;
          if (dSq < nearDistSq) {
            nearDistSq = dSq;
            nearY = s.y ?? 0;
          }
        }
        if (nearDistSq > 55 * 55) continue;

        const key = `${Math.floor(vPos.x / 8)},${Math.floor(vPos.z / 8)}`;
        const prev = cellBottoms.get(key);
        if (!prev || vPos.y < prev.minY) {
          cellBottoms.set(key, { minY: vPos.y, roadY: nearY });
        }
      }
    });

    if (cellBottoms.size === 0) return;
    const deltas: number[] = [];
    for (const c of cellBottoms.values()) {
      deltas.push(c.roadY - c.minY);
    }
    deltas.sort((a, b) => a - b);
    // Use median delta across roadside building bases
    const medianDelta = deltas[Math.floor(deltas.length * 0.5)];

    this.calibrationAttempts++;
    if (tileBestDistSq < this.bestCalibrationDistSq) {
      this.bestCalibrationDistSq = tileBestDistSq;
    }

    if (Math.abs(medianDelta) >= 0.45 && Math.abs(medianDelta) <= 65.0) {
      this.autoHeightCorrection += medianDelta;
      this.updateTransformMatrix();
    }
  }

  public dispose(): void {
    this.disposed = true;
    for (const item of this.tilesets) {
      try {
        this.transformGroup.remove(item.renderer.group);
        item.renderer.dispose();
      } catch {
        // Ignore dispose errors during teardown
      }
    }
    this.tilesets.length = 0;
    if (this.dracoLoader) {
      this.dracoLoader.dispose();
      this.dracoLoader = null;
    }
  }
}
