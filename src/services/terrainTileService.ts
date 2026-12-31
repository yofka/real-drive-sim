import * as THREE from 'three';

const TILE_SIZE = 256;
const NO_DATA_VALUE = 8388608; // 2^23 (R=128, G=0, B=0)
const MAX_UNSIGNED_24 = 16777216; // 2^24

export interface GeoBounds {
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
}

export interface GsiDemSampler {
  sampleElevation: (lat: number, lng: number) => number | null;
  tileCount: number;
}

export interface GsiOrthoComposite {
  texture: THREE.CanvasTexture;
  minMx: number;
  maxMx: number;
  minMy: number;
  maxMy: number;
}

/**
 * Decode a single RGB pixel from a GSI Japan Elevation PNG tile (dem5a_png / dem5b_png / dem_png)
 * into orthometric elevation in meters, per the official GSI specification:
 *   x = R * 65536 + G * 256 + B
 *   if x === 2^23 -> null (no data / water mask)
 *   if x < 2^23   -> x * 0.01 m
 *   if x > 2^23   -> (x - 2^24) * 0.01 m
 */
export function decodeGsiDemRgb(r: number, g: number, b: number): number | null {
  const x = (r << 16) | (g << 8) | b;
  if (x === NO_DATA_VALUE) return null;
  if (x < NO_DATA_VALUE) return x * 0.01;
  return (x - MAX_UNSIGNED_24) * 0.01;
}

/**
 * Convert WGS84 (lat, lng) into normalized Web Mercator coordinates mx, my in [0, 1].
 * mx increases eastward (0 = -180°, 1 = +180°); my increases southward (0 = North, 1 = South).
 */
export function latLngToMercatorNorm(lat: number, lng: number): { mx: number; my: number } {
  const mx = (lng + 180) / 360;
  const clampedLat = Math.max(-85.0511, Math.min(85.0511, lat));
  const latRad = (clampedLat * Math.PI) / 180;
  const my = (1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2;
  return { mx, my };
}

function loadCorsImage(url: string, timeoutMs = 6000): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    let settled = false;
    const timer = window.setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(null);
      }
    }, timeoutMs);
    img.onload = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(img);
    };
    img.onerror = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(null);
    };
    img.src = url;
  });
}

// In-memory cache of decoded DEM tiles (key -> Float32Array(256*256), NaN for nodata)
const demTileCache = new Map<string, Float32Array | null>();

async function fetchDecodedDemTile(
  layer: 'dem5a_png' | 'dem5b_png' | 'dem_png',
  z: number,
  tx: number,
  ty: number,
): Promise<Float32Array | null> {
  const key = `${layer}/${z}/${tx}/${ty}`;
  if (demTileCache.has(key)) {
    return demTileCache.get(key) ?? null;
  }

  const url = `https://cyberjapandata.gsi.go.jp/xyz/${layer}/${z}/${tx}/${ty}.png`;
  const img = await loadCorsImage(url, 5000);
  if (!img) {
    demTileCache.set(key, null);
    return null;
  }

  try {
    const canvas = document.createElement('canvas');
    canvas.width = TILE_SIZE;
    canvas.height = TILE_SIZE;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, TILE_SIZE, TILE_SIZE);
    const data = ctx.getImageData(0, 0, TILE_SIZE, TILE_SIZE).data;
    const grid = new Float32Array(TILE_SIZE * TILE_SIZE);
    let validCount = 0;
    for (let i = 0; i < TILE_SIZE * TILE_SIZE; i++) {
      const a = data[i * 4 + 3];
      if (a < 128) {
        grid[i] = Number.NaN;
        continue;
      }
      const h = decodeGsiDemRgb(data[i * 4], data[i * 4 + 1], data[i * 4 + 2]);
      if (h === null) {
        grid[i] = Number.NaN;
      } else {
        grid[i] = h;
        validCount++;
      }
    }
    const result = validCount > 0 ? grid : null;
    if (demTileCache.size > 48) {
      const oldest = demTileCache.keys().next().value;
      if (oldest) demTileCache.delete(oldest);
    }
    demTileCache.set(key, result);
    return result;
  } catch {
    demTileCache.set(key, null);
    return null;
  }
}

