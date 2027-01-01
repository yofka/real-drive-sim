import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  computeDynamicOsmHandoff,
  computeFlatRoadsideHeightCorrection,
  enhanceUntexturedPlateauBuildingMesh,
  evaluatePlateauLocalCoverage,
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

  it('rejects sparse distant ancestor tiles (Yokohama L0-L3) and accepts dense local leaf tiles (L4)', () => {
    const focus = { x: 0, z: -200 };

    // Sparse L0-L3 ancestor tile (geometricError = 120, only distant landmark towers 600m-2500m away + 1 cell nearby)
    const sparseAncestor = [
      {
        geometricError: 120,
        cells: [
          { x: 10, z: -210 },
          { x: 800, z: -900 },
          { x: -1200, z: 400 },
          { x: 1500, z: -1800 },
        ],
      },
    ];
    const sparseResult = evaluatePlateauLocalCoverage(sparseAncestor, focus, 180);
    expect(sparseResult.activeLeafBuildingTiles).toBe(0);
    expect(sparseResult.localBuildingCells).toBe(1);
    expect(sparseResult.hasDenseLocalCoverage).toBe(false);

    // Dense L4 leaf tile (geometricError = 0, >= 4 occupied 20m cells around Izumicho intersection)
    const denseLeaf = [
      {
        geometricError: 0,
        cells: [
          { x: -30, z: -190 },
          { x: 30, z: -190 },
          { x: -30, z: -230 },
          { x: 30, z: -230 },
          { x: 50, z: -250 },
        ],
      },
    ];
    const denseResult = evaluatePlateauLocalCoverage(denseLeaf, focus, 180);
    expect(denseResult.activeLeafBuildingTiles).toBe(1);
    expect(denseResult.localBuildingCells).toBe(5);
    expect(denseResult.hasDenseLocalCoverage).toBe(true);
  });

  it('applies immediate PLATEAU activation and 1.2s hysteresis before OSM fallback across tile boundaries', () => {
    // Initially OSM fallback (false) -> dense coverage arrives -> immediate switch to PLATEAU
    const s1 = computeDynamicOsmHandoff(false, true, 1000, null, 1200);
    expect(s1).toEqual({ plateauActive: true, lowCoverageSinceMs: null });

    // Crosses L4 tile boundary -> coverage briefly drops at t=2000 -> hold PLATEAU
    const s2 = computeDynamicOsmHandoff(true, false, 2000, null, 1200);
    expect(s2).toEqual({ plateauActive: true, lowCoverageSinceMs: 2000 });

    // Still within 1.2s hysteresis window at t=2900 -> keep PLATEAU
    const s3 = computeDynamicOsmHandoff(true, false, 2900, s2.lowCoverageSinceMs, 1200);
    expect(s3).toEqual({ plateauActive: true, lowCoverageSinceMs: 2000 });

    // Past 1.2s hysteresis window at t=3250 -> fall back to OSM buildings
    const s4 = computeDynamicOsmHandoff(true, false, 3250, s3.lowCoverageSinceMs, 1200);
    expect(s4).toEqual({ plateauActive: false, lowCoverageSinceMs: null });

    // If coverage recovers before 1.2s -> resets timer cleanly
    const s5 = computeDynamicOsmHandoff(true, true, 2800, s2.lowCoverageSinceMs, 1200);
    expect(s5).toEqual({ plateauActive: true, lowCoverageSinceMs: null });
  });

  it('colors untextured PLATEAU buildings per _BATCHID with darker roofs and crisp outlines while skipping sanitized intrusions and textured meshes', () => {
    const samples = makeStraightSamples();
    const mesh = buildBatchedBoxMesh([
      // Batch 0: intruding into the road -> will be stripped by sanitizeMeshRoadIntrusions
      { batchId: 0, cx: 0, cy: 3, cz: -30, w: 6, h: 6, d: 6 },
      // Batch 1 & Batch 2: adjacent untextured roadside buildings
      { batchId: 1, cx: 14, cy: 5, cz: -30, w: 8, h: 10, d: 8 },
      { batchId: 2, cx: 24, cy: 6, cz: -30, w: 8, h: 12, d: 8 },
    ]);
    mesh.material = new THREE.MeshStandardMaterial({ color: 0xffffff });
    mesh.geometry.computeVertexNormals();

    expect(sanitizeMeshRoadIntrusions(mesh, samples, 0.55)).toBe(1);
    expect(enhanceUntexturedPlateauBuildingMesh(mesh)).toBe(true);

    const mat = mesh.material as THREE.MeshStandardMaterial;
    expect(mat.vertexColors).toBe(true);

    const colorAttr = mesh.geometry.getAttribute('color') as THREE.BufferAttribute;
    const normAttr = mesh.geometry.getAttribute('normal') as THREE.BufferAttribute;
    const batchAttr = mesh.geometry.getAttribute('_BATCHID') as THREE.BufferAttribute;
    expect(colorAttr).toBeDefined();

    // Verify distinct buildings (batch 1 vs batch 2) receive distinct wall luminance/RGB
    // and roof vertices (normal.y > 0.62) are darker than wall vertices on the same building
    let b1WallLum = -1;
    let b1RoofLum = -1;
    let b2WallLum = -1;
    for (let i = 0; i < colorAttr.count; i++) {
      const bid = Math.round(batchAttr.getX(i));
      const ny = normAttr.getY(i);
      const lum = colorAttr.getX(i) * 0.299 + colorAttr.getY(i) * 0.587 + colorAttr.getZ(i) * 0.114;
      if (bid === 1 && Math.abs(ny) < 0.2 && b1WallLum < 0) b1WallLum = lum;
      if (bid === 1 && ny > 0.8 && b1RoofLum < 0) b1RoofLum = lum;
      if (bid === 2 && Math.abs(ny) < 0.2 && b2WallLum < 0) b2WallLum = lum;
    }
    expect(b1WallLum).toBeGreaterThan(0);
    expect(b1RoofLum).toBeGreaterThan(0);
    expect(b1RoofLum).toBeLessThan(b1WallLum * 0.8);
    expect(Math.abs(b1WallLum - b2WallLum)).toBeGreaterThan(0.01);

    // Outline LineSegments child exists and has ZERO vertices inside the sanitized road intrusion (x ~ 0)
    const outline = mesh.children.find((c) => c instanceof THREE.LineSegments) as THREE.LineSegments | undefined;
    expect(outline).toBeDefined();
    const edgePos = outline!.geometry.getAttribute('position') as THREE.BufferAttribute;
    expect(edgePos.count).toBeGreaterThan(0);
    for (let i = 0; i < edgePos.count; i++) {
      expect(Math.abs(edgePos.getX(i))).toBeGreaterThan(8.0);
    }

    // Photo-textured meshes (mat.map present) MUST be preserved untouched
    const texMesh = buildBatchedBoxMesh([{ batchId: 5, cx: 14, cy: 5, cz: -50, w: 8, h: 10, d: 8 }]);
    const texMat = new THREE.MeshStandardMaterial({ map: new THREE.Texture() });
    texMesh.material = texMat;
    expect(enhanceUntexturedPlateauBuildingMesh(texMesh)).toBe(false);
    expect(texMat.vertexColors).toBe(false);
    expect(texMesh.children).toHaveLength(0);
  });
});


