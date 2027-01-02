import { describe, expect, it } from 'vitest';
import { decodeGsiDemRgb, latLngToMercatorNorm } from '../terrainTileService';

describe('terrainTileService', () => {
  it('decodes GSI DEM PNG 24-bit RGB values for zero, positive, Mount Fuji, negative, and nodata pixels', () => {
    // 0.00 m
    expect(decodeGsiDemRgb(0, 0, 0)).toBe(0);
    // +37.50 m -> x = 3750 = 14 * 256 + 166
    expect(decodeGsiDemRgb(0, 14, 166)).toBeCloseTo(37.5, 4);
    // Mt. Fuji 3776.24 m -> x = 377624 = 5 * 65536 + 195 * 256 + 24
    expect(decodeGsiDemRgb(5, 195, 24)).toBeCloseTo(3776.24, 2);
    // Below sea level -2.50 m -> x = 16777216 - 250 = 16776966 = 255*65536 + 255*256 + 6
    expect(decodeGsiDemRgb(255, 255, 6)).toBeCloseTo(-2.5, 4);
    // Official nodata mask (R=128, G=0, B=0 -> 2^23)
    expect(decodeGsiDemRgb(128, 0, 0)).toBeNull();
  });

  it('converts WGS84 coordinates into monotonic Web Mercator normalized coordinates', () => {
    const north = latLngToMercatorNorm(36.0, 139.0);
    const south = latLngToMercatorNorm(35.0, 139.0);
    const east = latLngToMercatorNorm(35.0, 140.0);

    expect(north.my).toBeLessThan(south.my);
    expect(east.mx).toBeGreaterThan(south.mx);
    expect(north.mx).toBeGreaterThan(0.5);
    expect(north.mx).toBeLessThan(1.0);
  });
});
