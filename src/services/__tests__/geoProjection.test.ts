import { describe, expect, it } from 'vitest';
import {
  frenetToWorld,
  geoToLocalXZ,
  localXZToGeo,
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
});
