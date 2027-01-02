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

const DEFAULT_FETCH_TIMEOUT_MS = 9000;

/**
 * Compact fallback bounding-box lookup for major PLATEAU urban municipalities.
 * Used ONLY when GSI's live reverse geocoder (`mreversegeocoder.gsi.go.jp`) times out or fails
 * so major PLATEAU areas (Yokohama wards, Tokyo 23 wards/Tama, etc.) never silently degrade.
 */
const FALLBACK_PLATEAU_MUNI_BBOXES: ReadonlyArray<{
  muniCode: string;
  muniName: string;
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
}> = [
  // Yokohama wards (Kanagawa-ku / Nishi-ku / Naka-ku / Hodogaya-ku / Kohoku-ku / Tsurumi-ku)
  { muniCode: '14102', muniName: '横浜市神奈川区 (14102)', minLat: 35.468, maxLat: 35.502, minLng: 139.585, maxLng: 139.660 },
  { muniCode: '14103', muniName: '横浜市西区 (14103)', minLat: 35.447, maxLat: 35.469, minLng: 139.605, maxLng: 139.638 },
  { muniCode: '14104', muniName: '横浜市中区 (14104)', minLat: 35.420, maxLat: 35.458, minLng: 139.622, maxLng: 139.675 },
  { muniCode: '14106', muniName: '横浜市保土ケ谷区 (14106)', minLat: 35.435, maxLat: 35.485, minLng: 139.555, maxLng: 139.606 },
  { muniCode: '14109', muniName: '横浜市港北区 (14109)', minLat: 35.502, maxLat: 35.565, minLng: 139.590, maxLng: 139.655 },
  { muniCode: '14101', muniName: '横浜市鶴見区 (14101)', minLat: 35.485, maxLat: 35.545, minLng: 139.655, maxLng: 139.715 },
  // Tokyo Tama / central Tokyo key areas
  { muniCode: '13208', muniName: '調布市 (13208)', minLat: 35.635, maxLat: 35.676, minLng: 139.515, maxLng: 139.590 },
  { muniCode: '13204', muniName: '三鷹市 (13204)', minLat: 35.676, maxLat: 35.706, minLng: 139.520, maxLng: 139.590 },
  { muniCode: '13203', muniName: '武蔵野市 (13203)', minLat: 35.696, maxLat: 35.724, minLng: 139.530, maxLng: 139.590 },
  { muniCode: '13229', muniName: '西東京市 (13229)', minLat: 35.715, maxLat: 35.758, minLng: 139.518, maxLng: 139.575 },
  { muniCode: '13206', muniName: '府中市 (13206)', minLat: 35.650, maxLat: 35.695, minLng: 139.440, maxLng: 139.518 },
  { muniCode: '13101', muniName: '千代田区 (13101)', minLat: 35.670, maxLat: 35.706, minLng: 139.732, maxLng: 139.782 },
  { muniCode: '13103', muniName: '港区 (13103)', minLat: 35.625, maxLat: 35.680, minLng: 139.715, maxLng: 139.775 },
  { muniCode: '13104', muniName: '新宿区 (13104)', minLat: 35.678, maxLat: 35.722, minLng: 139.678, maxLng: 139.740 },
  { muniCode: '13113', muniName: '渋谷区 (13113)', minLat: 35.643, maxLat: 35.688, minLng: 139.665, maxLng: 139.722 },
  { muniCode: '13112', muniName: '世田谷区 (13112)', minLat: 35.605, maxLat: 35.678, minLng: 139.585, maxLng: 139.675 },
  { muniCode: '13115', muniName: '杉並区 (13115)', minLat: 35.668, maxLat: 35.728, minLng: 139.585, maxLng: 139.665 },
];

export function fallbackMunicipalityFromBbox(point: GeoPoint): ResolvedMunicipality | null {
  for (const b of FALLBACK_PLATEAU_MUNI_BBOXES) {
    if (
      point.lat >= b.minLat &&
      point.lat <= b.maxLat &&
      point.lng >= b.minLng &&
      point.lng <= b.maxLng
    ) {
      return { muniCode: b.muniCode, muniName: b.muniName };
    }
  }
  return null;
}

async function fetchWithRetry(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  retries = 1,
): Promise<Response | null> {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
      // Retry transient 5xx / 429 errors once; return 2xx and definitive 4xx immediately
      if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 429)) {
        return res;
      }
    } catch {
      // Network error or timeout -> retry if attempts remain
    }
    if (attempt < retries) {
      await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
    }
  }
  return null;
}

/**
 * Query GSI Japan's free, API-key-free reverse geocoder to obtain the 5-digit JIS
 * municipality code (市区町村コード) for a WGS84 coordinate.
 * Never permanently caches transient network/5xx failures, and falls back to major
 * urban PLATEAU bounding boxes if GSI reverse geocoder is temporarily unreachable.
 */
