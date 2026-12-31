import { beforeEach, describe, expect, it } from 'vitest';
import type { RouteSample } from '../../types/sim';
import {
  buildPlateauTilesetSpec,
  clearPlateauServiceCache,
  resolvePlateauDatasetsForRoute,
  selectPlateauDatasetsForSettings,
} from '../plateauService';

function makeSample(lat: number, lng: number, s: number): RouteSample {
  return {
    s,
    lat,
    lng,
    x: 0,
    y: 0,
    z: -s,
    heading: 0,
    grade: 0,
    roadWidth: 7,
    lanes: 2,
    speedLimit: 40,
    category: 'arterial',
    yellowCenterLine: true,
    hasSidewalk: true,
    curvature: 0,
  };
}

describe('plateauService', () => {
  beforeEach(() => {
    clearPlateauServiceCache();
  });

  it('formats composite 3D Tiles specs cleanly and pads 4-digit Hokkaido muni codes to 5 digits', () => {
    const sapporo = buildPlateauTilesetSpec('1101', 'bldg', 'maxlod2', true);
    expect(sapporo.spec).toBe('01101-bldg-maxlod2-latest');
    expect(sapporo.tilesetUrl).toBe(
      'https://api.plateauview.mlit.go.jp/datacatalog/3dtiles/01101-bldg-maxlod2-latest/tileset.json',
    );

    const noTex = buildPlateauTilesetSpec('13101', 'bldg', 'maxlod2', false);
    expect(noTex.spec).toBe('13101-bldg-maxlod2-notexture-latest');
  });

  it('discovers available bldg/brid/frn/veg datasets and tolerates 404s gracefully', async () => {
    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('LonLatToAddress')) {
        return new Response(JSON.stringify({ results: { muniCd: '13101', lv01Nm: '千代田区' } }), {
          status: 200,
        });
      }
      if (url.includes('13101-bldg-maxlod3-latest') || url.includes('13101-brid-maxlod3-latest')) {
        return new Response(JSON.stringify({ asset: { version: '1.0' }, root: {} }), {
          status: 200,
        });
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    const samples = [
      makeSample(35.6812, 139.7671, 0),
      makeSample(35.685, 139.7671, 400),
      makeSample(35.689, 139.7671, 800),
    ];

    const datasets = await resolvePlateauDatasetsForRoute(samples, {
      preset: 'plateau_ultra',
      includeStructures: true,
      textured: true,
      fetchImpl: mockFetch,
    });

    expect(datasets.map((d) => d.featureType)).toEqual(['bldg', 'brid']);

    // Adapting cached datasets to plateau_standard switches bldg LOD from maxlod3 to maxlod2
    const standardSelected = selectPlateauDatasetsForSettings(datasets, {
      preset: 'plateau_standard',
      enablePlateauStructures: true,
      plateauTexture: false,
      plateauHeightOffset: 0,
      enableDemTerrain: true,
    });
    expect(standardSelected).toHaveLength(2);
    expect(standardSelected[0].spec).toBe('13101-bldg-maxlod2-notexture-latest');
  });

  it('returns empty array when OSM-only or lightweight preset is chosen', async () => {
    const samples = [makeSample(35.6812, 139.7671, 0)];
    const res = await resolvePlateauDatasetsForRoute(samples, { preset: 'osm_detailed' });
    expect(res).toEqual([]);
  });
});
