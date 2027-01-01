import * as THREE from 'three';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { TilesRenderer } from '3d-tiles-renderer/three';
import { GLTFExtensionsPlugin } from '3d-tiles-renderer/three/plugins';
import type {
  IntersectionCluster,
  PlateauDatasetRef,
  RouteData,
  RouteSample,
  ScenerySettings,
  TimeOfDay,
} from '../types/sim';
import { computeEcefToLocalEusMatrixElements, rightFromHeading } from '../services/geoProjection';
import { estimateJapanGeoidHeight } from '../services/japanGeoid';
import {
  clearPlateauServiceCache,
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
  activeLeafBuildingTiles: number;
  activeExtraTiles: number;
  localBuildingCells: number;
  usingOsmFallback: boolean;
  unavailableReason?: string;
  sanitizedBuildingCount: number;
  muniCodes: string[];
  autoHeightCorrection: number;
  manualHeightOffset: number;
}

export interface VisibleBuildingTileSummary {
  geometricError: number;
  cells: Array<{ x: number; z: number }>;
}

export interface PlateauLocalCoverage {
  localBuildingCells: number;
  activeLeafBuildingTiles: number;
  hasDenseLocalCoverage: boolean;
}

/**
 * Pure helper: evaluate how many distinct 20m PLATEAU building cells and leaf tiles
 * (`geometricError <= 20`) are currently rendered within `radiusM` of the vehicle/camera.
 * Prevents sparse ancestor tiles (e.g. Yokohama L0-L3 with only 20 distant towers over 9km)
 * from falsely hiding nearby OSM buildings.
 */
export function evaluatePlateauLocalCoverage(
  tiles: Iterable<VisibleBuildingTileSummary>,
  focusXZ: { x: number; z: number },
  radiusM = 180,
): PlateauLocalCoverage {
  const rSq = radiusM * radiusM;
  const leafRSq = (radiusM + 40) * (radiusM + 40);
  const occupiedCells = new Set<string>();
  let activeLeafBuildingTiles = 0;

  for (const tile of tiles) {
    let tileHasNearCell = false;
    for (let i = 0; i < tile.cells.length; i++) {
      const c = tile.cells[i];
      const dx = c.x - focusXZ.x;
      const dz = c.z - focusXZ.z;
      const dSq = dx * dx + dz * dz;
      if (dSq <= rSq) {
        occupiedCells.add(`${Math.floor(c.x / 20)},${Math.floor(c.z / 20)}`);
        tileHasNearCell = true;
      } else if (dSq <= leafRSq) {
        tileHasNearCell = true;
      }
    }
    if (tileHasNearCell && tile.geometricError <= 20) {
      activeLeafBuildingTiles++;
    }
  }

  const localBuildingCells = occupiedCells.size;
  const hasDenseLocalCoverage =
    localBuildingCells >= 10 || (activeLeafBuildingTiles > 0 && localBuildingCells >= 4);

  return { localBuildingCells, activeLeafBuildingTiles, hasDenseLocalCoverage };
}

/**
 * Pure hysteresis state transition for PLATEAU <-> OSM building handoff.
 * Switches immediately to PLATEAU once dense local coverage arrives, and waits
 * `hysteresisMs` (default 1.2s) before falling back to OSM across L4 tile boundaries.
 */
export function computeDynamicOsmHandoff(
  prevPlateauActive: boolean,
  hasDenseLocalCoverage: boolean,
  nowMs: number,
  lowCoverageSinceMs: number | null,
  hysteresisMs = 1200,
): { plateauActive: boolean; lowCoverageSinceMs: number | null } {
  if (hasDenseLocalCoverage) {
    return { plateauActive: true, lowCoverageSinceMs: null };
  }
  if (!prevPlateauActive) {
    return { plateauActive: false, lowCoverageSinceMs: null };
  }
  const since = lowCoverageSinceMs ?? nowMs;
  if (nowMs - since >= hysteresisMs) {
    return { plateauActive: false, lowCoverageSinceMs: null };
  }
  return { plateauActive: true, lowCoverageSinceMs: since };
}

interface ManagedTileset {
  ref: PlateauDatasetRef;
  renderer: TilesRenderer;
  isDetailOnly: boolean;
}

interface RoadClearanceSeg {
  ax: number;
  az: number;
  ay: number;
  bx: number;
  bz: number;
  by: number;
  clearanceW: number;
}

interface RoadSpatialIndex {
  bucketSize: number;
  buckets: Map<string, RoadClearanceSeg[]>;
}

