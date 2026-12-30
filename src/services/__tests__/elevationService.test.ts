import { describe, expect, it } from 'vitest';
import type { RouteSample } from '../../types/sim';
import { applyElevationProfile, applySyntheticYokohamaHills } from '../elevationService';

function makeFlatSamples(count: number, stepMeters = 4): RouteSample[] {
  return Array.from({ length: count }, (_, idx) => {
    const s = idx * stepMeters;
    return {
      s,
      lat: 35.45 + idx * 0.00003,
      lng: 139.63,
      x: 0,
      y: 0,
      z: -s,
      heading: 0,
      grade: 0,
      roadWidth: 7.0,
      lanes: 2,
      speedLimit: 40,
      category: 'residential',
      yellowCenterLine: false,
      hasSidewalk: true,
      curvature: 0,
    };
  });
}

describe('elevationService', () => {
  it('smoothly interpolates elevation, computes uphill/downhill grade, and clamps extreme DEM spikes to <= 14%', () => {
    const samples = makeFlatSamples(80, 4); // 316m
    // Realistic climb, peak, descent, plus an unrealistic 80m DEM glitch spike
    const stationS = [0, 80, 140, 220, 316];
    const stationElev = [10, 16, 96, 14, 10];

    applyElevationProfile(samples, stationS, stationElev);

    expect(samples[0].y).toBe(0);
    const grades = samples.map((s) => s.grade);
    const maxAbsGrade = Math.max(...grades.map((g) => Math.abs(g)));
    expect(maxAbsGrade).toBeLessThanOrEqual(0.14001);
    expect(Math.max(...grades)).toBeGreaterThan(0.05);
    expect(Math.min(...grades)).toBeLessThan(-0.05);
  });

  it('generates realistic Yokohama rolling hills with a flat start apron on preset routes', () => {
    const samples = makeFlatSamples(320, 4); // 1276m
    applySyntheticYokohamaHills(samples);

    // Start apron is level for smooth departure
    expect(Math.abs(samples[0].grade)).toBeLessThan(0.01);
    expect(Math.abs(samples[4].grade)).toBeLessThan(0.01);

    // Full route contains real uphill & downhill relief (> 12m total elevation span)
    const ys = samples.map((s) => s.y);
    const elevSpan = Math.max(...ys) - Math.min(...ys);
    expect(elevSpan).toBeGreaterThan(12);

    const grades = samples.map((s) => s.grade);
    expect(Math.max(...grades)).toBeGreaterThan(0.035);
    expect(Math.min(...grades)).toBeLessThan(-0.035);
  });
});
