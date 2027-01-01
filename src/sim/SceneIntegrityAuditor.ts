import * as THREE from 'three';
import type { RouteSample, SurroundingRoadWay } from '../types/sim';
import { headingFromDelta, rightFromHeading } from '../services/geoProjection';

export interface SceneIntegrityReport {
  timestampMs: number;
  passed: boolean;
  /** Number of road/sidewalk test points where terrain rises above road surface (0 = healthy) */
  terrainOcclusionCount: number;
  maxTerrainOcclusionMeters: number;
  /** Number of geometry triangles/cells intruding into the 3D drivable carriageway tunnel (0 = healthy) */
  roadIntrusionCount: number;
  /** Number of PLATEAU buildings automatically stripped by road-corridor sanitizer */
  sanitizedPlateauBuildings: number;
  /** Number of roadside building footprints hovering > 1.8m above the terrain beneath them */
  floatingBuildingCount: number;
  checkedBuildingCount: number;
  maxBuildingFloatMeters: number;
  warnings: string[];
}

export interface SceneAuditInput {
  samples: RouteSample[];
  surroundingRoads?: SurroundingRoadWay[];
  sampleTerrainHeight: (x: number, z: number) => number | null;
  buildingRoots: THREE.Object3D[];
  sanitizedPlateauBuildings?: number;
  /** Optional focus position (vehicle XZ) to keep runtime audits fast within 180m */
  focusXZ?: { x: number; z: number };
  focusRadiusMeters?: number;
}

/**
 * Audit a 3D driving simulator scene for the three critical geometric defects:
 *   1) Terrain triangles protruding above the paved road or sidewalk surface (including surrounding carriageways)
 *   2) Buildings / mystery solids intruding into the 3D drivable carriageway envelope (0.15m..4.2m)
 *   3) Roadside buildings floating (> 1.8m) above the ground terrain beneath them
 *
 * Designed to run both in Vitest CI invariant suites and lazily at runtime (zero per-frame cost).
 */
