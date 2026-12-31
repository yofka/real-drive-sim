import type {
  GeoPoint,
  PlateauDatasetRef,
  PlateauFeatureType,
  RouteSample,
  ScenerySettings,
} from '../types/sim';

const GSI_REVERSE_GEOCODE_URL =
  'https://mreversegeocoder.gsi.go.jp/reverse-geocoder/LonLatToAddress';
const PLATEAU_COMPOSITE_3DTILES_BASE =
  'https://api.plateauview.mlit.go.jp/datacatalog/3dtiles';

const probeCache = new Map<string, boolean>();
const muniCache = new Map<string, { muniCode: string; muniName: string } | null>();

export interface ResolvedMunicipality {
  muniCode: string;
  muniName: string;
}

/**
 * Build a PLATEAU Composite 3D Tiles API spec & tileset.json URL.
 * Spec format: `<area>-<type>-<lod>[-notexture]-latest`
 * When textured is true, omit texture segment so PLATEAU automatically prefers textured
 * models and falls back to untextured when unavailable.
 */
export function buildPlateauTilesetSpec(
  muniCode: string,
  featureType: PlateauFeatureType,
  lod: 'maxlod2' | 'maxlod3' | 'lod1',
  textured: boolean,
): { spec: string; tilesetUrl: string } {
  const normalizedCode = muniCode.trim().padStart(5, '0');
  const texSuffix = !textured && featureType === 'bldg' ? '-notexture' : '';
  const spec = `${normalizedCode}-${featureType}-${lod}${texSuffix}-latest`;
  return {
    spec,
    tilesetUrl: `${PLATEAU_COMPOSITE_3DTILES_BASE}/${spec}/tileset.json`,
  };
}

/**
 * Query GSI Japan's free, API-key-free reverse geocoder to obtain the 5-digit JIS
 * municipality code (市区町村コード) for a WGS84 coordinate.
 */
export async function lookupMunicipalityCode(
  point: GeoPoint,
  fetchImpl: typeof fetch = fetch,
): Promise<ResolvedMunicipality | null> {
  const cacheKey = `${point.lat.toFixed(3)},${point.lng.toFixed(3)}`;
  if (muniCache.has(cacheKey)) {
    return muniCache.get(cacheKey) ?? null;
  }

  try {
    const url = `${GSI_REVERSE_GEOCODE_URL}?lat=${point.lat.toFixed(6)}&lon=${point.lng.toFixed(6)}`;
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(4500) });
    if (!res.ok) {
      muniCache.set(cacheKey, null);
      return null;
    }
    const data = (await res.json()) as {
      results?: { muniCd?: string | number; lv01Nm?: string };
    };
    const rawCode = data.results?.muniCd;
    if (rawCode === undefined || rawCode === null || String(rawCode).trim() === '') {
      muniCache.set(cacheKey, null);
      return null;
    }
    const muniCode = String(rawCode).trim().padStart(5, '0');
    if (!/^\d{5}$/.test(muniCode)) {
      muniCache.set(cacheKey, null);
      return null;
    }
    const resolved: ResolvedMunicipality = {
      muniCode,
      muniName: data.results?.lv01Nm ? `${data.results.lv01Nm} (${muniCode})` : `自治体 ${muniCode}`,
    };
    muniCache.set(cacheKey, resolved);
    return resolved;
  } catch {
    return null;
  }
}

/**
 * Probe whether a PLATEAU composite tileset.json exists and returns valid 3D Tiles JSON.
 */
async function probePlateauTileset(
  tilesetUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (probeCache.has(tilesetUrl)) {
    return probeCache.get(tilesetUrl)!;
  }
  try {
    const res = await fetchImpl(tilesetUrl, { signal: AbortSignal.timeout(4500) });
    if (!res.ok) {
      probeCache.set(tilesetUrl, false);
      return false;
    }
    const json = (await res.json()) as { root?: unknown };
    const valid = Boolean(json && typeof json === 'object' && json.root);
    probeCache.set(tilesetUrl, valid);
    return valid;
  } catch {
    return false;
  }
}

/**
 * Resolve available PLATEAU 3D Tiles datasets along a real-world route.
 * Samples start, midpoint, and end coordinates, maps them to unique 5-digit JIS municipality
 * codes (up to 3), and probes the official PLATEAU Composite 3D Tiles API for available
 * building (bldg) and optional bridge/furniture/vegetation (brid/frn/veg) datasets.
 */
