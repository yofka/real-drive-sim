import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import type { BuildingFootprint } from '../../types/sim';
import {
  buildDetailedBuildingsGroup,
  computePolygonObb,
  createGabledRoofGeometry,
  createHippedRoofGeometry,
  createSkillionRoofGeometry,
} from '../OsmBuildingMeshFactory';

describe('OsmBuildingMeshFactory', () => {
  it('computes a tight oriented bounding box for a rotated rectangular OSM polygon', () => {
    const angle = Math.PI / 6; // 30 deg
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const raw: Array<[number, number]> = [
      [-6, -3],
      [6, -3],
      [6, 3],
      [-6, 3],
    ];
    const rotated = raw.map(([u, v]) => ({
      x: u * cos - v * sin + 2,
      z: u * sin + v * cos - 1,
    }));

    const obb = computePolygonObb(rotated);
    expect(obb.length).toBeCloseTo(12, 1);
    expect(obb.width).toBeCloseTo(6, 1);
    expect(obb.cx).toBeCloseTo(2, 1);
    expect(obb.cz).toBeCloseTo(-1, 1);
  });

  it('builds valid merged geometries for all roof shapes, canopies, and polygonal footprints', () => {
    expect(createGabledRoofGeometry(10, 6, 2.5).getAttribute('position').count).toBeGreaterThan(0);
    expect(createHippedRoofGeometry(10, 6, 2.5).getAttribute('position').count).toBeGreaterThan(0);
    expect(createSkillionRoofGeometry(10, 6, 2.0).getAttribute('position').count).toBeGreaterThan(0);

    const buildings: BuildingFootprint[] = [
      {
        id: 'b_gabled',
        x: 10,
        y: 0,
        z: -20,
        width: 8,
        depth: 10,
        height: 8.5,
        rotation: 0.2,
        kind: 'house',
        colorSeed: 0.2,
        roofShape: 'gabled',
        polygon: [
          { x: -4, z: -5 },
          { x: 4, z: -5 },
          { x: 4, z: 5 },
          { x: -4, z: 5 },
        ],
      },
      {
        id: 'b_hipped',
        x: -12,
        y: 1,
        z: -35,
        width: 9,
        depth: 7,
        height: 9,
        rotation: 0,
        kind: 'temple',
        colorSeed: 0.4,
        roofShape: 'hipped',
      },
      {
        id: 'b_dome',
        x: 22,
        y: 0,
        z: -50,
        width: 14,
        depth: 14,
        height: 16,
        rotation: 0,
        kind: 'office',
        colorSeed: 0.7,
        roofShape: 'dome',
        wallMaterial: 'glass',
      },
      {
        id: 'b_canopy',
        x: 15,
        y: 0,
        z: -65,
        width: 12,
        depth: 8,
        height: 5,
        rotation: 0,
        kind: 'canopy',
        colorSeed: 0.5,
        minHeight: 4,
      },
      {
        id: 'b_flat_tower',
        x: -20,
        y: 2,
        z: -80,
        width: 15,
        depth: 12,
        height: 28,
        rotation: 0.1,
        kind: 'apartment',
        colorSeed: 0.9,
        roofShape: 'flat',
      },
    ];

    const group = buildDetailedBuildingsGroup(buildings, 'night', false);
    const meshes: THREE.Mesh[] = [];
    group.traverse((obj) => {
      if (obj instanceof THREE.Mesh) meshes.push(obj);
    });
    expect(meshes.length).toBeGreaterThan(0);
    for (const m of meshes) {
      const pos = m.geometry.getAttribute('position');
      expect(pos.count).toBeGreaterThan(0);
    }
  });
});
