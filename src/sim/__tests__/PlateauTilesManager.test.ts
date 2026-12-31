import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  computeFlatRoadsideHeightCorrection,
  sanitizeMeshRoadIntrusions,
} from '../PlateauTilesManager';
import type { RouteSample } from '../../types/sim';

function makeStraightSamples(): RouteSample[] {
  const samples: RouteSample[] = [];
  for (let i = 0; i <= 20; i++) {
    samples.push({
      s: i * 5,
      x: 0,
      z: -i * 5,
      y: 0,
      grade: 0,
      heading: 0,
      curvature: 0,
      lat: 35.66 + i * 0.000045,
      lng: 139.55,
      roadWidth: 8.0,
      lanes: 2,
      speedLimit: 40,
      category: 'arterial',
      yellowCenterLine: false,
      hasSidewalk: true,
    });
  }
  return samples;
}

/** Build a merged indexed BufferGeometry of axis-aligned boxes tagged with `_BATCHID`. */
function buildBatchedBoxMesh(
  boxes: Array<{ batchId: number; cx: number; cy: number; cz: number; w: number; h: number; d: number }>,
): THREE.Mesh {
  const positions: number[] = [];
  const batchIds: number[] = [];
  const indices: number[] = [];

  for (const b of boxes) {
    const geo = new THREE.BoxGeometry(b.w, b.h, b.d);
    geo.translate(b.cx, b.cy, b.cz);
    const pos = geo.getAttribute('position') as THREE.BufferAttribute;
    const idx = geo.getIndex()!;
    const baseVertex = positions.length / 3;

    for (let i = 0; i < pos.count; i++) {
      positions.push(pos.getX(i), pos.getY(i), pos.getZ(i));
      batchIds.push(b.batchId);
    }
    for (let i = 0; i < idx.count; i++) {
      indices.push(baseVertex + idx.getX(i));
    }
    geo.dispose();
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  merged.setAttribute('_BATCHID', new THREE.Float32BufferAttribute(batchIds, 1));
  merged.setIndex(indices);
  return new THREE.Mesh(merged, new THREE.MeshBasicMaterial());
}

function countNonDegenerateTrianglesByBatch(mesh: THREE.Mesh): Map<number, number> {
  const pos = mesh.geometry.getAttribute('position') as THREE.BufferAttribute;
  const batch = mesh.geometry.getAttribute('_BATCHID') as THREE.BufferAttribute;
  const idx = mesh.geometry.getIndex()!;
  const counts = new Map<number, number>();
  const va = new THREE.Vector3();
  const vb = new THREE.Vector3();
  const vc = new THREE.Vector3();

  for (let t = 0; t < idx.count / 3; t++) {
    const i0 = idx.getX(t * 3);
    const i1 = idx.getX(t * 3 + 1);
    const i2 = idx.getX(t * 3 + 2);
    va.fromBufferAttribute(pos, i0);
    vb.fromBufferAttribute(pos, i1);
    vc.fromBufferAttribute(pos, i2);
    if (va.distanceToSquared(vb) < 1e-6 || vb.distanceToSquared(vc) < 1e-6) continue;
    const id = Math.round(batch.getX(i0));
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

describe('PlateauTilesManager road sanitizer & flat-roadside calibration', () => {
  it('strips only the individual _BATCHID building intruding into the road while preserving roadside buildings and overhead bridges', () => {
    const samples = makeStraightSamples();
    const mesh = buildBatchedBoxMesh([
      // Batch 0: intruding solid sitting right on the roadway (x=0, y=0..6, z=-30)
      { batchId: 0, cx: 0, cy: 3, cz: -30, w: 6, h: 6, d: 6 },
      // Batch 1: valid roadside building safely outside roadway (x=14, y=0..10, z=-30)
      { batchId: 1, cx: 14, cy: 5, cz: -30, w: 8, h: 10, d: 8 },
      // Batch 2: overhead pedestrian deck / bridge crossing at y=5.5..7.5 (> 4.4m clearance)
      { batchId: 2, cx: 0, cy: 6.5, cz: -60, w: 12, h: 2, d: 4 },
    ]);

    const removed = sanitizeMeshRoadIntrusions(mesh, samples, 0.55);
    expect(removed).toBe(1);

    const remaining = countNonDegenerateTrianglesByBatch(mesh);
    expect(remaining.get(0) ?? 0).toBe(0);
    expect(remaining.get(1) ?? 0).toBe(12);
    expect(remaining.get(2) ?? 0).toBe(12);
  });

  it('computes safe non-cumulative correction on flat ground and rejects noisy hillside deltas', () => {
    // Tight flat roadside consensus (+2.1m residual) -> accepted
    const flat = computeFlatRoadsideHeightCorrection([2.0, 2.1, 2.2, 1.9, 2.3]);
    expect(flat).not.toBeNull();
    expect(flat!).toBeCloseTo(2.1, 1);

    // Sub-threshold noise (< 0.45m) -> no correction needed
    expect(computeFlatRoadsideHeightCorrection([0.1, 0.2, -0.1, 0.3])).toBeNull();

    // Noisy hillside/cliff buildings (huge IQR) -> rejected so city never floats
    expect(computeFlatRoadsideHeightCorrection([-12, -2, 1, 8, 16])).toBeNull();

    // Missing-geoid dataset (~36m shift with tight consensus across >= 8 buildings) -> accepted
    const geoidJump = computeFlatRoadsideHeightCorrection([
      -36.4, -36.8, -36.2, -37.0, -36.5, -36.7, -36.1, -36.6,
    ]);
    expect(geoidJump).not.toBeNull();
    expect(geoidJump!).toBeCloseTo(-36.5, 0);

    // Too few buildings for a 36m jump (< 8) -> rejected safely
    expect(computeFlatRoadsideHeightCorrection([-36.5, -36.6, -36.4, -36.7])).toBeNull();
  });
});
