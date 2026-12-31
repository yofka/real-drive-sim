import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type {
  BuildingFootprint,
  BuildingKind,
  OsmRoofShape,
  TimeOfDay,
} from '../types/sim';

export interface OrientedRect {
  cx: number;
  cz: number;
  length: number; // along local +U (major axis)
  width: number;  // along local +V (minor axis)
  angle: number;  // radians from +X toward +Z in XZ plane
}

/**
 * Estimate a tight oriented bounding rectangle (OBB) for an arbitrary 2D XZ polygon
 * by testing edge directions and minimizing area. Used to align pitched roofs cleanly
 * onto real OSM polygonal building footprints.
 */
export function computePolygonObb(pts: Array<{ x: number; z: number }>): OrientedRect {
  if (pts.length < 2) {
    return { cx: 0, cz: 0, length: 6, width: 6, angle: 0 };
  }

  let bestArea = Infinity;
  let best: OrientedRect = { cx: 0, cz: 0, length: 6, width: 6, angle: 0 };
  const n = pts.length;

  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const len = Math.hypot(dx, dz);
    if (len < 1e-4) continue;
    const cos = dx / len;
    const sin = dz / len;

    let minU = Infinity;
    let maxU = -Infinity;
    let minV = Infinity;
    let maxV = -Infinity;

    for (let j = 0; j < n; j++) {
      const p = pts[j];
      const u = p.x * cos + p.z * sin;
      const v = -p.x * sin + p.z * cos;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }

    const spanU = maxU - minU;
    const spanV = maxV - minV;
    const area = spanU * spanV;
    if (area < bestArea) {
      bestArea = area;
      const midU = (minU + maxU) * 0.5;
      const midV = (minV + maxV) * 0.5;
      const cx = midU * cos - midV * sin;
      const cz = midU * sin + midV * cos;

      if (spanU >= spanV) {
        best = { cx, cz, length: Math.max(1.5, spanU), width: Math.max(1.5, spanV), angle: Math.atan2(sin, cos) };
      } else {
        best = {
          cx,
          cz,
          length: Math.max(1.5, spanV),
          width: Math.max(1.5, spanU),
          angle: Math.atan2(cos, -sin),
        };
      }
    }
  }

  return best;
}

/**
 * Parse CSS/OSM color strings safely into a hex number, returning null if unrecognized.
 */
export function parseOsmColor(raw?: string): number | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  try {
    const c = new THREE.Color(s);
    if (Number.isFinite(c.r) && Number.isFinite(c.g) && Number.isFinite(c.b)) {
      return c.getHex();
    }
  } catch {
    // Unknown color name
  }
  return null;
}

function resolveDefaultRoofShape(b: BuildingFootprint): OsmRoofShape {
  if (b.roofShape) return b.roofShape;
  if (b.kind === 'wall' || b.kind === 'canopy') return 'flat';
  if (b.kind === 'temple') return 'hipped';
  if (b.kind === 'warehouse') return 'gabled';
  if (b.kind === 'house') {
    const pick = Math.floor(b.colorSeed * 10) % 3;
    return pick === 0 ? 'gabled' : pick === 1 ? 'hipped' : 'skillion';
  }
  return 'flat';
}

function resolveRoofColor(b: BuildingFootprint): number {
  const parsed = parseOsmColor(b.roofColor);
  if (parsed !== null) return parsed;
  if (b.kind === 'temple') return 0x2f3b3a; // Japanese kawara dark slate-green/charcoal
  if (b.kind === 'warehouse') return 0x64748b;
  if (b.kind === 'house') {
    const palette = [0x3b4858, 0x4f3c33, 0x2e453e, 0x5c362e, 0x475569];
    return palette[Math.floor(b.colorSeed * palette.length) % palette.length];
  }
  return 0x4b5563;
}

function normalizeForMerge(geo: THREE.BufferGeometry): THREE.BufferGeometry {
  const out = geo.index ? geo.toNonIndexed() : geo.clone();
  if (!out.getAttribute('normal')) {
    out.computeVertexNormals();
  }
  const posAttr = out.getAttribute('position');
  if (!out.getAttribute('uv')) {
    out.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(posAttr.count * 2), 2));
  }
  for (const key of Object.keys(out.attributes)) {
    if (key !== 'position' && key !== 'normal' && key !== 'uv') {
      out.deleteAttribute(key);
    }
  }
  return out;
}