function sampleTileBilinear(grid: Float32Array, px: number, py: number): number | null {
  const cx = Math.max(0, Math.min(TILE_SIZE - 1, px));
  const cy = Math.max(0, Math.min(TILE_SIZE - 1, py));
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(TILE_SIZE - 1, x0 + 1);
  const y1 = Math.min(TILE_SIZE - 1, y0 + 1);
  const fx = cx - x0;
  const fy = cy - y0;

  const h00 = grid[y0 * TILE_SIZE + x0];
  const h10 = grid[y0 * TILE_SIZE + x1];
  const h01 = grid[y1 * TILE_SIZE + x0];
  const h11 = grid[y1 * TILE_SIZE + x1];

  // If all 4 corners are valid, do smooth bilinear interpolation
  if (
    Number.isFinite(h00) &&
    Number.isFinite(h10) &&
    Number.isFinite(h01) &&
    Number.isFinite(h11)
  ) {
    const top = h00 + (h10 - h00) * fx;
    const bot = h01 + (h11 - h01) * fx;
    return top + (bot - top) * fy;
  }

  // Otherwise average available finite neighbors
  let sum = 0;
  let cnt = 0;
  for (const v of [h00, h10, h01, h11]) {
    if (Number.isFinite(v)) {
      sum += v;
      cnt++;
    }
  }
  return cnt > 0 ? sum / cnt : null;
}

/**
 * Fetch 2D GSI DEM PNG elevation tiles covering `bounds` (prefers 5m LiDAR dem5a_png at z15,
 * with automatic fallback to dem5b_png and nationwide 10m dem_png at z14).
 */
export async function fetchGsiDemSampler(bounds: GeoBounds): Promise<GsiDemSampler | null> {
  if (typeof document === 'undefined') return null;

  const nw = latLngToMercatorNorm(bounds.maxLat, bounds.minLng);
  const se = latLngToMercatorNorm(bounds.minLat, bounds.maxLng);

  // Pick zoom 15 (5m mesh) if <= 16 tiles, else zoom 14 (10m mesh) capped at 16 tiles
  let z = 15;
  const span15 = () => {
    const n = Math.pow(2, 15);
    const cols = Math.floor(se.mx * n) - Math.floor(nw.mx * n) + 1;
    const rows = Math.floor(se.my * n) - Math.floor(nw.my * n) + 1;
    return cols * rows;
  };
  if (span15() > 16) z = 14;

  const n = Math.pow(2, z);
  const txMin = Math.floor(nw.mx * n);
  const txMax = Math.floor(se.mx * n);
  const tyMin = Math.floor(nw.my * n);
  const tyMax = Math.floor(se.my * n);
  if ((txMax - txMin + 1) * (tyMax - tyMin + 1) > 25) return null;

  const fineTiles = new Map<string, Float32Array>();
  const coarseTiles = new Map<string, Float32Array>();

  const jobs: Promise<void>[] = [];
  for (let ty = tyMin; ty <= tyMax; ty++) {
    for (let tx = txMin; tx <= txMax; tx++) {
      jobs.push(
        (async () => {
          if (z === 15) {
            let grid = await fetchDecodedDemTile('dem5a_png', 15, tx, ty);
            if (!grid) {
              grid = await fetchDecodedDemTile('dem5b_png', 15, tx, ty);
            }
            if (grid) {
              fineTiles.set(`${tx},${ty}`, grid);
            }
            // Always also keep z14 dem_png fallback for holes (e.g., water/missing 5m patches)
            const cx = tx >> 1;
            const cy = ty >> 1;
            const cKey = `${cx},${cy}`;
            if (!coarseTiles.has(cKey)) {
              const cGrid = await fetchDecodedDemTile('dem_png', 14, cx, cy);
              if (cGrid) coarseTiles.set(cKey, cGrid);
            }
          } else {
            const grid = await fetchDecodedDemTile('dem_png', 14, tx, ty);
            if (grid) coarseTiles.set(`${tx},${ty}`, grid);
          }
        })(),
      );
    }
  }
  await Promise.all(jobs);

  const totalLoaded = fineTiles.size + coarseTiles.size;
  if (totalLoaded === 0) return null;

  const n15 = Math.pow(2, 15);
  const n14 = Math.pow(2, 14);

  return {
    tileCount: totalLoaded,
    sampleElevation(lat: number, lng: number): number | null {
      const { mx, my } = latLngToMercatorNorm(lat, lng);
      if (z === 15) {
        const fx = mx * n15;
        const fy = my * n15;
        const tx = Math.floor(fx);
        const ty = Math.floor(fy);
        const fine = fineTiles.get(`${tx},${ty}`);
        if (fine) {
          const h = sampleTileBilinear(fine, (fx - tx) * TILE_SIZE, (fy - ty) * TILE_SIZE);
          if (h !== null) return h;
        }
      }
      const cx = mx * n14;
      const cy = my * n14;
      const ctx = Math.floor(cx);
      const cty = Math.floor(cy);
      const coarse = coarseTiles.get(`${ctx},${cty}`);
      if (coarse) {
        return sampleTileBilinear(coarse, (cx - ctx) * TILE_SIZE, (cy - cty) * TILE_SIZE);
      }
      return null;
    },
  };
}

