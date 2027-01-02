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
        return new Response(
          JSON.stringify({
            asset: { version: '1.0' },
            root: { children: [{ content: { uri: 'child/tileset.json' } }] },
          }),
          { status: 200 },
        );
      }
      // Simulate Yokohama-style HTTP 200 empty composite tileset (`root.children: []`) for frn/veg
      if (url.includes('13101-frn') || url.includes('13101-veg')) {
        return new Response(
          JSON.stringify({ asset: { version: '1.0' }, root: { children: [] } }),
          { status: 200 },
        );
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

    // Empty HTTP 200 frn/veg tilesets MUST be rejected, leaving only non-empty bldg + brid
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

  it('probes multiple points across ward borders (e.g. Yokohama Nishi-ku 14103 -> Kanagawa-ku 14102)', async () => {
    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('LonLatToAddress')) {
        const isNorth = url.includes('lat=35.47') || url.includes('lat=35.48');
        return new Response(
          JSON.stringify({
            results: isNorth
              ? { muniCd: '14102', lv01Nm: '神奈川区' }
              : { muniCd: '14103', lv01Nm: '西区' },
          }),
          { status: 200 },
        );
      }
      if (url.includes('-bldg-')) {
        return new Response(
          JSON.stringify({
            asset: { version: '1.0' },
            root: { children: [{ content: { uri: 'bldg/tileset.json' } }] },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ asset: { version: '1.0' }, root: { children: [] } }), {
        status: 200,
      });
    }) as typeof fetch;

    const samples = [
      makeSample(35.465, 139.622, 0),
      makeSample(35.471, 139.622, 1000),
      makeSample(35.476, 139.622, 2000),
      makeSample(35.482, 139.622, 3000),
    ];

    const datasets = await resolvePlateauDatasetsForRoute(samples, {
      preset: 'plateau_standard',
      includeStructures: true,
      textured: true,
      fetchImpl: mockFetch,
    });

    expect(datasets.map((d) => `${d.muniCode}:${d.featureType}`).sort()).toEqual([
      '14102:bldg',
      '14103:bldg',
    ]);
  });

  it('returns empty array when OSM-only or lightweight preset is chosen', async () => {
    const samples = [makeSample(35.6812, 139.7671, 0)];
    const res = await resolvePlateauDatasetsForRoute(samples, { preset: 'osm_detailed' });
    expect(res).toEqual([]);
  });

  it('recovers via Yokohama bbox fallback when GSI reverse geocoder fails and retries transient 503 on PLATEAU probe', async () => {
    let bldgAttempts = 0;
    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('LonLatToAddress')) {
        // Simulate GSI reverse geocoder outage / timeout
        return new Response('Service Unavailable', { status: 503 });
      }
      if (url.includes('14102-bldg-maxlod2-latest')) {
        bldgAttempts++;
        if (bldgAttempts === 1) {
          return new Response('Bad Gateway', { status: 502 });
        }
        return new Response(
          JSON.stringify({
            asset: { version: '1.0' },
            root: { children: [{ content: { uri: 'bldg/tileset.json' } }] },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ asset: { version: '1.0' }, root: { children: [] } }), {
        status: 200,
      });
    }) as typeof fetch;

    const samples = [makeSample(35.4754, 139.6227, 0)]; // Izumicho, Kanagawa-ku, Yokohama
    const datasets = await resolvePlateauDatasetsForRoute(samples, {
      preset: 'plateau_standard',
      includeStructures: false,
      textured: true,
      fetchImpl: mockFetch,
    });

    expect(bldgAttempts).toBe(2);
    expect(datasets.map((d) => `${d.muniCode}:${d.featureType}`)).toEqual(['14102:bldg']);
  });
});

