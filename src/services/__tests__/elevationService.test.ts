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
  it('smoothly interpolates elevation, computes uphill/downhill grade, and clamps extreme DEM spikes to <= 20%', () => {
    const samples = makeFlatSamples(80, 4); // 316m
    // Realistic climb, peak, descent, plus an unrealistic 80m DEM glitch spike
    const stationS = [0, 80, 140, 220, 316];
    const stationElev = [10, 16, 96, 14, 10];

    applyElevationProfile(samples, stationS, stationElev);

    expect(samples[0].y).toBe(0);
    const grades = samples.map((s) => s.grade);
    const maxAbsGrade = Math.max(...grades.map((g) => Math.abs(g)));
    expect(maxAbsGrade).toBeLessThanOrEqual(0.20001);
    expect(Math.max(...grades)).toBeGreaterThan(0.05);
    expect(Math.min(...grades)).toBeLessThan(-0.05);
  });

  it('keeps steep Yokohama hillside descents (Takashimadai -> Daimachi T-junction) anchored to real ground elevation instead of floating +15m', () => {
    // Exact GSI 5m DEM profile from Takashimadai crest (44m) down to Daimachi T-junction (14.3m)
    const samples = makeFlatSamples(75, 4); // 0..296m
    const stationS = [0, 48, 96, 144, 192, 230, 261, 283, 296];
    const stationElev = [22.9, 31.5, 35.8, 44.0, 44.0, 38.1, 18.2, 14.4, 14.3];

    const originElev = applyElevationProfile(samples, stationS, stationElev);
    expect(originElev).not.toBeNull();
    expect(samples[0].y).toBe(0);

    // At the T-junction (last sample, real elevation 14.3m), simulated absolute road elevation
    // must match real ground within +/-1.8m (old one-way 14% clamp floated at ~29.6m, +15.3m error!)
    const endAbsElev = originElev! + samples[samples.length - 1].y;
    expect(Math.abs(endAbsElev - 14.3)).toBeLessThan(1.8);

    // Every segment strictly honors the 20% max drivable grade bound
    for (let i = 1; i < samples.length; i++) {
      const ds = samples[i].s - samples[i - 1].s;
      expect(Math.abs(samples[i].y - samples[i - 1].y) / ds).toBeLessThanOrEqual(0.2005);
    }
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