function buildRoadSpatialIndex(
  samples: RouteSample[],
  extraMarginM: number,
  intersections?: IntersectionCluster[],
): RoadSpatialIndex {
  const bucketSize = 40;
  const buckets = new Map<string, RoadClearanceSeg[]>();
  const keyOf = (bx: number, bz: number) => `${bx},${bz}`;

  const pushSeg = (seg: RoadClearanceSeg) => {
    const pad = seg.clearanceW + 4;
    const minBx = Math.floor((Math.min(seg.ax, seg.bx) - pad) / bucketSize);
    const maxBx = Math.floor((Math.max(seg.ax, seg.bx) + pad) / bucketSize);
    const minBz = Math.floor((Math.min(seg.az, seg.bz) - pad) / bucketSize);
    const maxBz = Math.floor((Math.max(seg.az, seg.bz) + pad) / bucketSize);
    for (let bz = minBz; bz <= maxBz; bz++) {
      for (let bx = minBx; bx <= maxBx; bx++) {
        const k = keyOf(bx, bz);
        let list = buckets.get(k);
        if (!list) {
          list = [];
          buckets.set(k, list);
        }
        list.push(seg);
      }
    }
  };

  for (let i = 0; i < samples.length - 1; i++) {
    const a = samples[i];
    const b = samples[i + 1];
    pushSeg({
      ax: a.x,
      az: a.z,
      ay: a.y ?? 0,
      bx: b.x,
      bz: b.z,
      by: b.y ?? 0,
      clearanceW: Math.max(a.roadWidth, b.roadWidth) * 0.5 + extraMarginM,
    });
  }

  // Step 2: protect filleted intersection plazas (including dual-carriageway opposite span) from PLATEAU corner intrusions
  if (intersections && intersections.length > 0) {
    for (const ix of intersections) {
      const rClear = Math.max(6.5, ix.plazaRadius * 0.85) + extraMarginM;
      const dualExtra = ix.dualExtraRight && ix.dualExtraRight > 0.5 ? ix.dualExtraRight : 0;
      const { rx, rz } = rightFromHeading(ix.approachHeading);
      pushSeg({
        ax: ix.x,
        az: ix.z,
        ay: ix.y,
        bx: ix.x + rx * dualExtra,
        bz: ix.z + rz * dualExtra,
        by: ix.y,
        clearanceW: rClear,
      });
    }
  }

  return { bucketSize, buckets };
}

