import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { runSceneIntegrityAudit } from '../SceneIntegrityAuditor';
import type { RouteSample } from '../../types/sim';

function makeSamples(): RouteSample[] {
  const out: RouteSample[] = [];
  for (let i = 0; i <= 16; i++) {
    out.push({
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
  return out;
}

function makeBox(cx: number, cy: number, cz: number, w: number, h: number, d: number): THREE.Mesh {
  const geo = new THREE.BoxGeometry(w, h, d);
  const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial());
  mesh.position.set(cx, cy, cz);
  return mesh;
}

describe('SceneIntegrityAuditor', () => {
  it('passes a clean scene with recessed terrain and properly grounded roadside buildings', () => {
    const root = new THREE.Group();
    // Roadside building grounded at y = -0.5..9.5 on terrain y = -0.45
    root.add(makeBox(15, 4.5, -40, 8, 10, 8));
    // Overhead bridge crossing at y = 5.5..7.0 (above 4.2m vehicle tunnel)
    root.add(makeBox(0, 6.25, -50, 12, 1.5, 4));

    const report = runSceneIntegrityAudit({
      samples: makeSamples(),
      sampleTerrainHeight: () => -0.45,
      buildingRoots: [root],
    });

    expect(report.passed).toBe(true);
    expect(report.terrainOcclusionCount).toBe(0);
    expect(report.roadIntrusionCount).toBe(0);
    expect(report.floatingBuildingCount).toBe(0);
    expect(report.checkedBuildingCount).toBeGreaterThan(0);
    expect(report.warnings).toHaveLength(0);
  });

  it('detects terrain protruding over the road surface', () => {
    const report = runSceneIntegrityAudit({
      samples: makeSamples(),
      sampleTerrainHeight: (_x, z) => (z < -30 && z > -50 ? 0.6 : -0.45),
      buildingRoots: [],
    });

    expect(report.passed).toBe(false);
    expect(report.terrainOcclusionCount).toBeGreaterThan(0);
    expect(report.maxTerrainOcclusionMeters).toBeGreaterThan(0.5);
  });

  it('detects a mystery solid sitting directly on the drivable carriageway', () => {
    const root = new THREE.Group();
    // Intruding box right in the middle of the lane at y=0..4
    root.add(makeBox(0, 2, -35, 5, 4, 5));

    const report = runSceneIntegrityAudit({
      samples: makeSamples(),
      sampleTerrainHeight: () => -0.45,
      buildingRoots: [root],
    });

    expect(report.passed).toBe(false);
    expect(report.roadIntrusionCount).toBeGreaterThan(0);
  });

  it('detects roadside buildings floating high above the terrain', () => {
    const root = new THREE.Group();
    // Building bottom at y = +8.0 while terrain beneath is y = -0.45 -> +8.45m float!
    root.add(makeBox(18, 13, -40, 8, 10, 8));

    const report = runSceneIntegrityAudit({
      samples: makeSamples(),
      sampleTerrainHeight: () => -0.45,
      buildingRoots: [root],
    });

    expect(report.passed).toBe(false);
    expect(report.floatingBuildingCount).toBeGreaterThan(0);
    expect(report.maxBuildingFloatMeters).toBeGreaterThan(7.5);
  });

  it('audits THREE.InstancedMesh at true per-instance world positions instead of base origin (0,0,0)', () => {
    const root = new THREE.Group();
    const inst = new THREE.InstancedMesh(
      new THREE.IcosahedronGeometry(1.0, 1),
      new THREE.MeshBasicMaterial(),
      2,
    );
    const m = new THREE.Matrix4();
    // Both instances are safely off-road at x=16 and x=-16
    m.makeTranslation(16, 3, -20);
    inst.setMatrixAt(0, m);
    m.makeTranslation(-16, 3, -40);
    inst.setMatrixAt(1, m);
    inst.instanceMatrix.needsUpdate = true;
    root.add(inst);

    const cleanReport = runSceneIntegrityAudit({
      samples: makeSamples(),
      sampleTerrainHeight: () => -0.45,
      buildingRoots: [root],
    });
    expect(cleanReport.passed).toBe(true);
    expect(cleanReport.roadIntrusionCount).toBe(0);

    // Now move instance 1 directly onto the drivable roadway at (0, 2, -25) -> MUST be caught!
    m.makeTranslation(0, 2, -25);
    inst.setMatrixAt(1, m);
    inst.instanceMatrix.needsUpdate = true;

    const dirtyReport = runSceneIntegrityAudit({
      samples: makeSamples(),
      sampleTerrainHeight: () => -0.45,
      buildingRoots: [root],
    });
    expect(dirtyReport.passed).toBe(false);
    expect(dirtyReport.roadIntrusionCount).toBe(1);
  });
});