export async function lookupMunicipalityCode(
  point: GeoPoint,
  fetchImpl: typeof fetch = fetch,
): Promise<ResolvedMunicipality | null> {
  const cacheKey = `${point.lat.toFixed(3)},${point.lng.toFixed(3)}`;
  if (muniCache.has(cacheKey)) {
    return muniCache.get(cacheKey) ?? null;
  }

  const url = `${GSI_REVERSE_GEOCODE_URL}?lat=${point.lat.toFixed(6)}&lon=${point.lng.toFixed(6)}`;
  const res = await fetchWithRetry(url, fetchImpl, DEFAULT_FETCH_TIMEOUT_MS, 1);

  if (res && res.ok) {
    try {
      const data = (await res.json()) as {
        results?: { muniCd?: string | number; lv01Nm?: string };
      };
      const rawCode = data.results?.muniCd;
      if (rawCode !== undefined && rawCode !== null && String(rawCode).trim() !== '') {
        const muniCode = String(rawCode).trim().padStart(5, '0');
        if (/^\d{5}$/.test(muniCode)) {
          const resolved: ResolvedMunicipality = {
            muniCode,
            muniName: data.results?.lv01Nm ? `${data.results.lv01Nm} (${muniCode})` : `自治体 ${muniCode}`,
          };
          muniCache.set(cacheKey, resolved);
          return resolved;
        }
      }
      // Definitive empty response (e.g. ocean / outside Japan) -> safe to cache null
      muniCache.set(cacheKey, null);
      return null;
    } catch {
      // Malformed/truncated JSON -> do not poison cache; try bbox fallback below
    }
  }

  // Transient timeout / 5xx / offline -> never poison muniCache; use urban bbox fallback if inside one
  return fallbackMunicipalityFromBbox(point);
}

/**
 * Probe whether a PLATEAU composite tileset.json exists and returns non-empty 3D Tiles JSON.
 * Only definitively caches `false` on HTTP 404/400/410 or definitively empty `{ root: { children: [] } }`.
 * Transient network timeouts / 5xx errors are retried once and NEVER permanently cached as false.
 */
async function probePlateauTileset(
  tilesetUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (probeCache.has(tilesetUrl)) {
    return probeCache.get(tilesetUrl)!;
  }
  const res = await fetchWithRetry(tilesetUrl, fetchImpl, DEFAULT_FETCH_TIMEOUT_MS, 1);
  if (!res) {
    return false;
  }
  if (!res.ok) {
    if (res.status === 404 || res.status === 400 || res.status === 410) {
      probeCache.set(tilesetUrl, false);
    }
    return false;
  }
  try {
    const json = (await res.json()) as {
      root?: { content?: unknown; children?: unknown[] };
    };
    const root = json?.root;
    // PLATEAU Composite API returns HTTP 200 with empty `{ root: { children: [] } }` for
    // unavailable feature types (e.g. Yokohama 14102 brid/frn/veg) -> reject empty trees!
    const valid = Boolean(
      root &&
        typeof root === 'object' &&
        (Boolean(root.content) || (Array.isArray(root.children) && root.children.length > 0)),
    );
    probeCache.set(tilesetUrl, valid);
    return valid;
  } catch {
    return false;
  }
}

/**
 * Resolve available PLATEAU 3D Tiles datasets along a real-world route.
 * Samples up to 6 stations along the route (~800m intervals), maps them to unique 5-digit JIS
 * municipality codes (up to 4, covering ward boundaries like Yokohama Nishi-ku <-> Kanagawa-ku),
 * and probes the official PLATEAU Composite 3D Tiles API for non-empty datasets.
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

  // Pick up to 6 representative stations along the route (~800m spacing) so cross-ward routes never miss a ward
  const probePoints: GeoPoint[] = [];
  const totalLen = samples[samples.length - 1]?.s ?? 0;
  const probeCount = Math.max(1, Math.min(6, Math.ceil(totalLen / 800) + 1));
  if (samples.length === 1 || probeCount === 1) {
    probePoints.push({ lat: samples[0].lat, lng: samples[0].lng });
  } else {
    for (let k = 0; k < probeCount; k++) {
      const idx = Math.min(
        samples.length - 1,
        Math.round((k * (samples.length - 1)) / (probeCount - 1)),
      );
      const s = samples[idx];
      if (s) probePoints.push({ lat: s.lat, lng: s.lng });
    }
  }

  // Query GSI reverse geocoder in small batches of 2 so concurrent DEM/Ortho downloads don't starve or throttle it
  const muniResults: Array<ResolvedMunicipality | null> = [];
  for (let i = 0; i < probePoints.length; i += 2) {
    const batch = probePoints.slice(i, i + 2);
    const batchRes = await Promise.all(batch.map((pt) => lookupMunicipalityCode(pt, fetchImpl)));
    muniResults.push(...batchRes);
  }
  const uniqueMunis = new Map<string, ResolvedMunicipality>();
  for (const m of muniResults) {
    if (m && !uniqueMunis.has(m.muniCode) && uniqueMunis.size < 4) {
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

  const resolved = candidates.filter((_, idx) => availability[idx]);

  // If a municipality's `bldg` maxlod3 probe returned false, try falling back to `maxlod2`
  if (bldgLod === 'maxlod3') {
    const hasBldgMuni = new Set(
      resolved.filter((r) => r.featureType === 'bldg').map((r) => r.muniCode),
    );
    const missingMunis = Array.from(uniqueMunis.values()).filter((m) => !hasBldgMuni.has(m.muniCode));
    if (missingMunis.length > 0) {
      const fallbacks = missingMunis.map((m) => {
        const built = buildPlateauTilesetSpec(m.muniCode, 'bldg', 'maxlod2', textured);
        return {
          muniCode: m.muniCode,
          muniName: m.muniName,
          featureType: 'bldg' as const,
          tilesetUrl: built.tilesetUrl,
          spec: built.spec,
          lod: 'maxlod2' as const,
        };
      });
      const fbAvail = await Promise.all(
        fallbacks.map((c) => probePlateauTileset(c.tilesetUrl, fetchImpl)),
      );
      for (let i = 0; i < fallbacks.length; i++) {
        if (fbAvail[i]) resolved.push(fallbacks[i]);
      }
    }
  }

  return resolved;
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