/**
 * Create a gabled (切妻) triangular prism roof centered at origin, bottom at y=0, ridge along X (length).
 */
export function createGabledRoofGeometry(
  length: number,
  width: number,
  roofHeight: number,
): THREE.BufferGeometry {
  const hl = length * 0.5;
  const hw = width * 0.5;
  const h = Math.max(0.6, roofHeight);

  // Vertices of triangular prism with ridge along X
  const positions = new Float32Array([
    // Left slope (+Z side -> ridge)
    -hl, 0,  hw,   hl, 0,  hw,   hl, h, 0,
    -hl, 0,  hw,   hl, h,  0,   -hl, h, 0,
    // Right slope (-Z side -> ridge)
     hl, 0, -hw,  -hl, 0, -hw,  -hl, h, 0,
     hl, 0, -hw,  -hl, h,  0,    hl, h, 0,
    // Front gable triangle (+X)
     hl, 0,  hw,   hl, 0, -hw,   hl, h, 0,
    // Back gable triangle (-X)
    -hl, 0, -hw,  -hl, 0,  hw,  -hl, h, 0,
  ]);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.computeVertexNormals();
  return geo;
}

/**
 * Create a hipped (寄棟) roof centered at origin, bottom at y=0, ridge along X (length).
 */
export function createHippedRoofGeometry(
  length: number,
  width: number,
  roofHeight: number,
): THREE.BufferGeometry {
  const hl = length * 0.5;
  const hw = width * 0.5;
  const h = Math.max(0.6, roofHeight);
  const ridgeHalf = Math.max(0, hl - hw * 0.65);

  const p0 = [-hl, 0,  hw];
  const p1 = [ hl, 0,  hw];
  const p2 = [ hl, 0, -hw];
  const p3 = [-hl, 0, -hw];
  const r0 = [-ridgeHalf, h, 0];
  const r1 = [ ridgeHalf, h, 0];

  const tris = [
    // +Z trapezoid
    ...p0, ...p1, ...r1,
    ...p0, ...r1, ...r0,
    // -Z trapezoid
    ...p2, ...p3, ...r0,
    ...p2, ...r0, ...r1,
    // +X hip triangle
    ...p1, ...p2, ...r1,
    // -X hip triangle
    ...p3, ...p0, ...r0,
  ];
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(tris), 3));
  geo.computeVertexNormals();
  return geo;
}

/**
 * Create a skillion (片流れ) sloped roof centered at origin, bottom at y=0, sloping across Z.
 */
export function createSkillionRoofGeometry(
  length: number,
  width: number,
  roofHeight: number,
): THREE.BufferGeometry {
  const hl = length * 0.5;
  const hw = width * 0.5;
  const h = Math.max(0.5, roofHeight);

  const positions = new Float32Array([
    // Sloped top surface (low at +Z, high at -Z)
    -hl, 0,  hw,   hl, 0,  hw,   hl, h, -hw,
    -hl, 0,  hw,   hl, h, -hw,  -hl, h, -hw,
    // High back wall (-Z)
     hl, 0, -hw,  -hl, 0, -hw,  -hl, h, -hw,
     hl, 0, -hw,  -hl, h, -hw,   hl, h, -hw,
    // Side triangles
     hl, 0,  hw,   hl, 0, -hw,   hl, h, -hw,
    -hl, 0, -hw,  -hl, 0,  hw,  -hl, h, -hw,
  ]);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.computeVertexNormals();
  return geo;
}