export function runSceneIntegrityAudit(input: SceneAuditInput): SceneIntegrityReport {
  const {
    samples,
    surroundingRoads,
    sampleTerrainHeight,
    buildingRoots,
    sanitizedPlateauBuildings = 0,
    focusXZ,
    focusRadiusMeters = 220,
  } = input;

  const focusRSq = focusRadiusMeters * focusRadiusMeters;
  const activeSamples = focusXZ
    ? samples.filter(
        (s) =>
          (s.x - focusXZ.x) * (s.x - focusXZ.x) + (s.z - focusXZ.z) * (s.z - focusXZ.z) <=
          focusRSq,
      )
    : samples;

  const evalSamples = activeSamples.length >= 2 ? activeSamples : samples;

  // 1. Road Surface vs Terrain Occlusion Check
  let terrainOcclusionCount = 0;
  let maxTerrainOcclusionMeters = 0;

  for (let i = 0; i < evalSamples.length; i++) {
    const s = evalSamples[i];
    const roadY = s.y ?? 0;
    const { rx, rz } = rightFromHeading(s.heading);
    const halfW = s.roadWidth * 0.5;
    const sw = s.hasSidewalk ? 1.8 : 0.6;
    const offsets = [0, -halfW, halfW, -(halfW + sw), halfW + sw];

    for (const d of offsets) {
      const px = s.x + rx * d;
      const pz = s.z + rz * d;
      const ty = sampleTerrainHeight(px, pz);
      if (ty === null) continue;
      // Road asphalt sits at roadY + 0.02, sidewalk at roadY + 0.08 -> terrain must stay below roadY - 0.04
      const excess = ty - (roadY - 0.04);
      if (excess > 0) {
        terrainOcclusionCount++;
        if (excess > maxTerrainOcclusionMeters) maxTerrainOcclusionMeters = excess;
      }
    }
  }

  // Also check surrounding opposite carriageways & real cross streets inside focus radius
  if (surroundingRoads && surroundingRoads.length > 0) {
    for (const way of surroundingRoads) {
      const pts = way.points;
      const halfW = way.roadWidth * 0.5;
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        const mx = (a.x + b.x) * 0.5;
        const mz = (a.z + b.z) * 0.5;
        if (focusXZ) {
          const dx = mx - focusXZ.x;
          const dz = mz - focusXZ.z;
          if (dx * dx + dz * dz > focusRSq) continue;
        }
        const my = (a.y + b.y) * 0.5;
        const hdg = headingFromDelta(b.x - a.x, b.z - a.z);
        const { rx, rz } = rightFromHeading(hdg);
        for (const d of [0, -halfW * 0.85, halfW * 0.85]) {
          const ty = sampleTerrainHeight(mx + rx * d, mz + rz * d);
          if (ty === null) continue;
          const excess = ty - (my - 0.04);
          if (excess > 0) {
            terrainOcclusionCount++;
            if (excess > maxTerrainOcclusionMeters) maxTerrainOcclusionMeters = excess;
          }
        }
      }
    }
  }

  // 2. Drivable Carriageway Intrusion Check & 3. Building Grounding (No-Float) Check
  const intrudingCells = new Set<string>();
  const buildingCells = new Map<string, { minY: number; maxY: number; groundY: number }>();
  const va = new THREE.Vector3();
  const vb = new THREE.Vector3();
  const vc = new THREE.Vector3();

  const findNearestSample = (x: number, z: number) => {
    let bestDistSq = Infinity;
    let best: RouteSample | null = null;
    for (let i = 0; i < evalSamples.length; i++) {
      const s = evalSamples[i];
      const dx = x - s.x;
      const dz = z - s.z;
      const dSq = dx * dx + dz * dz;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        best = s;
      }
    }
    return { dist: Math.sqrt(bestDistSq), sample: best };
  };

  const instMat = new THREE.Matrix4();
  const instWorld = new THREE.Matrix4();
  const instPos = new THREE.Vector3();

  for (const root of buildingRoots) {
    if (!root || !root.visible) continue;
    root.updateMatrixWorld(true);

    root.traverse((obj) => {
      if (!obj.visible || !(obj instanceof THREE.Mesh) || !obj.geometry) return;

      // Properly audit THREE.InstancedMesh using each instance's world transform rather than
      // evaluating the un-instanced base geometry sitting at world origin (0, 0, 0)!
      if (obj instanceof THREE.InstancedMesh) {
        const count = obj.count;
        for (let k = 0; k < count; k++) {
          obj.getMatrixAt(k, instMat);
          instWorld.multiplyMatrices(obj.matrixWorld, instMat);
          instPos.setFromMatrixPosition(instWorld);
          if (!Number.isFinite(instPos.x + instPos.y + instPos.z)) continue;
          if (focusXZ) {
            const fdx = instPos.x - focusXZ.x;
            const fdz = instPos.z - focusXZ.z;
            if (fdx * fdx + fdz * fdz > focusRSq) continue;
          }
          const { dist, sample } = findNearestSample(instPos.x, instPos.z);
          if (!sample) continue;
          const roadY = sample.y ?? 0;
          if (
            dist < sample.roadWidth * 0.5 + 0.15 &&
            instPos.y < roadY + 4.2 &&
            instPos.y > roadY - 0.5
          ) {
            intrudingCells.add(`${Math.floor(instPos.x / 4)},${Math.floor(instPos.z / 4)}`);
          }
        }
        return;
      }

      const posAttr = obj.geometry.getAttribute('position');
      if (!posAttr || posAttr.count < 3) return;

      const idxAttr = obj.geometry.getIndex();
      const triCount = idxAttr ? Math.floor(idxAttr.count / 3) : Math.floor(posAttr.count / 3);
      if (triCount === 0) return;

      // Keep runtime audit sub-millisecond even on huge urban tiles
      const triStride = Math.max(1, Math.floor(triCount / 2500));

      for (let t = 0; t < triCount; t += triStride) {
        const i0 = idxAttr ? idxAttr.getX(t * 3) : t * 3;
        const i1 = idxAttr ? idxAttr.getX(t * 3 + 1) : t * 3 + 1;
        const i2 = idxAttr ? idxAttr.getX(t * 3 + 2) : t * 3 + 2;

        va.fromBufferAttribute(posAttr, i0).applyMatrix4(obj.matrixWorld);
        vb.fromBufferAttribute(posAttr, i1).applyMatrix4(obj.matrixWorld);
        vc.fromBufferAttribute(posAttr, i2).applyMatrix4(obj.matrixWorld);

        // Skip degenerate collapsed triangles (already sanitized!)
        if (va.distanceToSquared(vb) < 1e-6 || vb.distanceToSquared(vc) < 1e-6) continue;

        const cx = (va.x + vb.x + vc.x) / 3;
        const cy = (va.y + vb.y + vc.y) / 3;
        const cz = (va.z + vb.z + vc.z) / 3;
        if (!Number.isFinite(cx + cy + cz)) continue;

        if (focusXZ) {
          const fdx = cx - focusXZ.x;
          const fdz = cz - focusXZ.z;
          if (fdx * fdx + fdz * fdz > focusRSq) continue;
        }

        const { dist, sample } = findNearestSample(cx, cz);
        if (!sample || dist > 110) continue;

        const roadY = sample.y ?? 0;

        // Check 2: Drivable carriageway tunnel intrusion (strictly inside carriageway width, height 0.15m..4.2m)
        const minTriY = Math.min(va.y, vb.y, vc.y);
        const maxTriY = Math.max(va.y, vb.y, vc.y);
        if (
          dist < sample.roadWidth * 0.5 + 0.15 &&
          minTriY < roadY + 4.2 &&
          maxTriY > roadY + 0.15
        ) {
          intrudingCells.add(`${Math.floor(cx / 4)},${Math.floor(cz / 4)}`);
        }

        // Check 3: Building footprint grounding (bin into 10m cells outside the road)
        if (dist >= sample.roadWidth * 0.5 + 1.5 && dist <= 90) {
          const gy = sampleTerrainHeight(cx, cz);
          if (gy !== null) {
            const cellKey = `${Math.floor(cx / 10)},${Math.floor(cz / 10)}`;
            const existing = buildingCells.get(cellKey);
            if (!existing) {
              buildingCells.set(cellKey, { minY: minTriY, maxY: maxTriY, groundY: gy });
            } else {
              if (minTriY < existing.minY) existing.minY = minTriY;
              if (maxTriY > existing.maxY) existing.maxY = maxTriY;
            }
          }
        }
      }
    });
  }

  let checkedBuildingCount = 0;
  let floatingBuildingCount = 0;
  let maxBuildingFloatMeters = 0;

  for (const cell of buildingCells.values()) {
    // Only count real buildings (>= 2.5m tall) so thin rooftop/canopy slivers aren't false positives
    if (cell.maxY - cell.minY < 2.5) continue;
    checkedBuildingCount++;
    const floatGap = cell.minY - cell.groundY;
    if (floatGap > 1.8) {
      floatingBuildingCount++;
      if (floatGap > maxBuildingFloatMeters) maxBuildingFloatMeters = floatGap;
    }
  }

  const warnings: string[] = [];
  if (terrainOcclusionCount > 0) {
    warnings.push(
      `地形の道路被さり: ${terrainOcclusionCount}点 (最大 +${maxTerrainOcclusionMeters.toFixed(2)}m)`,
    );
  }
  if (intrudingCells.size > 0) {
    warnings.push(`車道侵入立体: ${intrudingCells.size}箇所`);
  }
  if (floatingBuildingCount > 0) {
    warnings.push(
      `宙浮き建物: ${floatingBuildingCount}/${checkedBuildingCount}区画 (最大 +${maxBuildingFloatMeters.toFixed(1)}m)`,
    );
  }

  return {
    timestampMs: Date.now(),
    passed:
      terrainOcclusionCount === 0 &&
      intrudingCells.size === 0 &&
      floatingBuildingCount === 0,
    terrainOcclusionCount,
    maxTerrainOcclusionMeters,
    roadIntrusionCount: intrudingCells.size,
    sanitizedPlateauBuildings,
    floatingBuildingCount,
    checkedBuildingCount,
    maxBuildingFloatMeters,
    warnings,
  };
}