export async function resolvePlateauDatasetsForRoute(
  samples: RouteSample[],
  options: {
    preset?: ScenerySettings['preset'];
    includeStructures?: boolean;
    textured?: boolean;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<PlateauDatasetRef[]> {
  if (samples.length === 0) return [];

  const preset = options.preset ?? 'plateau_standard';
  if (preset === 'osm_detailed' || preset === 'lightweight') return [];

  const fetchImpl = options.fetchImpl ?? fetch;
  const includeStructures = options.includeStructures ?? true;
  const textured = options.textured ?? true;
  const bldgLod: 'maxlod2' | 'maxlod3' = preset === 'plateau_ultra' ? 'maxlod3' : 'maxlod2';

  // Pick up to 3 representative stations (start, mid, end) to cover cross-municipality routes
  const probePoints: GeoPoint[] = [];
  const idxs =
    samples.length >= 3
      ? [0, Math.floor(samples.length / 2), samples.length - 1]
      : [0];
  for (const idx of idxs) {
    const s = samples[idx];
    if (s) probePoints.push({ lat: s.lat, lng: s.lng });
  }

  const muniResults = await Promise.all(
    probePoints.map((pt) => lookupMunicipalityCode(pt, fetchImpl)),
  );
  const uniqueMunis = new Map<string, ResolvedMunicipality>();
  for (const m of muniResults) {
    if (m && !uniqueMunis.has(m.muniCode) && uniqueMunis.size < 3) {
      uniqueMunis.set(m.muniCode, m);
    }
  }
  if (uniqueMunis.size === 0) return [];

  // Determine which PLATEAU feature types to probe based on preset
  const featureTypes: PlateauFeatureType[] = ['bldg'];
  if (includeStructures) {
    featureTypes.push('brid');
    if (preset === 'plateau_ultra') {
      featureTypes.push('frn', 'veg');
    }
  }

  const candidates: PlateauDatasetRef[] = [];
  for (const muni of uniqueMunis.values()) {
    for (const ft of featureTypes) {
      const lod: 'maxlod2' | 'maxlod3' =
        ft === 'bldg'
          ? bldgLod
          : preset === 'plateau_ultra'
            ? 'maxlod3'
            : 'maxlod2';
      const { spec, tilesetUrl } = buildPlateauTilesetSpec(muni.muniCode, ft, lod, textured);
      candidates.push({
        muniCode: muni.muniCode,
        muniName: muni.muniName,
        featureType: ft,
        tilesetUrl,
        spec,
        lod,
      });
    }
  }

  const availability = await Promise.all(
    candidates.map((c) => probePlateauTileset(c.tilesetUrl, fetchImpl)),
  );

  return candidates.filter((_, idx) => availability[idx]);
}

/**
 * Filter / adapt cached RouteData.plateauDatasets to the currently selected ScenerySettings
 * without needing extra network calls when switching between standard and ultra presets.
 */
export function selectPlateauDatasetsForSettings(
  datasets: PlateauDatasetRef[] | undefined,
  settings: ScenerySettings,
): PlateauDatasetRef[] {
  if (!datasets || datasets.length === 0) return [];
  if (settings.preset === 'osm_detailed' || settings.preset === 'lightweight') return [];

  const allowedTypes = new Set<PlateauFeatureType>(['bldg']);
  if (settings.enablePlateauStructures) {
    allowedTypes.add('brid');
    if (settings.preset === 'plateau_ultra') {
      allowedTypes.add('frn');
      allowedTypes.add('veg');
    }
  }

  const targetLod: 'maxlod2' | 'maxlod3' =
    settings.preset === 'plateau_ultra' ? 'maxlod3' : 'maxlod2';

  const result: PlateauDatasetRef[] = [];
  const seen = new Set<string>();
  for (const d of datasets) {
    if (!allowedTypes.has(d.featureType)) continue;
    const key = `${d.muniCode}:${d.featureType}`;
    if (seen.has(key)) continue;
    seen.add(key);

    // If user toggled texture off or changed between standard/ultra, adapt spec URL cleanly
    if (
      d.featureType === 'bldg' &&
      (d.lod !== targetLod || !settings.plateauTexture)
    ) {
      const rebuilt = buildPlateauTilesetSpec(
        d.muniCode,
        d.featureType,
        targetLod,
        settings.plateauTexture,
      );
      result.push({
        ...d,
        lod: targetLod,
        spec: rebuilt.spec,
        tilesetUrl: rebuilt.tilesetUrl,
      });
    } else {
      result.push(d);
    }
  }
  return result;
}

export function clearPlateauServiceCache(): void {
  probeCache.clear();
  muniCache.clear();
}