function createRichFacadeTexture(
  kind: BuildingKind,
  seed: number,
  timeOfDay: TimeOfDay,
  wallColorHex?: number | null,
  material?: string,
): { map: THREE.CanvasTexture; emissiveMap?: THREE.CanvasTexture } | null {
  if (typeof document === 'undefined') return null;

  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const isDark = timeOfDay === 'night' || timeOfDay === 'dusk';
  let emitCanvas: HTMLCanvasElement | null = null;
  let emitCtx: CanvasRenderingContext2D | null = null;
  if (isDark && kind !== 'wall' && kind !== 'canopy') {
    emitCanvas = document.createElement('canvas');
    emitCanvas.width = 256;
    emitCanvas.height = 256;
    emitCtx = emitCanvas.getContext('2d');
    if (emitCtx) {
      emitCtx.fillStyle = '#000000';
      emitCtx.fillRect(0, 0, 256, 256);
    }
  }

  const hexToCss = (hex: number) => `#${hex.toString(16).padStart(6, '0')}`;

  if (kind === 'wall') {
    ctx.fillStyle = wallColorHex != null ? hexToCss(wallColorHex) : '#c5cbd3';
    ctx.fillRect(0, 0, 256, 256);
    ctx.strokeStyle = '#9aa3af';
    ctx.lineWidth = 3;
    for (let y = 0; y < 256; y += 32) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(256, y);
      ctx.stroke();
    }
    for (let x = 0; x < 256; x += 64) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, 256);
      ctx.stroke();
    }
    const map = new THREE.CanvasTexture(canvas);
    map.colorSpace = THREE.SRGBColorSpace;
    return { map };
  }

  if (kind === 'convenience') {
    ctx.fillStyle = '#f8fafc';
    ctx.fillRect(0, 0, 256, 256);
    ctx.fillStyle = '#0ea5e9';
    ctx.fillRect(0, 20, 256, 18);
    ctx.fillStyle = '#22c55e';
    ctx.fillRect(0, 38, 256, 14);
    ctx.fillStyle = '#f97316';
    ctx.fillRect(0, 52, 256, 12);
    ctx.fillStyle = '#bae6fd';
    ctx.fillRect(14, 96, 228, 142);
    ctx.strokeStyle = '#64748b';
    ctx.lineWidth = 4;
    ctx.strokeRect(14, 96, 228, 142);
    if (emitCtx) {
      emitCtx.fillStyle = '#e0f2fe';
      emitCtx.fillRect(16, 98, 224, 138);
      emitCtx.fillStyle = '#ffffff';
      emitCtx.fillRect(0, 22, 256, 38);
    }
  } else if (kind === 'office' || material === 'glass') {
    // Modern glass curtain-wall office tower
    ctx.fillStyle = wallColorHex != null ? hexToCss(wallColorHex) : '#52657a';
    ctx.fillRect(0, 0, 256, 256);
    const rows = 5;
    const cols = 4;
    for (let r = 0; r < rows; r++) {
      const y = 8 + r * 50;
      ctx.fillStyle = '#334155';
      ctx.fillRect(0, y + 36, 256, 10);
      for (let c = 0; c < cols; c++) {
        const x = 8 + c * 62;
        ctx.fillStyle = (r + c) % 2 === 0 ? '#7fa7c9' : '#6b94b8';
        ctx.fillRect(x, y, 52, 34);
        if (emitCtx && ((r * 7 + c * 13 + Math.floor(seed * 29)) % 3 !== 0)) {
          emitCtx.fillStyle = '#fef3c7';
          emitCtx.fillRect(x + 2, y + 2, 48, 30);
        }
      }
    }
  } else if (kind === 'school' || kind === 'hospital') {
    ctx.fillStyle =
      wallColorHex != null
        ? hexToCss(wallColorHex)
        : kind === 'hospital'
          ? '#edf2f7'
          : '#ebe6da';
    ctx.fillRect(0, 0, 256, 256);
    for (let row = 0; row < 3; row++) {
      const y = 26 + row * 74;
      ctx.fillStyle = '#5c7a96';
      for (let col = 0; col < 5; col++) {
        const wx = 12 + col * 48;
        ctx.fillRect(wx, y, 38, 40);
        if (emitCtx && (kind === 'hospital' || (row + col) % 2 === 0)) {
          emitCtx.fillStyle = kind === 'hospital' ? '#e0f2fe' : '#fde68a';
          emitCtx.fillRect(wx + 2, y + 2, 34, 36);
        }
      }
      ctx.fillStyle = '#cbd5e1';
      ctx.fillRect(0, y + 44, 256, 9);
    }
  } else if (kind === 'warehouse') {
    ctx.fillStyle = wallColorHex != null ? hexToCss(wallColorHex) : '#b8c0c9';
    ctx.fillRect(0, 0, 256, 256);
    // Vertical corrugated steel ribbing
    ctx.strokeStyle = 'rgba(71, 85, 105, 0.35)';
    ctx.lineWidth = 2;
    for (let x = 0; x < 256; x += 12) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, 256);
      ctx.stroke();
    }
    // Clerestory high windows + industrial shutter
    ctx.fillStyle = '#475569';
    ctx.fillRect(16, 24, 224, 24);
    ctx.fillStyle = '#64748b';
    ctx.fillRect(68, 138, 120, 114);
  } else if (kind === 'temple') {
    // Traditional Japanese plaster & timber posts
    ctx.fillStyle = '#ede8dc';
    ctx.fillRect(0, 0, 256, 256);
    ctx.fillStyle = '#5c3a21';
    for (let x = 10; x < 256; x += 58) {
      ctx.fillRect(x, 0, 12, 256);
    }
    ctx.fillRect(0, 44, 256, 12);
    ctx.fillRect(0, 196, 256, 14);
    ctx.fillStyle = '#7c4f2b';
    ctx.fillRect(88, 92, 80, 104);
  } else if (kind === 'canopy') {
    ctx.fillStyle = wallColorHex != null ? hexToCss(wallColorHex) : '#e2e8f0';
    ctx.fillRect(0, 0, 256, 256);
    ctx.fillStyle = seed > 0.5 ? '#dc2626' : '#f59e0b';
    ctx.fillRect(0, 90, 256, 48);
  } else {
    // House / Apartment / Shop
    const palettes =
      kind === 'apartment'
        ? ['#d9d2c5', '#cbd5e1', '#d6ccc2', '#cfd8dc']
        : kind === 'shop'
          ? ['#e2e8f0', '#e7e5e4', '#dbe4ee', '#efe6d8']
          : ['#eae5db', '#dfe5eb', '#dcd4c6', '#e6dfd5', '#d3d9e0'];
    ctx.fillStyle =
      wallColorHex != null
        ? hexToCss(wallColorHex)
        : palettes[Math.floor(seed * palettes.length) % palettes.length];
    ctx.fillRect(0, 0, 256, 256);

    const rows = kind === 'apartment' ? 4 : 2;
    const cols = kind === 'apartment' ? 4 : 3;
    for (let r = 0; r < rows; r++) {
      const wy = 20 + r * (210 / rows);
      if (kind === 'apartment') {
        // Balcony slab band
        ctx.fillStyle = 'rgba(100, 116, 139, 0.35)';
        ctx.fillRect(0, wy + 34, 256, 10);
      }
      for (let c = 0; c < cols; c++) {
        const wx = 18 + c * ((256 - 36) / cols);
        ctx.fillStyle = '#334155';
        ctx.fillRect(wx, wy, 30, 32);
        ctx.strokeStyle = '#f8fafc';
        ctx.lineWidth = 2;
        ctx.strokeRect(wx, wy, 30, 32);
        if (emitCtx && ((r * 5 + c * 11 + Math.floor(seed * 37)) % 3 === 0)) {
          emitCtx.fillStyle = '#fde68a';
          emitCtx.fillRect(wx + 2, wy + 2, 26, 28);
        }
      }
    }

    if (kind === 'shop') {
      ctx.fillStyle = seed > 0.5 ? '#1d4ed8' : '#b45309';
      ctx.fillRect(8, 174, 240, 22);
      ctx.fillStyle = '#93c5fd';
      ctx.fillRect(16, 198, 224, 52);
      if (emitCtx) {
        emitCtx.fillStyle = '#fef08a';
        emitCtx.fillRect(18, 200, 220, 48);
      }
    }
  }

  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  let emissiveMap: THREE.CanvasTexture | undefined;
  if (emitCanvas) {
    emissiveMap = new THREE.CanvasTexture(emitCanvas);
    emissiveMap.colorSpace = THREE.SRGBColorSpace;
  }
  return { map, emissiveMap };
}