/**
 * Fetch GSI Seamless Aerial Photos covering `bounds` and composite them into a single
 * GPU-friendly CanvasTexture with exact Web Mercator UV bounds for 3D terrain draping.
 */
export async function fetchGsiOrthoComposite(
  bounds: GeoBounds,
): Promise<GsiOrthoComposite | null> {
  if (typeof document === 'undefined') return null;

  const nw = latLngToMercatorNorm(bounds.maxLat, bounds.minLng);
  const se = latLngToMercatorNorm(bounds.minLat, bounds.maxLng);

  // Pick crispest zoom that fits within 6x6 tiles (36 max; usually 3x3..5x5)
  let zoom = 17;
  for (const candidate of [17, 16, 15]) {
    const n = Math.pow(2, candidate);
    const cols = Math.floor(se.mx * n) - Math.floor(nw.mx * n) + 1;
    const rows = Math.floor(se.my * n) - Math.floor(nw.my * n) + 1;
    zoom = candidate;
    if (cols <= 6 && rows <= 6 && cols * rows <= 28) break;
  }

  const n = Math.pow(2, zoom);
  const txMin = Math.floor(nw.mx * n);
  const txMax = Math.floor(se.mx * n);
  const tyMin = Math.floor(nw.my * n);
  const tyMax = Math.floor(se.my * n);
  const cols = txMax - txMin + 1;
  const rows = tyMax - tyMin + 1;
  if (cols <= 0 || rows <= 0 || cols * rows > 49) return null;

  // Cap canvas dimension at 2048px to keep VRAM low and GPU upload instant
  const maxDim = 2048;
  const tilePx = Math.max(128, Math.min(TILE_SIZE, Math.floor(maxDim / Math.max(cols, rows))));

  const canvas = document.createElement('canvas');
  canvas.width = cols * tilePx;
  canvas.height = rows * tilePx;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  // Neutral suburban base fill in case any edge tile fails to load
  ctx.fillStyle = '#62735c';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  let loadedCount = 0;
  const tasks: Promise<void>[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const tx = txMin + c;
      const ty = tyMin + r;
      const url = `https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/${zoom}/${tx}/${ty}.jpg`;
      tasks.push(
        loadCorsImage(url, 7000).then((img) => {
          if (img) {
            ctx.drawImage(img, c * tilePx, r * tilePx, tilePx, tilePx);
            loadedCount++;
          }
        }),
      );
    }
  }
  await Promise.all(tasks);

  if (loadedCount === 0) return null;

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.needsUpdate = true;

  return {
    texture,
    minMx: txMin / n,
    maxMx: (txMax + 1) / n,
    minMy: tyMin / n,
    maxMy: (tyMax + 1) / n,
  };
}