function isPointIntrudingRoad(
  x: number,
  y: number,
  z: number,
  index: RoadSpatialIndex,
  maxVehicleClearanceH = 4.4,
): boolean {
  const bx = Math.floor(x / index.bucketSize);
  const bz = Math.floor(z / index.bucketSize);
  const segs = index.buckets.get(`${bx},${bz}`);
  if (!segs) return false;

  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    const abx = seg.bx - seg.ax;
    const abz = seg.bz - seg.az;
    const lenSq = abx * abx + abz * abz;
    const t =
      lenSq > 1e-6
        ? Math.max(0, Math.min(1, ((x - seg.ax) * abx + (z - seg.az) * abz) / lenSq))
        : 0;
    const px = seg.ax + abx * t;
    const pz = seg.az + abz * t;
    const dx = x - px;
    const dz = z - pz;
    if (dx * dx + dz * dz < seg.clearanceW * seg.clearanceW) {
      const roadY = seg.ay + (seg.by - seg.ay) * t;
      // Only flag geometry inside the drivable vertical envelope (preserve overhead bridges/decks > 4.4m!)
      if (y < roadY + maxVehicleClearanceH && y > roadY - 2.5) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Pure, testable sanitizer for PLATEAU 3D Tiles building meshes.
 * Removes ONLY the individual buildings (via `_BATCHID` / `_FEATURE_ID_0`) or triangles
 * that physically intrude into the drivable carriageway envelope (height < roadY + 4.4m),
 * while preserving valid roadside buildings and overhead bridges/decks.
 *
 * Returns the number of individual buildings (or triangle clusters) removed.
 */
export function sanitizeMeshRoadIntrusions(
  mesh: THREE.Mesh,
  samples: RouteSample[],
  extraMarginM = 0.55,
  precomputedIndex?: RoadSpatialIndex,
): number {
  if (!mesh.geometry || samples.length < 2) return 0;
  const geo = mesh.geometry;
  const posAttr = geo.getAttribute('position');
  if (!posAttr || posAttr.count < 3) return 0;

  mesh.updateMatrixWorld(true);
  const index = precomputedIndex ?? buildRoadSpatialIndex(samples, extraMarginM);

  // Fast broad-phase bounding box check against route spatial buckets
  if (!geo.boundingBox) geo.computeBoundingBox();
  if (geo.boundingBox) {
    const worldBox = geo.boundingBox.clone().applyMatrix4(mesh.matrixWorld);
    const minBx = Math.floor(worldBox.min.x / index.bucketSize);
    const maxBx = Math.floor(worldBox.max.x / index.bucketSize);
    const minBz = Math.floor(worldBox.min.z / index.bucketSize);
    const maxBz = Math.floor(worldBox.max.z / index.bucketSize);
    let touchesAnyRoadBucket = false;
    outer: for (let bz = minBz; bz <= maxBz; bz++) {
      for (let bx = minBx; bx <= maxBx; bx++) {
        if (index.buckets.has(`${bx},${bz}`)) {
          touchesAnyRoadBucket = true;
          break outer;
        }
      }
    }
    if (!touchesAnyRoadBucket) return 0;
  }

  const batchAttr =
    (geo.getAttribute('_BATCHID') as THREE.BufferAttribute | undefined) ??
    (geo.getAttribute('_batchid') as THREE.BufferAttribute | undefined) ??
    (geo.getAttribute('_FEATURE_ID_0') as THREE.BufferAttribute | undefined);

  const idxAttr = geo.getIndex();
  const triCount = idxAttr ? Math.floor(idxAttr.count / 3) : Math.floor(posAttr.count / 3);
  if (triCount === 0) return 0;

  const va = new THREE.Vector3();
  const vb = new THREE.Vector3();
  const vc = new THREE.Vector3();

  const triIntrudes = (i0: number, i1: number, i2: number): boolean => {
    va.fromBufferAttribute(posAttr, i0).applyMatrix4(mesh.matrixWorld);
    vb.fromBufferAttribute(posAttr, i1).applyMatrix4(mesh.matrixWorld);
    vc.fromBufferAttribute(posAttr, i2).applyMatrix4(mesh.matrixWorld);

    // Check vertices, centroid, and edge midpoints so wide walls spanning across the road are also caught
    if (isPointIntrudingRoad(va.x, va.y, va.z, index)) return true;
    if (isPointIntrudingRoad(vb.x, vb.y, vb.z, index)) return true;
    if (isPointIntrudingRoad(vc.x, vc.y, vc.z, index)) return true;
    const cx = (va.x + vb.x + vc.x) / 3;
    const cy = (va.y + vb.y + vc.y) / 3;
    const cz = (va.z + vb.z + vc.z) / 3;
    if (isPointIntrudingRoad(cx, cy, cz, index)) return true;
    if (isPointIntrudingRoad((va.x + vb.x) * 0.5, (va.y + vb.y) * 0.5, (va.z + vb.z) * 0.5, index)) return true;
    if (isPointIntrudingRoad((vb.x + vc.x) * 0.5, (vb.y + vc.y) * 0.5, (vb.z + vc.z) * 0.5, index)) return true;
    if (isPointIntrudingRoad((vc.x + va.x) * 0.5, (vc.y + va.y) * 0.5, (vc.z + va.z) * 0.5, index)) return true;
    return false;
  };

  if (batchAttr) {
    // Pass 1: find all building batch IDs that intrude into the drivable carriageway
    const intrudingBatchIds = new Set<number>();
    for (let t = 0; t < triCount; t++) {
      const i0 = idxAttr ? idxAttr.getX(t * 3) : t * 3;
      const i1 = idxAttr ? idxAttr.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = idxAttr ? idxAttr.getX(t * 3 + 2) : t * 3 + 2;
      const bid = Math.round(batchAttr.getX(i0));
      if (intrudingBatchIds.has(bid)) continue;
      if (triIntrudes(i0, i1, i2)) {
        intrudingBatchIds.add(bid);
      }
    }

    if (intrudingBatchIds.size === 0) return 0;

    // Pass 2: strip ALL triangles belonging to the intruding building IDs
    if (idxAttr) {
      const kept: number[] = [];
      for (let t = 0; t < triCount; t++) {
        const i0 = idxAttr.getX(t * 3);
        const i1 = idxAttr.getX(t * 3 + 1);
        const i2 = idxAttr.getX(t * 3 + 2);
        const bid = Math.round(batchAttr.getX(i0));
        if (!intrudingBatchIds.has(bid)) {
          kept.push(i0, i1, i2);
        }
      }
      geo.setIndex(kept);
      geo.computeBoundingSphere();
    } else {
      for (let t = 0; t < triCount; t++) {
        const i0 = t * 3;
        const bid = Math.round(batchAttr.getX(i0));
        if (intrudingBatchIds.has(bid)) {
          // Collapse triangle to degenerate zero-area point
          const px = posAttr.getX(i0);
          const py = posAttr.getY(i0);
          const pz = posAttr.getZ(i0);
          posAttr.setXYZ(i0 + 1, px, py, pz);
          posAttr.setXYZ(i0 + 2, px, py, pz);
        }
      }
      posAttr.needsUpdate = true;
    }

    return intrudingBatchIds.size;
  }

  // Fallback when mesh has no _BATCHID attribute: strip individual intruding triangles
  let removedTris = 0;
  if (idxAttr) {
    const kept: number[] = [];
    for (let t = 0; t < triCount; t++) {
      const i0 = idxAttr.getX(t * 3);
      const i1 = idxAttr.getX(t * 3 + 1);
      const i2 = idxAttr.getX(t * 3 + 2);
      if (triIntrudes(i0, i1, i2)) {
        removedTris++;
      } else {
        kept.push(i0, i1, i2);
      }
    }
    if (removedTris > 0) {
      geo.setIndex(kept);
      geo.computeBoundingSphere();
    }
  } else {
    for (let t = 0; t < triCount; t++) {
      const i0 = t * 3;
      if (triIntrudes(i0, i0 + 1, i0 + 2)) {
        const px = posAttr.getX(i0);
        const py = posAttr.getY(i0);
        const pz = posAttr.getZ(i0);
        posAttr.setXYZ(i0 + 1, px, py, pz);
        posAttr.setXYZ(i0 + 2, px, py, pz);
        removedTris++;
      }
    }
    if (removedTris > 0) posAttr.needsUpdate = true;
  }

  return removedTris > 0 ? 1 : 0;
}

/**
 * Compute a safe, non-cumulative height correction from flat roadside building bases only.
 * Ignores hillside/cliff buildings so steep slopes (e.g. Yokohama Mitsuzawa) can NEVER
 * pull the entire city upward into the air.
 */
export function computeFlatRoadsideHeightCorrection(
  deltas: number[],
): number | null {
  if (deltas.length < 3) return null;
  const sorted = [...deltas].sort((a, b) => a - b);
  const q25 = sorted[Math.floor(sorted.length * 0.25)];
  const median = sorted[Math.floor(sorted.length * 0.5)];
  const q75 = sorted[Math.floor(sorted.length * 0.75)];
  const iqr = q75 - q25;

  // Normal residual DEM/geoid fine-tune (within +/-6.5m)
  if (Math.abs(median) >= 0.45 && Math.abs(median) <= 6.5 && iqr <= 3.5) {
    return median;
  }

  // Missing-geoid PLATEAU dataset detection (~30..45m jump with tight consensus across >= 8 flat buildings)
  if (sorted.length >= 8 && Math.abs(median) >= 26.0 && Math.abs(median) <= 46.0 && iqr <= 4.0) {
    return median;
  }

  return null;
}

/** Realistic Japanese urban exterior wall palette (muted off-whites, warm creams, architectural concrete & sand) */
const JAPANESE_FACADE_PALETTE = [
  0xeeeae1, // warm off-white plaster
  0xdcd8d0, // light warm gray
  0xc9d1d9, // cool concrete gray
  0xe7dccb, // pale beige / sand
  0xc2c8cf, // architectural concrete
  0xe4dad1, // soft cream / stone
  0xd3d8df, // cool silver-gray
  0xd8d0c3, // warm mortar / taupe
  0xebe6dd, // ivory apartment wall
  0xbec6ce, // medium slate concrete
  0xded4c6, // pale sandstone
  0xcfd5da, // neutral light gray
];

/** Distinct darker Japanese roof tones (slate, waterproof concrete, charcoal tile, muted brown) */
const JAPANESE_ROOF_PALETTE = [
  0x5c6672, // dark slate gray
  0x6b655f, // warm charcoal tile
  0x767f89, // waterproof roof concrete
  0x6e5d55, // muted terracotta-brown
  0x555f6b, // cool steel roof
  0x696d73, // weathered concrete roof
];

function hashBuildingId(id: number): number {
  let x = (id * 2654435761) >>> 0;
  x = ((x ^ (x >>> 16)) * 2246822519) >>> 0;
  x = ((x ^ (x >>> 13)) * 3266489917) >>> 0;
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
}

/**
 * Pure helper: visually upgrades untextured PLATEAU building meshes (`!mat.map`) so individual
 * buildings are immediately distinguishable with strong 3D depth:
 * 1) Per-`_BATCHID` realistic Japanese facade tones (via vertex colors)
 * 2) Distinct darker rooftop colors via world-space surface normals (`worldNormal.y > 0.62`)
 * 3) Subtle directional wall-facet contrast + vertical grounding gradient (fake AO)
 * 4) Crisp batched architectural edge outlines (`THREE.EdgesGeometry`, 26 deg threshold)
 *
 * Textured PLATEAU meshes (with real photo `mat.map`) are left untouched.
 * MUST be invoked AFTER `sanitizeMeshRoadIntrusions` so removed buildings leave no outlines.
 */
export function enhanceUntexturedPlateauBuildingMesh(
  mesh: THREE.Mesh,
  sharedEdgeMaterial?: THREE.LineBasicMaterial,
): boolean {
  if (!mesh.geometry || mesh.userData.__plateauStyled) return false;

  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  // Preserve authentic photo-textured PLATEAU tiles untouched
  const hasPhotoTexture = mats.some(
    (m) => m && 'map' in m && Boolean((m as THREE.MeshStandardMaterial).map),
  );
  if (hasPhotoTexture) {
    mesh.userData.__plateauStyled = true;
    return false;
  }

  const geo = mesh.geometry;
  const posAttr = geo.getAttribute('position');
  if (!posAttr || posAttr.count < 3) return false;

  // Ensure normals exist for wall-vs-roof & directional facet contrast
  if (!geo.getAttribute('normal')) {
    geo.computeVertexNormals();
  }
  const normAttr = geo.getAttribute('normal');
  const batchAttr =
    geo.getAttribute('_BATCHID') ??
    geo.getAttribute('_FEATURE_ID_0') ??
    geo.getAttribute('_batchid');

  mesh.updateMatrixWorld(true);
  const normalMatrix = new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld);
  const vPos = new THREE.Vector3();
  const vNorm = new THREE.Vector3();

  // Pass 1: find world Y range per building ID for subtle vertical AO grounding gradient
  const buildingYBounds = new Map<number, { minY: number; maxY: number }>();
  const vertBatchIds = new Int32Array(posAttr.count);
  const vertWorldY = new Float32Array(posAttr.count);

  for (let i = 0; i < posAttr.count; i++) {
    vPos.fromBufferAttribute(posAttr, i).applyMatrix4(mesh.matrixWorld);
    vertWorldY[i] = vPos.y;
    const bid = batchAttr
      ? Math.round(batchAttr.getX(i))
      : ((Math.floor(vPos.x / 18) * 73856093) ^ (Math.floor(vPos.z / 18) * 19349663)) & 0x7fffffff;
    vertBatchIds[i] = bid;

    let b = buildingYBounds.get(bid);
    if (!b) {
      b = { minY: vPos.y, maxY: vPos.y };
      buildingYBounds.set(bid, b);
    } else {
      if (vPos.y < b.minY) b.minY = vPos.y;
      if (vPos.y > b.maxY) b.maxY = vPos.y;
    }
  }

  // Pass 2: assign per-vertex architectural wall/roof color with facet contrast & vertical AO
  const colors = new Float32Array(posAttr.count * 3);
  const tmpColor = new THREE.Color();

  for (let i = 0; i < posAttr.count; i++) {
    const bid = vertBatchIds[i];
    const h1 = hashBuildingId(bid + 17);
    const h2 = hashBuildingId(bid * 31 + 101);

    let ny = 0;
    let nx = 0;
    let nz = 0;
    if (normAttr) {
      vNorm.fromBufferAttribute(normAttr, i).applyMatrix3(normalMatrix).normalize();
      nx = vNorm.x;
      ny = vNorm.y;
      nz = vNorm.z;
    }

    const isRoof = ny > 0.62;
    if (isRoof) {
      const roofHex = JAPANESE_ROOF_PALETTE[Math.floor(h2 * JAPANESE_ROOF_PALETTE.length)];
      tmpColor.setHex(roofHex);
      const roofJitter = 0.92 + h1 * 0.16;
      tmpColor.multiplyScalar(roofJitter);
    } else {
      const wallHex = JAPANESE_FACADE_PALETTE[Math.floor(h1 * JAPANESE_FACADE_PALETTE.length)];
      tmpColor.setHex(wallHex);
      const wallJitter = 0.93 + h2 * 0.14;
      // Subtle directional facet separation so perpendicular walls stay distinct even in shadow
      const facetShade = 0.9 + 0.1 * (nx * 0.65 + nz * 0.76);
      const bounds = buildingYBounds.get(bid);
      const span = bounds ? Math.max(3.5, bounds.maxY - bounds.minY) : 10;
      const hFrac = bounds ? Math.max(0, Math.min(1, (vertWorldY[i] - bounds.minY) / span)) : 0.5;
      const ao = 0.87 + 0.15 * Math.sqrt(hFrac);
      tmpColor.multiplyScalar(wallJitter * facetShade * ao);
    }

    colors[i * 3] = Math.min(1, Math.max(0, tmpColor.r));
    colors[i * 3 + 1] = Math.min(1, Math.max(0, tmpColor.g));
    colors[i * 3 + 2] = Math.min(1, Math.max(0, tmpColor.b));
  }

  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));

  for (const mat of mats) {
    if (!mat) continue;
    if (mat instanceof THREE.MeshStandardMaterial || mat instanceof THREE.MeshLambertMaterial) {
      mat.vertexColors = true;
      mat.color.setHex(0xffffff);
      if (mat instanceof THREE.MeshStandardMaterial) {
        mat.roughness = Math.max(mat.roughness, 0.82);
        mat.metalness = Math.min(mat.metalness, 0.08);
      }
      mat.needsUpdate = true;
    }
  }

  // Pass 3: crisp batched architectural edge outlines (26 deg catches building corners & rooflines)
  // Build from non-degenerate triangles only so road-sanitized buildings never leave ghost outlines.
  const idx = geo.getIndex();
  let edgeSourceGeo: THREE.BufferGeometry = geo;
  let ownsCleanGeo = false;
  if (idx) {
    const cleanIndices: number[] = [];
    const va = new THREE.Vector3();
    const vb = new THREE.Vector3();
    const vc = new THREE.Vector3();
    for (let t = 0; t < idx.count; t += 3) {
      const i0 = idx.getX(t);
      const i1 = idx.getX(t + 1);
      const i2 = idx.getX(t + 2);
      if (i0 === i1 || i1 === i2 || i2 === i0) continue;
      va.fromBufferAttribute(posAttr, i0);
      vb.fromBufferAttribute(posAttr, i1);
      vc.fromBufferAttribute(posAttr, i2);
      if (va.distanceToSquared(vb) < 1e-6 || vb.distanceToSquared(vc) < 1e-6) continue;
      cleanIndices.push(i0, i1, i2);
    }
    if (cleanIndices.length < idx.count) {
      const cleanGeo = new THREE.BufferGeometry();
      cleanGeo.setAttribute('position', posAttr);
      cleanGeo.setIndex(cleanIndices);
      edgeSourceGeo = cleanGeo;
      ownsCleanGeo = true;
    }
  }

  const edgesGeo = new THREE.EdgesGeometry(edgeSourceGeo, 26);
  if (ownsCleanGeo) {
    edgeSourceGeo.dispose();
  }
  if (edgesGeo.attributes.position && edgesGeo.attributes.position.count > 0) {
    const edgeMat =
      sharedEdgeMaterial ??
      new THREE.LineBasicMaterial({
        color: 0x334155,
        transparent: true,
        opacity: 0.34,
        fog: true,
        depthWrite: false,
      });
    const outline = new THREE.LineSegments(edgesGeo, edgeMat);
    outline.name = '__plateau_outline';
    outline.renderOrder = 1;
    mesh.add(outline);
  } else {
    edgesGeo.dispose();
  }

  mesh.userData.__plateauStyled = true;
  return true;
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
  private readonly sampleTerrainHeight?: (x: number, z: number) => number | null;
  private readonly isTerrainReady?: () => boolean;
  private readonly onTilesChanged?: () => void;

  private readonly transformGroup = new THREE.Group();
  private readonly tilesets: ManagedTileset[] = [];
  private readonly roadIndex: RoadSpatialIndex;
  private readonly sanitizedScenes = new WeakSet<THREE.Object3D>();
  private readonly pendingCalibrationScenes = new Map<THREE.Object3D, number>();
  private readonly visibleBuildingTiles = new Map<THREE.Object3D, VisibleBuildingTileSummary>();
  private readonly sharedEdgeMaterial: THREE.LineBasicMaterial;
  private dracoLoader: DRACOLoader | null = null;
  private disposed = false;

  private camera: THREE.Camera | null = null;
  private readonly streamingCamera = new THREE.PerspectiveCamera(64, 16 / 9, 0.15, 340);
  private webglRenderer: THREE.WebGLRenderer | null = null;
  private initialized = false;
  private plateauBuildingsActive = false;
  private lowCoverageSinceMs: number | null = null;
  private lastCoverageCheckMs = 0;
  private latestLocalCoverage: PlateauLocalCoverage = {
    localBuildingCells: 0,
    activeLeafBuildingTiles: 0,
    hasDenseLocalCoverage: false,
  };
  private autoHeightCorrection = 0;
  private calibrated = false;
  private manualHeightOffset: number;
  private sanitizedBuildingCount = 0;
  private state: PlateauStatusSnapshot['state'] = 'idle';
  private unavailableReason: string | undefined = undefined;
  private muniCodes: string[] = [];

  constructor(
    route: RouteData,
    settings: ScenerySettings,
    timeOfDay: TimeOfDay,
    options?: {
      onBuildingsVisibleChange?: (visible: boolean) => void;
      sampleTerrainHeight?: (x: number, z: number) => number | null;
      isTerrainReady?: () => boolean;
      onTilesChanged?: () => void;
    },
  ) {
    this.route = route;
    this.settings = settings;
    this.timeOfDay = timeOfDay;
    this.manualHeightOffset = settings.plateauHeightOffset ?? 0;
    this.onBuildingsVisibleChange = options?.onBuildingsVisibleChange;
    this.sampleTerrainHeight = options?.sampleTerrainHeight;
    this.isTerrainReady = options?.isTerrainReady;
    this.onTilesChanged = options?.onTilesChanged;
    this.roadIndex = buildRoadSpatialIndex(route.samples, 0.55, route.intersections);
    this.sharedEdgeMaterial = new THREE.LineBasicMaterial({
      color: timeOfDay === 'night' ? 0x0f172a : 0x334155,
      transparent: true,
      opacity: timeOfDay === 'night' ? 0.45 : 0.34,
      fog: true,
      depthWrite: false,
    });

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

    this.unavailableReason = undefined;
    this.state = 'loading';
    void this.initTilesets();
  }

  /**
   * Clear negative lookup caches and re-attempt PLATEAU tileset discovery & streaming.
   */
  public retry(): void {
    if (this.disposed || !this.camera || !this.webglRenderer) return;
    if (
      this.route.source !== 'osm' ||
      this.settings.preset === 'osm_detailed' ||
      this.settings.preset === 'lightweight'
    ) {
      return;
    }
    if (this.state === 'loading' || this.tilesets.length > 0) return;
    clearPlateauServiceCache();
    this.unavailableReason = undefined;
    this.state = 'loading';
    void this.initTilesets(true);
  }

  public onTerrainReady(): void {
    if (this.disposed || this.calibrated || this.pendingCalibrationScenes.size === 0) return;
    this.group.updateMatrixWorld(true);
    this.transformGroup.updateMatrixWorld(true);
    for (const [modelScene, geomErr] of this.pendingCalibrationScenes) {
      if (this.calibrated) break;
      if (!modelScene.parent) continue;
      modelScene.updateMatrixWorld(true);
      this.tryCalibrateFromFlatRoadside(modelScene, geomErr);
    }
    this.pendingCalibrationScenes.clear();
  }

  public setManualHeightOffset(offsetMeters: number): void {
    this.manualHeightOffset = Math.max(-50, Math.min(50, Math.round(offsetMeters * 2) / 2));
    this.updateTransformMatrix();
    this.onTilesChanged?.();
  }

  public adjustManualHeightOffset(deltaMeters: number): number {
    this.setManualHeightOffset(this.manualHeightOffset + deltaMeters);
    return this.manualHeightOffset;
  }

  private syncStreamingCamera(): void {
    if (!this.camera) return;
    this.camera.updateMatrixWorld();
    const isUltra = this.settings.preset === 'plateau_ultra';
    const targetFar = isUltra ? 420 : 340;
    if (this.camera instanceof THREE.PerspectiveCamera) {
      let projDirty = false;
      if (this.streamingCamera.fov !== this.camera.fov) {
        this.streamingCamera.fov = this.camera.fov;
        projDirty = true;
      }
      if (this.streamingCamera.aspect !== this.camera.aspect) {
        this.streamingCamera.aspect = this.camera.aspect;
        projDirty = true;
      }
      if (this.streamingCamera.near !== this.camera.near) {
        this.streamingCamera.near = this.camera.near;
        projDirty = true;
      }
      const nextFar = Math.min(this.camera.far, targetFar);
      if (this.streamingCamera.far !== nextFar) {
        this.streamingCamera.far = nextFar;
        projDirty = true;
      }
      if (projDirty) {
        this.streamingCamera.updateProjectionMatrix();
      }
    }
    this.streamingCamera.position.copy(this.camera.position);
    this.streamingCamera.quaternion.copy(this.camera.quaternion);
    this.streamingCamera.scale.copy(this.camera.scale);
    this.streamingCamera.updateMatrixWorld(true);
  }

  public onResize(): void {
    if (!this.camera || !this.webglRenderer) return;
    this.syncStreamingCamera();
    for (const item of this.tilesets) {
      item.renderer.setResolutionFromRenderer(this.streamingCamera, this.webglRenderer);
    }
  }

  public update(focusXZ?: { x: number; z: number }): void {
    if (this.disposed || !this.initialized || !this.camera) return;

    this.syncStreamingCamera();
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
    } else if (extraVisible > 0 && this.state === 'loading') {
      this.state = 'active';
    }

    // Re-evaluate local building density around current vehicle position at ~6Hz (sub-millisecond)
    const now = performance.now();
    if (now - this.lastCoverageCheckMs >= 160) {
      this.lastCoverageCheckMs = now;
      const focus = focusXZ ?? { x: this.camera.position.x, z: this.camera.position.z };
      const cov = evaluatePlateauLocalCoverage(this.visibleBuildingTiles.values(), focus, 180);
      this.latestLocalCoverage = cov;

      const next = computeDynamicOsmHandoff(
        this.plateauBuildingsActive,
        cov.hasDenseLocalCoverage,
        now,
        this.lowCoverageSinceMs,
        1200,
      );
      this.lowCoverageSinceMs = next.lowCoverageSinceMs;
      if (next.plateauActive !== this.plateauBuildingsActive) {
        this.plateauBuildingsActive = next.plateauActive;
        this.onBuildingsVisibleChange?.(this.plateauBuildingsActive);
      }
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
      activeLeafBuildingTiles: this.latestLocalCoverage.activeLeafBuildingTiles,
      activeExtraTiles,
      localBuildingCells: this.latestLocalCoverage.localBuildingCells,
      usingOsmFallback: !this.plateauBuildingsActive,
      unavailableReason: this.unavailableReason,
      sanitizedBuildingCount: this.sanitizedBuildingCount,
      muniCodes: this.muniCodes,
      autoHeightCorrection: this.autoHeightCorrection,
      manualHeightOffset: this.manualHeightOffset,
    };
  }

  public getBuildingGroups(): THREE.Object3D[] {
    return this.tilesets
      .filter((t) => t.ref.featureType === 'bldg')
      .map((t) => t.renderer.group);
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

  private async initTilesets(forceResolve = false): Promise<void> {
    let selected = forceResolve
      ? []
      : selectPlateauDatasetsForSettings(this.route.plateauDatasets, this.settings);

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
      this.unavailableReason = 'API応答なし/非対応';
      this.state = 'unavailable';
      console.warn(
        '[PLATEAU] No datasets resolved for route origin:',
        this.route.origin,
        'preset:',
        this.settings.preset,
      );
      return;
    }

    this.unavailableReason = undefined;
    this.muniCodes = Array.from(new Set(selected.map((d) => d.muniCode)));

    const draco = new DRACOLoader();
    draco.setDecoderPath(DRACO_DECODER_CDN);
    this.dracoLoader = draco;

    const isUltra = this.settings.preset === 'plateau_ultra';
    const maxCacheBytes = isUltra ? 260 * 1024 * 1024 : 165 * 1024 * 1024;
    let sharedLead: TilesRenderer | null = null;

    this.syncStreamingCamera();

    for (const ref of selected) {
      const tr = new TilesRenderer(ref.tilesetUrl);
      tr.registerPlugin(
        new GLTFExtensionsPlugin({
          rtc: true,
          dracoLoader: draco,
          autoDispose: false,
        }),
      );

      if (sharedLead) {
        tr.lruCache = sharedLead.lruCache;
        tr.downloadQueue = sharedLead.downloadQueue;
        tr.parseQueue = sharedLead.parseQueue;
      } else {
        tr.lruCache.maxBytesSize = maxCacheBytes;
        tr.lruCache.maxSize = isUltra ? 700 : 450;
        const dlQueue = tr.downloadQueue as unknown as { maxJobsPerOrigin?: number };
        if (typeof dlQueue.maxJobsPerOrigin === 'number') {
          dlQueue.maxJobsPerOrigin = 16;
        }
        tr.parseQueue.maxJobs = 6;
        sharedLead = tr;
      }

      // Skip L0-L3 ancestor placeholders & out-of-frustum siblings: OSM 3D buildings already
      // serve as our instant placeholder, so jumping straight to in-frustum L4 leaf tiles cuts
      // downloads by ~80% and eliminates REPLACE all-children-loaded deadlocks (e.g. Yokohama 14102).
      tr.loadAncestors = false;
      tr.loadSiblings = false;
      tr.errorTarget = ref.featureType === 'bldg' ? (isUltra ? 10 : 14) : 18;
      tr.maxTilesProcessed = isUltra ? 32 : 24;

      const isDetailOnly = ref.featureType === 'frn' || ref.featureType === 'veg';

      tr.addEventListener('load-model', ({ scene: modelScene }) => {
        if (this.disposed) return;
        this.styleLoadedTile(modelScene, isDetailOnly);
      });

      tr.addEventListener('tile-visibility-change', ({ tile, scene: modelScene, visible }) => {
        if (this.disposed || ref.featureType !== 'bldg' || !modelScene) return;
        if (!visible) {
          this.visibleBuildingTiles.delete(modelScene);
          this.pendingCalibrationScenes.delete(modelScene);
          return;
        }
        const geomErr =
          typeof (tile as { geometricError?: unknown } | undefined)?.geometricError === 'number'
            ? (tile as { geometricError: number }).geometricError
            : Infinity;
        this.processVisibleBuildingTile(modelScene, geomErr);
      });

      tr.addEventListener('load-error', (e) => {
        console.warn('[PLATEAU] Tile load error:', (e as { url?: string })?.url);
      });

      if (this.webglRenderer) {
        tr.setCamera(this.streamingCamera);
        tr.setResolutionFromRenderer(this.streamingCamera, this.webglRenderer);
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
   * Process a newly visible PLATEAU building tile in local EUS world space:
   * 1) Index unique 20m building footprint cells so dynamic OSM handoff only fires on dense local tiles (never sparse L0-L3!).
   * 2) Calibrate height once using FLAT roadside buildings from dense leaf tiles only.
   * 3) Sanitize & strip any individual building (`_BATCHID`) that physically intrudes into the road.
   * 4) Notify listeners for live scene integrity auditing.
   */
  private processVisibleBuildingTile(modelScene: THREE.Object3D, geometricError: number): void {
    if (this.route.samples.length === 0) return;

    this.group.updateMatrixWorld(true);
    this.transformGroup.updateMatrixWorld(true);
    modelScene.updateMatrixWorld(true);

    // 1. Collect unique 20m XZ building footprint cells actually present in this tile
    const cellMap = new Map<string, { x: number; z: number }>();
    const vPos = new THREE.Vector3();
    modelScene.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh) || !obj.geometry) return;
      const posAttr = obj.geometry.getAttribute('position');
      if (!posAttr || posAttr.count < 3) return;
      const stride = Math.max(1, Math.floor(posAttr.count / 1200));
      for (let vi = 0; vi < posAttr.count; vi += stride) {
        vPos.fromBufferAttribute(posAttr, vi).applyMatrix4(obj.matrixWorld);
        if (!Number.isFinite(vPos.x + vPos.z)) continue;
        const gx = Math.floor(vPos.x / 20);
        const gz = Math.floor(vPos.z / 20);
        const k = `${gx},${gz}`;
        if (!cellMap.has(k)) {
          cellMap.set(k, { x: gx * 20 + 10, z: gz * 20 + 10 });
        }
      }
    });

    const cells = Array.from(cellMap.values());
    this.visibleBuildingTiles.set(modelScene, { geometricError, cells });

    // Force immediate coverage re-check on next update() frame so OSM handoff feels instant
    this.lastCoverageCheckMs = 0;

    // 2. One-shot non-cumulative height calibration from flat roadside buildings on dense leaf tiles only.
    // Never calibrate from sparse L0-L3 ancestor tiles (e.g. Yokohama 20-tower overview tiles)!
    const isDenseTile = geometricError <= 25 || cells.length >= 25;
    if (!this.calibrated && isDenseTile) {
      if (this.isTerrainReady && !this.isTerrainReady()) {
        this.pendingCalibrationScenes.set(modelScene, geometricError);
      } else {
        this.tryCalibrateFromFlatRoadside(modelScene, geometricError);
      }
    }

    // 3. Strip any PLATEAU building intruding into the drivable carriageway (once per tile scene),
    //    then enhance untextured building meshes with per-_BATCHID facade/roof colors & edge outlines.
    if (!this.sanitizedScenes.has(modelScene)) {
      this.sanitizedScenes.add(modelScene);
      const meshes: THREE.Mesh[] = [];
      modelScene.traverse((obj) => {
        if (obj instanceof THREE.Mesh) meshes.push(obj);
      });
      let removedHere = 0;
      for (let i = 0; i < meshes.length; i++) {
        const mesh = meshes[i];
        removedHere += sanitizeMeshRoadIntrusions(
          mesh,
          this.route.samples,
          0.55,
          this.roadIndex,
        );
        enhanceUntexturedPlateauBuildingMesh(mesh, this.sharedEdgeMaterial);
      }
      if (removedHere > 0) {
        this.sanitizedBuildingCount += removedHere;
      }
      this.onTilesChanged?.();
    }
  }

  private tryCalibrateFromFlatRoadside(modelScene: THREE.Object3D, geometricError = 0): void {
    if (geometricError > 25) return;
    const cellBottoms = new Map<string, { minY: number; groundY: number }>();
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
        let nearRoadY = 0;
        for (let si = 0; si < this.route.samples.length; si += 2) {
          const s = this.route.samples[si];
          const dx = vPos.x - s.x;
          const dz = vPos.z - s.z;
          const dSq = dx * dx + dz * dz;
          if (dSq < nearDistSq) {
            nearDistSq = dSq;
            nearRoadY = s.y ?? 0;
          }
        }

        // Only consider immediate roadside strip (8m..32m from road centerline)
        if (nearDistSq < 8 * 8 || nearDistSq > 32 * 32) continue;

        // CRITICAL: Exclude hillside / cliff buildings! Only calibrate off buildings on flat ground near road level.
        const terrainY = this.sampleTerrainHeight ? this.sampleTerrainHeight(vPos.x, vPos.z) : null;
        if (terrainY !== null && Math.abs(terrainY - nearRoadY) > 2.2) {
          continue;
        }
        const refGroundY = terrainY !== null ? Math.max(nearRoadY - 0.5, terrainY) : nearRoadY;

        const key = `${Math.floor(vPos.x / 8)},${Math.floor(vPos.z / 8)}`;
        const prev = cellBottoms.get(key);
        if (!prev || vPos.y < prev.minY) {
          cellBottoms.set(key, { minY: vPos.y, groundY: refGroundY });
        }
      }
    });

    const deltas: number[] = [];
    for (const c of cellBottoms.values()) {
      deltas.push(c.groundY - c.minY);
    }

    const correction = computeFlatRoadsideHeightCorrection(deltas);
    if (correction !== null) {
      this.calibrated = true;
      // Non-cumulative: compute from clean baseline (autoHeightCorrection starts at 0)
      this.autoHeightCorrection = correction;
      this.updateTransformMatrix();
      modelScene.updateMatrixWorld(true);
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.visibleBuildingTiles.clear();
    this.pendingCalibrationScenes.clear();
    for (const item of this.tilesets) {
      try {
        this.transformGroup.remove(item.renderer.group);
        item.renderer.dispose();
      } catch {
        // Ignore dispose errors during teardown
      }
    }
    this.tilesets.length = 0;
    this.sharedEdgeMaterial.dispose();
    if (this.dracoLoader) {
      this.dracoLoader.dispose();
      this.dracoLoader = null;
    }
  }
}