/**
 * Build detailed, roof-aware, material-batched Three.js building meshes from BuildingFootprint[].
 * Uses BufferGeometryUtils.mergeGeometries grouped by material key so hundreds of detailed
 * buildings + roofs render in ~10-20 draw calls instead of 600+.
 */
export function buildDetailedBuildingsGroup(
  buildings: BuildingFootprint[],
  timeOfDay: TimeOfDay,
  lightweight = false,
): THREE.Group {
  const group = new THREE.Group();
  const buckets = new Map<string, { material: THREE.Material; geos: THREE.BufferGeometry[] }>();

  const pushGeo = (key: string, makeMat: () => THREE.Material, geo: THREE.BufferGeometry) => {
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { material: makeMat(), geos: [] };
      buckets.set(key, bucket);
    }
    bucket.geos.push(normalizeForMerge(geo));
    geo.dispose();
  };

  const getFacadeMat = (b: BuildingFootprint, repeat = false): { key: string; make: () => THREE.Material } => {
    const colorHex = parseOsmColor(b.wallColor);
    const seedBucket = Math.floor(b.colorSeed * 4);
    const key = `fac_${b.kind}_${seedBucket}_${colorHex ?? 'd'}_${b.wallMaterial ?? ''}_${repeat ? 'r' : 'b'}`;
    return {
      key,
      make: () => {
        const tex = createRichFacadeTexture(b.kind, b.colorSeed, timeOfDay, colorHex, b.wallMaterial);
        if (!tex) {
          return new THREE.MeshStandardMaterial({
            color: colorHex ?? 0xd6d3cd,
            roughness: 0.86,
          });
        }
        if (repeat) {
          tex.map.wrapS = THREE.RepeatWrapping;
          tex.map.wrapT = THREE.RepeatWrapping;
          tex.map.repeat.set(0.11, 0.11);
          if (tex.emissiveMap) {
            tex.emissiveMap.wrapS = THREE.RepeatWrapping;
            tex.emissiveMap.wrapT = THREE.RepeatWrapping;
            tex.emissiveMap.repeat.set(0.11, 0.11);
          }
        }
        const isGlass = b.kind === 'office' || b.wallMaterial === 'glass';
        return new THREE.MeshStandardMaterial({
          map: tex.map,
          emissiveMap: tex.emissiveMap,
          emissive: tex.emissiveMap ? new THREE.Color(0xffffff) : new THREE.Color(0x000000),
          emissiveIntensity: timeOfDay === 'night' ? 0.9 : 0.45,
          roughness: isGlass ? 0.32 : 0.86,
          metalness: isGlass ? 0.35 : 0.04,
        });
      },
    };
  };

  const makeSolidMat = (color: number, roughness = 0.88, metalness = 0.05) =>
    new THREE.MeshStandardMaterial({ color, roughness, metalness });

  const bgPalette = [0x64748b, 0x71717a, 0x78716c, 0x52606d];
  const m4 = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const yAxis = new THREE.Vector3(0, 1, 0);

  for (const b of buildings) {
    const baseY = b.y ?? 0;
    const minH = Math.max(0, b.minHeight ?? 0);
    const totalH = Math.max(1.5, b.height);
    const roofShape = lightweight ? 'flat' : resolveDefaultRoofShape(b);
    const defaultRoofH =
      roofShape === 'flat'
        ? 0
        : roofShape === 'dome'
          ? Math.min(4.5, Math.min(b.width, b.depth) * 0.42)
          : roofShape === 'skillion'
            ? 1.5
            : b.kind === 'warehouse'
              ? 1.8
              : Math.min(3.2, Math.max(1.4, Math.min(b.width, b.depth) * 0.28));
    const roofH =
      roofShape === 'flat'
        ? 0
        : Math.min(totalH * 0.45, Math.max(0.8, b.roofHeight ?? defaultRoofH));
    const wallH = Math.max(1.2, totalH - roofH - minH);
    const roofColor = resolveRoofColor(b);

    // 1. Canopy / roof-only structures (gas stations, station awnings, carports)
    if (b.kind === 'canopy') {
      const deckThick = 0.85;
      const deckY = baseY + Math.max(3.2, totalH - deckThick * 0.5);
      const canopyGeo = new THREE.BoxGeometry(b.width, deckThick, b.depth);
      q.setFromAxisAngle(yAxis, b.rotation);
      m4.compose(new THREE.Vector3(b.x, deckY, b.z), q, new THREE.Vector3(1, 1, 1));
      canopyGeo.applyMatrix4(m4);
      const fac = getFacadeMat(b, false);
      pushGeo(fac.key, fac.make, canopyGeo);

      const pillarH = Math.max(2.6, deckY - baseY);
      const pxOff = Math.max(0.6, b.width * 0.36);
      const pzOff = Math.max(0.6, b.depth * 0.36);
      const cosR = Math.cos(b.rotation);
      const sinR = Math.sin(b.rotation);
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          const lx = sx * pxOff;
          const lz = sz * pzOff;
          const wx = b.x + lx * cosR + lz * sinR;
          const wz = b.z - lx * sinR + lz * cosR;
          const pGeo = new THREE.CylinderGeometry(0.18, 0.2, pillarH, 6);
          pGeo.translate(wx, baseY + pillarH * 0.5, wz);
          pushGeo('canopy_pillar', () => makeSolidMat(0xcbd5e1, 0.55, 0.3), pGeo);
        }
      }
      continue;
    }

    // 2. Real OSM polygonal building footprint
    if (b.polygon && b.polygon.length >= 3) {
      try {
        const shape = new THREE.Shape();
        shape.moveTo(b.polygon[0].x, -b.polygon[0].z);
        for (let i = 1; i < b.polygon.length; i++) {
          shape.lineTo(b.polygon[i].x, -b.polygon[i].z);
        }
        shape.closePath();

        const skirt = minH > 0 ? 0 : 3.0;
        const geo = new THREE.ExtrudeGeometry(shape, {
          depth: wallH + skirt,
          bevelEnabled: false,
        });
        geo.rotateX(-Math.PI / 2);
        geo.translate(b.x, baseY + minH - skirt, b.z);

        if (b.isBackground) {
          const cIdx = Math.floor(b.colorSeed * bgPalette.length) % bgPalette.length;
          pushGeo(`bg_${cIdx}`, () => makeSolidMat(bgPalette[cIdx], 0.9), geo);
        } else {
          const fac = getFacadeMat(b, true);
          pushGeo(fac.key, fac.make, geo);
        }

        // Add pitched/hipped/dome roof or rooftop parapet/penthouse for foreground buildings
        if (!b.isBackground && !lightweight) {
          const obb = computePolygonObb(b.polygon);
          const roofTopY = baseY + minH + wallH;
          if (roofShape !== 'flat' && roofH > 0.4) {
            const roofGeo = buildRoofGeometryForShape(
              roofShape,
              obb.length + 0.5,
              obb.width + 0.5,
              roofH,
            );
            // computePolygonObb angle is from +X toward +Z; Three.js rotation.y rotates +X toward -Z -> -obb.angle
            q.setFromAxisAngle(yAxis, -obb.angle);
            m4.compose(
              new THREE.Vector3(b.x + obb.cx, roofTopY, b.z + obb.cz),
              q,
              new THREE.Vector3(1, 1, 1),
            );
            roofGeo.applyMatrix4(m4);
            pushGeo(`roof_${roofColor}`, () => makeSolidMat(roofColor, 0.84), roofGeo);
          } else if (wallH >= 9 && obb.length >= 6 && obb.width >= 5) {
            // Flat commercial/apartment rooftop penthouse / HVAC unit for realistic skyline silhouette
            const phW = Math.min(4.8, obb.length * 0.34);
            const phD = Math.min(4.2, obb.width * 0.36);
            const phH = Math.min(3.2, 1.8 + (b.colorSeed * 1.4));
            const phGeo = new THREE.BoxGeometry(phW, phH, phD);
            q.setFromAxisAngle(yAxis, -obb.angle);
            m4.compose(
              new THREE.Vector3(b.x + obb.cx, roofTopY + phH * 0.5, b.z + obb.cz),
              q,
              new THREE.Vector3(1, 1, 1),
            );
            phGeo.applyMatrix4(m4);
            pushGeo('rooftop_unit', () => makeSolidMat(0x94a3b8, 0.85), phGeo);
          }
        }
        continue;
      } catch {
        // Fallback to oriented box below if OSM polygon is degenerate
      }
    }

    // 3. Oriented Box building (procedural / fallback OSM)
    q.setFromAxisAngle(yAxis, b.rotation);
    if (b.isBackground) {
      const h = totalH + 3.0;
      const bodyGeo = new THREE.BoxGeometry(b.width, h, b.depth);
      m4.compose(
        new THREE.Vector3(b.x, baseY + (totalH - 3.0) * 0.5, b.z),
        q,
        new THREE.Vector3(1, 1, 1),
      );
      bodyGeo.applyMatrix4(m4);
      const fac = getFacadeMat(b, false);
      pushGeo(fac.key, fac.make, bodyGeo);
      continue;
    }

    // Hillside retaining foundation skirt
    if (minH === 0 && b.kind !== 'wall') {
      const fGeo = new THREE.BoxGeometry(b.width + 0.1, 3.6, b.depth + 0.1);
      m4.compose(new THREE.Vector3(b.x, baseY - 1.8, b.z), q, new THREE.Vector3(1, 1, 1));
      fGeo.applyMatrix4(m4);
      pushGeo('foundation', () => makeSolidMat(0x8b949e, 0.92), fGeo);
    }

    const bodyGeo = new THREE.BoxGeometry(b.width, wallH, b.depth);
    m4.compose(
      new THREE.Vector3(b.x, baseY + minH + wallH * 0.5, b.z),
      q,
      new THREE.Vector3(1, 1, 1),
    );
    bodyGeo.applyMatrix4(m4);
    const fac = getFacadeMat(b, false);
    pushGeo(fac.key, fac.make, bodyGeo);

    if (!lightweight && b.kind !== 'wall') {
      const roofBaseY = baseY + minH + wallH;
      if (roofShape !== 'flat' && roofH > 0.4) {
        const isDepthMajor = b.depth > b.width;
        const rLen = (isDepthMajor ? b.depth : b.width) + 0.5;
        const rWid = (isDepthMajor ? b.width : b.depth) + 0.5;
        const roofGeo = buildRoofGeometryForShape(roofShape, rLen, rWid, roofH);
        const roofRot = b.rotation + (isDepthMajor ? Math.PI / 2 : 0);
        q.setFromAxisAngle(yAxis, roofRot);
        m4.compose(new THREE.Vector3(b.x, roofBaseY, b.z), q, new THREE.Vector3(1, 1, 1));
        roofGeo.applyMatrix4(m4);
        pushGeo(`roof_${roofColor}`, () => makeSolidMat(roofColor, 0.84), roofGeo);
      } else if (wallH >= 9) {
        // Parapet rim + rooftop mechanical box
        const rimGeo = new THREE.BoxGeometry(b.width + 0.16, 0.45, b.depth + 0.16);
        m4.compose(
          new THREE.Vector3(b.x, roofBaseY + 0.22, b.z),
          q,
          new THREE.Vector3(1, 1, 1),
        );
        rimGeo.applyMatrix4(m4);
        pushGeo('roof_parapet', () => makeSolidMat(0x64748b, 0.88), rimGeo);

        const unitGeo = new THREE.BoxGeometry(
          Math.min(3.8, b.width * 0.35),
          2.0,
          Math.min(3.8, b.depth * 0.35),
        );
        m4.compose(
          new THREE.Vector3(b.x, roofBaseY + 1.0, b.z),
          q,
          new THREE.Vector3(1, 1, 1),
        );
        unitGeo.applyMatrix4(m4);
        pushGeo('rooftop_unit', () => makeSolidMat(0x94a3b8, 0.85), unitGeo);
      }
    }
  }

  for (const [, bucket] of buckets) {
    if (bucket.geos.length === 0) continue;
    const merged = mergeGeometries(bucket.geos, false);
    for (const g of bucket.geos) g.dispose();
    if (merged) {
      const mesh = new THREE.Mesh(merged, bucket.material);
      group.add(mesh);
    }
  }

  return group;
}

function buildRoofGeometryForShape(
  shape: OsmRoofShape,
  length: number,
  width: number,
  roofHeight: number,
): THREE.BufferGeometry {
  if (shape === 'gabled') {
    return createGabledRoofGeometry(length, width, roofHeight);
  }
  if (shape === 'hipped') {
    return createHippedRoofGeometry(length, width, roofHeight);
  }
  if (shape === 'skillion') {
    return createSkillionRoofGeometry(length, width, roofHeight);
  }
  if (shape === 'dome') {
    const r = Math.min(length, width) * 0.5;
    const geo = new THREE.SphereGeometry(r, 12, 8, 0, Math.PI * 2, 0, Math.PI * 0.5);
    geo.scale(length / Math.max(0.5, r * 2), roofHeight / Math.max(0.5, r), width / Math.max(0.5, r * 2));
    return geo;
  }
  // pyramidal
  const cone = new THREE.ConeGeometry(Math.max(length, width) * 0.72, roofHeight, 4);
  cone.rotateY(Math.PI / 4);
  cone.translate(0, roofHeight * 0.5, 0);
  return cone;
}
