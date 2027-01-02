import { describe, expect, it } from 'vitest';
import { estimateJapanGeoidHeight } from '../japanGeoid';

describe('japanGeoid', () => {
  it('returns realistic GSIGEO2011 geoid undulations for major Japanese cities', () => {
    // Tokyo (~36.7m), Yokohama (~36.8m), Osaka (~36.4m), Sapporo (~32.6m), Fukuoka (~31.8m)
    const tokyo = estimateJapanGeoidHeight(35.6812, 139.7671);
    const yokohama = estimateJapanGeoidHeight(35.4437, 139.638);
    const osaka = estimateJapanGeoidHeight(34.6937, 135.5023);
    const sapporo = estimateJapanGeoidHeight(43.0618, 141.3545);
    const fukuoka = estimateJapanGeoidHeight(33.5902, 130.4017);

    expect(tokyo).toBeGreaterThan(35.0);
    expect(tokyo).toBeLessThan(38.5);
    expect(yokohama).toBeGreaterThan(35.0);
    expect(yokohama).toBeLessThan(38.5);
    expect(osaka).toBeGreaterThan(35.0);
    expect(osaka).toBeLessThan(38.5);
    expect(sapporo).toBeGreaterThan(30.5);
    expect(sapporo).toBeLessThan(34.5);
    expect(fukuoka).toBeGreaterThan(30.0);
    expect(fukuoka).toBeLessThan(34.0);
  });

  it('clamps out-of-range and non-finite inputs safely without NaN', () => {
    expect(Number.isFinite(estimateJapanGeoidHeight(0, 0))).toBe(true);
    expect(Number.isFinite(estimateJapanGeoidHeight(90, 180))).toBe(true);
    expect(estimateJapanGeoidHeight(Number.NaN, 139.7)).toBeCloseTo(36.7, 1);
  });
});
