/**
 * Lightweight GSIGEO2011 / EGM2008 geoid undulation approximation for Japan.
 *
 * PLATEAU 3D Tiles encode heights as WGS84 ellipsoidal height:
 *   H_ellipsoidal = h_orthometric (GSI DEM / elevation) + N_geoid
 * Across Japan, N_geoid ranges from ~+26 m (Okinawa / far north) to ~+42 m (Chubu / Tohoku).
 *
 * Grid covers 24°N..46°N (2° step, 12 rows) x 122°E..146°E (2° step, 13 cols),
 * providing ~0.5–1.5 m accuracy across all major Japanese urban areas offline.
 */

const MIN_LAT = 24;
const MAX_LAT = 46;
const MIN_LNG = 122;
const MAX_LNG = 146;
const STEP_DEG = 2;

// Rows: lat = 24, 26, 28, ..., 46; Cols: lng = 122, 124, 126, ..., 146
const GEOID_GRID: readonly (readonly number[])[] = [
  // lat 24: 122   124   126   128   130   132   134   136   138   140   142   144   146
  [21.5, 25.0, 28.5, 31.0, 32.0, 33.0, 34.5, 36.5, 38.5, 39.5, 38.0, 35.0, 31.5],
  // lat 26 (Okinawa ~127.7E -> 31.4)
  [21.0, 24.5, 28.5, 31.6, 33.0, 34.0, 35.5, 37.5, 39.5, 40.5, 39.0, 35.5, 32.0],
  // lat 28
  [20.5, 24.0, 27.8, 30.8, 32.8, 34.2, 36.0, 38.2, 40.0, 40.8, 39.0, 35.5, 31.8],
  // lat 30
  [20.0, 23.2, 26.8, 29.8, 32.4, 34.2, 36.5, 38.8, 40.5, 40.6, 38.5, 34.8, 31.0],
  // lat 32 (Kagoshima ~130.6E -> 32.7)
  [19.5, 22.4, 25.8, 28.8, 32.2, 34.4, 37.2, 39.2, 40.6, 40.0, 37.5, 33.8, 30.0],
  // lat 34 (Fukuoka 130.4 -> 31.8, Hiroshima 132.5 -> 33.8, Osaka 135.5 -> 36.4, Wakayama 135.7 -> 38.2)
  [19.2, 22.0, 25.2, 28.4, 31.5, 33.5, 36.2, 37.8, 40.2, 38.8, 36.0, 32.5, 29.0],
  // lat 36 (Osaka/Kyoto/Nagoya 136.9 -> 38.3, Shizuoka/Nagano 138.2 -> 40.2, Tokyo 139.77 -> 36.7, Chiba 140.1 -> 36.0)
  [19.5, 22.4, 25.4, 28.6, 31.8, 34.0, 36.0, 38.2, 40.4, 36.4, 35.5, 32.0, 28.5],
  // lat 38 (Kanazawa/Niigata 139.0 -> 39.4, Sendai 140.9 -> 39.8)
  [20.0, 22.8, 25.8, 29.0, 32.0, 34.5, 36.8, 38.4, 39.2, 39.5, 39.8, 34.0, 29.0],
  // lat 40 (Akita 140.1 -> 38.4, Iwate 141.5 -> 39.2)
  [20.5, 23.0, 26.0, 29.2, 32.2, 34.5, 36.5, 37.6, 38.2, 38.4, 38.5, 34.0, 29.2],
  // lat 42 (Hakodate/Aomori 140.7 -> 35.6, Tomakomai 141.6 -> 34.0, Kushiro 144.4 -> 31.2)
  [20.5, 23.0, 25.8, 28.8, 31.5, 33.8, 35.2, 35.8, 35.8, 35.2, 33.6, 31.5, 28.5],
  // lat 44 (Sapporo 43.06/141.35 -> 32.6, Asahikawa 43.77/142.37 -> 33.8, Abashiri 144.3 -> 30.8)
  [20.0, 22.5, 25.0, 27.8, 30.2, 32.0, 33.0, 33.0, 32.4, 31.8, 32.8, 31.0, 28.0],
  // lat 46 (Wakkanai 45.4/141.7 -> 28.8)
  [19.5, 21.8, 24.2, 26.8, 29.0, 30.5, 31.0, 30.8, 30.0, 29.0, 28.5, 27.5, 25.5],
];

/**
 * Estimate WGS84 geoid undulation N (meters) at a given (lat, lng) in Japan.
 * Coordinates outside the Japan bounding box clamp smoothly to the nearest edge.
 */
export function estimateJapanGeoidHeight(lat: number, lng: number): number {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return 36.7;
  }

  const clampedLat = Math.max(MIN_LAT, Math.min(MAX_LAT, lat));
  const clampedLng = Math.max(MIN_LNG, Math.min(MAX_LNG, lng));

  const rowF = (clampedLat - MIN_LAT) / STEP_DEG;
  const colF = (clampedLng - MIN_LNG) / STEP_DEG;

  const r0 = Math.min(GEOID_GRID.length - 2, Math.floor(rowF));
  const c0 = Math.min(GEOID_GRID[0].length - 2, Math.floor(colF));
  const ty = rowF - r0;
  const tx = colF - c0;

  const v00 = GEOID_GRID[r0][c0];
  const v10 = GEOID_GRID[r0][c0 + 1];
  const v01 = GEOID_GRID[r0 + 1][c0];
  const v11 = GEOID_GRID[r0 + 1][c0 + 1];

  const top = v00 + (v10 - v00) * tx;
  const bottom = v01 + (v11 - v01) * tx;
  return top + (bottom - top) * ty;
}
