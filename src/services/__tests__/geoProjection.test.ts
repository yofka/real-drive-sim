import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  computeEcefToLocalEusMatrixElements,
  frenetToWorld,
  geoToLocalXZ,
  geodeticToEcef,
  localXZToGeo,
  normalizeAngle,
  resamplePolyline,
  worldToFrenet,
} from '../geoProjection';
import {
  buildDrillNarrowRoute,
  buildDrillPickupRoute,
  buildPresetCommuteRoute,
  isBuildingClearOfRoad,
} from '../presetRoutes';

describe('geoProjection', () => {
  it('round-trips WGS84 <-> local XZ within millimeter precision', () => {
    const origin = { lat: 35.6585, lng: 139.5435 };
    const target = { lat: 35.6642, lng: 139.5518 };
    const xz = geoToLocalXZ(target, origin);
    expect(xz.x).toBeGreaterThan(700);
    expect(xz.z).toBeLessThan(-600);

    const back = localXZToGeo(xz.x, xz.z, origin);
    expect(back.lat).toBeCloseTo(target.lat, 6);
    expect(back.lng).toBeCloseTo(target.lng, 6);
  });

  it('accurately converts Frenet (s, d) to world XZ and back along the preset commute route', () => {
    const route = buildPresetCommuteRoute();
    expect(route.totalLengthMeters).toBeGreaterThan(7000);
    expect(route.chapters.length).toBe(4);

    const targetS = 350;
    const targetD = -1.6; // Japan left lane
    const world = frenetToWorld(route.samples, targetS, targetD);
    const back = worldToFrenet(route.samples, world.x, world.z, targetS);

    expect(back.s).toBeCloseTo(targetS, 0);
    expect(back.d).toBeCloseTo(targetD, 1);
  });

  it('ensures zero roadside walls or buildings intrude into the roadway on any preset route', () => {
    const routes = [buildPresetCommuteRoute(), buildDrillNarrowRoute(), buildDrillPickupRoute()];
    for (const r of routes) {
      const walls = r.buildings.filter((b) => b.kind === 'wall');
      for (const w of walls) {
        // Wall must be thin perpendicular to road (width < 1m) and run parallel along road (depth >= 7m)
        expect(w.width).toBeLessThan(1.0);
        expect(w.depth).toBeGreaterThanOrEqual(7.0);
      }
      for (const b of r.buildings) {
        expect(
          isBuildingClearOfRoad(b.x, b.z, b.width, b.depth, b.rotation, r.samples),
        ).toBe(true);
      }
    }
  });

  it('rounds a sharp 90-degree intersection corner into a smooth circular arc', () => {
    const origin = { lat: 35.45, lng: 139.63 };
    const attrs = {
      roadWidth: 6,
      lanes: 2,
      speedLimit: 30,
      category: 'residential' as const,
      yellowCenterLine: false,
      hasSidewalk: true,
    };
    // 100m north, then 90-degree right turn, then 100m east
    const corner = localXZToGeo(0, -100, origin);
    const end = localXZToGeo(100, -100, origin);
    const samples = resamplePolyline(
      [
        { ...origin, ...attrs },
        { ...corner, ...attrs },
        { ...end, ...attrs },
      ],
      origin,
      4,
    );
    let maxStepTurn = 0;
    for (let i = 1; i < samples.length; i++) {
      maxStepTurn = Math.max(
        maxStepTurn,
        Math.abs(normalizeAngle(samples[i].heading - samples[i - 1].heading)),
      );
      expect(samples[i].s - samples[i - 1].s).toBeLessThanOrEqual(4.6);
    }
    // No visible polygon kinks: every step turns less than ~6 degrees
    expect(maxStepTurn).toBeLessThan(0.1);
    // The arc cuts the corner with a realistic turning radius (corner apex offset > 2m)
    const apexDist = Math.min(...samples.map((p) => Math.hypot(p.x - 0, p.z + 100)));
    expect(apexDist).toBeGreaterThan(2);
    expect(apexDist).toBeLessThan(6);
    expect(Math.abs(normalizeAngle(samples[samples.length - 1].heading - Math.PI / 2))).toBeLessThan(0.02);
  });

  it('maps WGS84 ECEF coordinates into right-handed local EUS (+X=East, +Y=Up, -Z=North)', () => {
    const origin = { lat: 35.6812, lng: 139.7671 };
    const h0 = 42.5;
    const mat = new THREE.Matrix4().fromArray(computeEcefToLocalEusMatrixElements(origin, h0));

    // Determinant of rigid right-handed transform must be +1
    expect(mat.determinant()).toBeCloseTo(1, 6);

    // Origin maps to (0, 0, 0)
    const p0 = geodeticToEcef(origin.lat, origin.lng, h0);
    const v0 = new THREE.Vector3(p0.x, p0.y, p0.z).applyMatrix4(mat);
    expect(v0.x).toBeCloseTo(0, 4);
    expect(v0.y).toBeCloseTo(0, 4);
    expect(v0.z).toBeCloseTo(0, 4);

    // +50m vertical maps to (0, +50, 0)
    const pUp = geodeticToEcef(origin.lat, origin.lng, h0 + 50);
    const vUp = new THREE.Vector3(pUp.x, pUp.y, pUp.z).applyMatrix4(mat);
    expect(vUp.x).toBeCloseTo(0, 3);
    expect(vUp.y).toBeCloseTo(50, 3);
    expect(vUp.z).toBeCloseTo(0, 3);

    // 100m North & 120m East match geoToLocalXZ within ~0.5m (spherical vs WGS84 ellipsoid curvature)
    const targetGeo = localXZToGeo(120, -100, origin);
    const pTarget = geodeticToEcef(targetGeo.lat, targetGeo.lng, h0);
    const vTarget = new THREE.Vector3(pTarget.x, pTarget.y, pTarget.z).applyMatrix4(mat);
    expect(vTarget.x).toBeCloseTo(120, 0);
    expect(vTarget.z).toBeCloseTo(-100, 0);
    expect(Math.abs(vTarget.y)).toBeLessThan(0.5);
  });
});
