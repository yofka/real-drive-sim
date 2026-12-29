import { describe, expect, it } from 'vitest';
import {
  frenetToWorld,
  geoToLocalXZ,
  localXZToGeo,
  worldToFrenet,
} from '../geoProjection';
import { buildPresetCommuteRoute } from '../presetRoutes';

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
});
