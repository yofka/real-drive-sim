import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type {
  IntersectionArm,
  IntersectionCluster,
  RouteData,
  RouteFeature,
  RouteSample,
  SurroundingRoadWay,
} from '../types/sim';
import {
  headingFromDelta,
  normalizeAngle,
  rightFromHeading,
  sampleRouteAtS,
} from '../services/geoProjection';
import { extractIntersections } from '../services/mapDataService';
import type { SignalColor } from './TrafficAI';

export type SignalRole = 'ego' | 'cross' | 'pedestrian' | 'pedestrian_cross';

export interface SignalMeshHandle {
  featureIndex: number;
  featureId: string;
  role: SignalRole;
  greenBulb: THREE.MeshStandardMaterial;
  yellowBulb?: THREE.MeshStandardMaterial;
  redBulb: THREE.MeshStandardMaterial;
  rightArrowBulb?: THREE.MeshStandardMaterial;
}

export interface IntersectionCornerApron {
  /** Corner apex in local XZ (relative to junction center) */
  x: number;
  z: number;
  /** Outward bisector azimuth pointing away from junction center */
  outHeading: number;
  /** Fillet radius used on this corner */
  filletRadius: number;
  /** Left-side arm heading bordering this corner */
  armAHeading: number;
  /** Right-side arm heading bordering this corner */
  armBHeading: number;
}

export interface IntersectionArmMetric {
  arm: IntersectionArm;
  halfWL: number;
  halfWR: number;
  reach: number;
}

export interface IntersectionPlazaGeometryData {
  /** Closed local-space XZ polygon of the filleted asphalt plaza */
  polygon: Array<{ x: number; z: number }>;
  /** Effective half-widths and reach distance from junction center for each arm */
  armMetrics: IntersectionArmMetric[];
  /** Convex corners between adjacent arms (used for corner aprons, tactile paving, pedestrian signals) */
  corners: IntersectionCornerApron[];
}

export interface IntersectionCrosswalkPlacement {
  armIndex: number;
  role: IntersectionArm['role'];
  /** Local XZ center relative to junction center */
  x: number;
  z: number;
  /** Outgoing arm azimuth (radians) */
  heading: number;
  /** Crosswalk span perpendicular to arm (meters) */
  width: number;
  /** Crosswalk depth along arm (meters) */
  depth: number;
  /** Stop line local XZ center & width (undefined on exit-only oneway arms) */
  stopLine?: { x: number; z: number; width: number };
}

function forwardFromHeading(heading: number): { ux: number; uz: number } {
  return { ux: Math.sin(heading), uz: -Math.cos(heading) };
}

/**
 * Pure helper: compute a clean, non-self-intersecting filleted asphalt plaza polygon (隅切り),
 * per-arm reach metrics, and convex corner apron metadata for any 2..6 arm intersection,
 * including oblique Japanese angles and separated dual-carriageway arterials (`dualExtraRight`).
 */
export function computeIntersectionPlazaGeometry(
  cluster: IntersectionCluster,
): IntersectionPlazaGeometryData {
  const arms = cluster.arms;
  if (!arms || arms.length < 2) {
    const r = Math.max(6.5, cluster.plazaRadius || 8);
    const poly: Array<{ x: number; z: number }> = [];
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2;
      poly.push({ x: Math.cos(a) * r, z: Math.sin(a) * r });
    }
    return { polygon: poly, armMetrics: [], corners: [] };
  }

  const dualExtra = cluster.dualExtraRight && cluster.dualExtraRight > 0.5 ? cluster.dualExtraRight : 0;
  const maxArmW = arms.reduce((m, a) => Math.max(m, a.roadWidth), 6.5);
  const baseReach = Math.min(12.5, Math.max(5.4, maxArmW * 0.48 + 2.0));

  const n = arms.length;
  const armMeta = arms.map((arm) => {
    const { ux, uz } = forwardFromHeading(arm.heading);
    const { rx, rz } = rightFromHeading(arm.heading);
    let halfWL = arm.roadWidth * 0.5;
    let halfWR = arm.roadWidth * 0.5;

    if (dualExtra > 0) {
      const diffFwd = Math.abs(normalizeAngle(arm.heading - cluster.approachHeading));
      const diffBack = Math.abs(
        normalizeAngle(arm.heading - normalizeAngle(cluster.approachHeading + Math.PI)),
      );
      if (diffFwd < 0.62) {
        halfWR += dualExtra;
      } else if (diffBack < 0.62) {
        halfWL += dualExtra;
      }
    }

    return { arm, ux, uz, rx, rz, halfWL, halfWR, reach: baseReach };
  });

  // Compute exact edge-line intersections & quadratic Bezier corner fillets between adjacent arms
  interface CornerFillet {
    valid: boolean;
    tStart: number;
    sEnd: number;
    cx: number;
    cz: number;
    pStart: { x: number; z: number };
    pEnd: { x: number; z: number };
    filletR: number;
  }

  const fillets: CornerFillet[] = [];
  const corners: IntersectionCornerApron[] = [];

  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const a = armMeta[i];
    const b = armMeta[j];
    let dAngle = b.arm.heading - a.arm.heading;
    while (dAngle <= 0) dAngle += Math.PI * 2;
    while (dAngle > Math.PI * 2) dAngle -= Math.PI * 2;

    if (dAngle > 0.38 && dAngle < Math.PI - 0.32) {
      // Solve a.r * a.halfWR + a.u * t = -b.r * b.halfWL + b.u * s
      const bx = -b.rx * b.halfWL - a.rx * a.halfWR;
      const bz = -b.rz * b.halfWL - a.rz * a.halfWR;
      const det = a.uz * b.ux - a.ux * b.uz;
      if (Math.abs(det) > 0.22) {
        const rawT = (bz * b.ux - bx * b.uz) / det;
        const rawS = (a.ux * bz - a.uz * bx) / det;
        const t = Math.max(1.2, Math.min(22, rawT));
        const s = Math.max(1.2, Math.min(22, rawS));

        const minSide = Math.min(a.arm.roadWidth, b.arm.roadWidth) * 0.5;
        const filletR = Math.max(4.4, Math.min(7.2, minSide * 0.95 + 1.4));
        const halfAng = dAngle * 0.5;
        const tangentLen = Math.max(2.6, Math.min(7.8, filletR / Math.max(0.45, Math.tan(halfAng))));

        const tStart = Math.min(24, t + tangentLen);
        const sEnd = Math.min(24, s + tangentLen);
        const cx = a.rx * a.halfWR + a.ux * t;
        const cz = a.rz * a.halfWR + a.uz * t;
        const pStart = { x: a.rx * a.halfWR + a.ux * tStart, z: a.rz * a.halfWR + a.uz * tStart };
        const pEnd = { x: -b.rx * b.halfWL + b.ux * sEnd, z: -b.rz * b.halfWL + b.uz * sEnd };

        if (tStart > a.reach) a.reach = tStart;
        if (sEnd > b.reach) b.reach = sEnd;

        fillets.push({ valid: true, tStart, sEnd, cx, cz, pStart, pEnd, filletR });

        // Outward bisector for corner sidewalk apron & pedestrian signal placement
        const midX = 0.25 * pStart.x + 0.5 * cx + 0.25 * pEnd.x;
        const midZ = 0.25 * pStart.z + 0.5 * cz + 0.25 * pEnd.z;
        const outH = headingFromDelta(midX, midZ);
        corners.push({
          x: midX,
          z: midZ,
          outHeading: outH,
          filletRadius: filletR,
          armAHeading: a.arm.heading,
          armBHeading: b.arm.heading,
        });
        continue;
      }
    }

    fillets.push({
      valid: false,
      tStart: a.reach,
      sEnd: b.reach,
      cx: 0,
      cz: 0,
      pStart: { x: 0, z: 0 },
      pEnd: { x: 0, z: 0 },
      filletR: 0,
    });
  }

  // Build closed boundary polygon walking clockwise around the arms & Bezier fillets
  const polygon: Array<{ x: number; z: number }> = [];
  const pushUnique = (x: number, z: number) => {
    const prev = polygon[polygon.length - 1];
    if (!prev || Math.hypot(prev.x - x, prev.z - z) > 0.15) {
      polygon.push({ x, z });
    }
  };

  for (let i = 0; i < n; i++) {
    const a = armMeta[i];
    const tipLeft = {
      x: a.ux * a.reach - a.rx * a.halfWL,
      z: a.uz * a.reach - a.rz * a.halfWL,
    };
    const tipRight = {
      x: a.ux * a.reach + a.rx * a.halfWR,
      z: a.uz * a.reach + a.rz * a.halfWR,
    };
    pushUnique(tipLeft.x, tipLeft.z);
    pushUnique(tipRight.x, tipRight.z);

    const fl = fillets[i];
    if (fl.valid) {
      const steps = 4;
      for (let k = 0; k <= steps; k++) {
        const tau = k / steps;
        const inv = 1 - tau;
        const px = inv * inv * fl.pStart.x + 2 * inv * tau * fl.cx + tau * tau * fl.pEnd.x;
        const pz = inv * inv * fl.pStart.z + 2 * inv * tau * fl.cz + tau * tau * fl.pEnd.z;
        pushUnique(px, pz);
      }
    }
  }

  // Drop closing duplicate if coincident with first point
  if (polygon.length > 2) {
    const first = polygon[0];
    const last = polygon[polygon.length - 1];
    if (Math.hypot(first.x - last.x, first.z - last.z) <= 0.15) {
      polygon.pop();
    }
  }

  return {
    polygon,
    armMetrics: armMeta.map(({ arm, halfWL, halfWR, reach }) => ({ arm, halfWL, halfWR, reach })),
    corners,
  };
}

export function computeIntersectionPlazaPolygon(
  cluster: IntersectionCluster,
): Array<{ x: number; z: number }> {
  return computeIntersectionPlazaGeometry(cluster).polygon;
}

/**
 * Pure helper: place crosswalks and stop lines outside the corner fillets on every radiating arm.
 */
export function computeIntersectionCrosswalks(
  cluster: IntersectionCluster,
): IntersectionCrosswalkPlacement[] {
  const { armMetrics } = computeIntersectionPlazaGeometry(cluster);
  const placements: IntersectionCrosswalkPlacement[] = [];
  const cwDepth = 3.4;

  for (let i = 0; i < armMetrics.length; i++) {
    const { arm, halfWL, halfWR, reach } = armMetrics[i];
    const { ux, uz } = forwardFromHeading(arm.heading);
    const { rx, rz } = rightFromHeading(arm.heading);

    const totalW = halfWL + halfWR;
    const latCenter = (halfWR - halfWL) * 0.5;
    const cwDist = reach + cwDepth * 0.5 + 0.35;
    const cwX = ux * cwDist + rx * latCenter;
    const cwZ = uz * cwDist + rz * latCenter;

    // Stop line sits 2.8m further out from the crosswalk on approaching lanes (keep-left = +r side)
    let stopLine: { x: number; z: number; width: number } | undefined;
    const isExitOnlyOneway = arm.role === 'ego_out' && arm.oneway;
    if (!isExitOnlyOneway) {
      const stopDist = cwDist + cwDepth * 0.5 + 1.5;
      let stopLat = 0;
      let stopW = arm.roadWidth * 0.92;
      if (arm.role === 'ego_in' && arm.oneway) {
        // Ego approaching one-way carriageway stays centered at 0 even when dualExtra expands -r side
        stopLat = 0;
        stopW = arm.roadWidth * 0.92;
      } else if (!arm.oneway) {
        // Two-way road: approaching lane is on the +r half
        stopLat = arm.roadWidth * 0.25;
        stopW = arm.roadWidth * 0.46;
      } else {
        stopLat = latCenter;
        stopW = totalW * 0.9;
      }
      stopLine = {
        x: ux * stopDist + rx * stopLat,
        z: uz * stopDist + rz * stopLat,
        width: stopW,
      };
    }

    placements.push({
      armIndex: i,
      role: arm.role,
      x: cwX,
      z: cwZ,
      heading: arm.heading,
      width: totalW * 0.94,
      depth: cwDepth,
      stopLine,
    });
  }

  return placements;
}

function pointToSegDistSq2D(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number {
  const abx = bx - ax;
  const abz = bz - az;
  const lenSq = abx * abx + abz * abz;
  const t =
    lenSq > 1e-6 ? Math.max(0, Math.min(1, ((px - ax) * abx + (pz - az) * abz) / lenSq)) : 0;
  const cx = ax + abx * t;
  const cz = az + abz * t;
  const dx = px - cx;
  const dz = pz - cz;
  return dx * dx + dz * dz;
}

/**
 * Pure helper: returns true if world point `(wx, wz)` falls inside the drivable asphalt
 * (+ curb safety margin `marginM`) of ANY ego route segment or surrounding OSM road way.
 */
export function isPointInsideAnyRoadAsphalt(
  wx: number,
  wz: number,
  samples: RouteSample[],
  surroundingRoads?: SurroundingRoadWay[],
  marginM = 0.75,
): boolean {
  for (let i = 0; i < samples.length - 1; i++) {
    const a = samples[i];
    const b = samples[i + 1];
    const clear = Math.max(a.roadWidth, b.roadWidth) * 0.5 + marginM;
    if (
      wx < Math.min(a.x, b.x) - clear ||
      wx > Math.max(a.x, b.x) + clear ||
      wz < Math.min(a.z, b.z) - clear ||
      wz > Math.max(a.z, b.z) + clear
    ) {
      continue;
    }
    if (pointToSegDistSq2D(wx, wz, a.x, a.z, b.x, b.z) < clear * clear) {
      return true;
    }
  }

  if (surroundingRoads && surroundingRoads.length > 0) {
    for (let wi = 0; wi < surroundingRoads.length; wi++) {
      const way = surroundingRoads[wi];
      const pts = way.points;
      const clear = way.roadWidth * 0.5 + marginM;
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        if (
          wx < Math.min(a.x, b.x) - clear ||
          wx > Math.max(a.x, b.x) + clear ||
          wz < Math.min(a.z, b.z) - clear ||
          wz > Math.max(a.z, b.z) + clear
        ) {
          continue;
        }
        if (pointToSegDistSq2D(wx, wz, a.x, a.z, b.x, b.z) < clear * clear) {
          return true;
        }
      }
    }
  }

  return false;
}

/**
 * Pure helper: resolves a guaranteed sidewalk-safe world XZ coordinate for a traffic signal pole.
 * If `(candX, candZ)` falls inside ANY ego carriageway or surrounding road asphalt (such as on
 * curved right-turn exits or dual-carriageway junctions), searches outward along the sidewalk
 * normal `(pushX, pushZ)` and along the curb `(fwdX, fwdZ)` until clear of ALL curbs.
 * Returns `null` if no safe sidewalk position exists within `maxShiftM`.
 */
export function resolveSafeSignalPolePosition(
  candX: number,
  candZ: number,
  pushX: number,
  pushZ: number,
  fwdX: number,
  fwdZ: number,
  samples: RouteSample[],
  surroundingRoads?: SurroundingRoadWay[],
  marginM = 0.85,
  maxShiftM = 11.0,
): { x: number; z: number; lateralShift: number } | null {
  if (!isPointInsideAnyRoadAsphalt(candX, candZ, samples, surroundingRoads, marginM)) {
    return { x: candX, z: candZ, lateralShift: 0 };
  }

  const pushLen = Math.hypot(pushX, pushZ) || 1;
  const px = pushX / pushLen;
  const pz = pushZ / pushLen;
  const fwdLen = Math.hypot(fwdX, fwdZ) || 1;
  const fx = fwdX / fwdLen;
  const fz = fwdZ / fwdLen;

  const alongOffsets = [0, 2.0, -2.0, 4.0, -4.0, 6.0];
  for (let shift = 0.6; shift <= maxShiftM + 1e-4; shift += 0.6) {
    for (let ai = 0; ai < alongOffsets.length; ai++) {
      const along = alongOffsets[ai];
      const wx = candX + px * shift + fx * along;
      const wz = candZ + pz * shift + fz * along;
      if (!isPointInsideAnyRoadAsphalt(wx, wz, samples, surroundingRoads, marginM)) {
        return { x: wx, z: wz, lateralShift: shift };
      }
    }
  }

  return null;
}

function makeCanvas(width: number, height: number): {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
} | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  return { canvas, ctx };
}

function createAsphaltTexture(): THREE.CanvasTexture | null {
  const c = makeCanvas(256, 256);
  if (!c) return null;
  const { canvas, ctx } = c;
  ctx.fillStyle = '#333840';
  ctx.fillRect(0, 0, 256, 256);

  // Subtle asphalt aggregate noise
  for (let i = 0; i < 4200; i++) {
    const x = Math.random() * 256;
    const y = Math.random() * 256;
    const v = 42 + Math.floor(Math.random() * 26);
    ctx.fillStyle = `rgb(${v},${v + 2},${v + 5})`;
    ctx.fillRect(x, y, 2, 2);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

function createTomarePavementTexture(): THREE.CanvasTexture | null {
  const c = makeCanvas(256, 512);
  if (!c) return null;
  const { canvas, ctx } = c;
  ctx.clearRect(0, 0, 256, 512);
  ctx.fillStyle = 'rgba(248, 250, 252, 0.92)';
  ctx.font = 'bold 124px "Noto Sans JP", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('止', 128, 105);
  ctx.fillText('ま', 128, 256);
  ctx.fillText('れ', 128, 405);
  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

function createStopSignTexture(): THREE.CanvasTexture | null {
  const c = makeCanvas(256, 256);
  if (!c) return null;
  const { canvas, ctx } = c;
  ctx.clearRect(0, 0, 256, 256);

  // Japanese red inverted triangle with white border
  ctx.beginPath();
  ctx.moveTo(16, 28);
  ctx.lineTo(240, 28);
  ctx.lineTo(128, 232);
  ctx.closePath();
  ctx.fillStyle = '#c81e1e';
  ctx.fill();
  ctx.lineWidth = 10;
  ctx.strokeStyle = '#ffffff';
  ctx.stroke();

  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 50px "Noto Sans JP", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('止まれ', 128, 106);
  ctx.font = 'bold 26px sans-serif';
  ctx.fillText('STOP', 128, 152);

  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

function createZebraTexture(repeatX = 1): THREE.CanvasTexture | null {
  const c = makeCanvas(256, 128);
  if (!c) return null;
  const { canvas, ctx } = c;
  ctx.clearRect(0, 0, 256, 128);
  ctx.fillStyle = 'rgba(248, 250, 252, 0.92)';
  for (let x = 10; x < 246; x += 32) {
    ctx.fillRect(x, 8, 18, 112);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.repeat.set(repeatX, 1);
  tex.needsUpdate = true;
  return tex;
}

function createRightArrowLensTexture(): THREE.CanvasTexture | null {
  const c = makeCanvas(128, 128);
  if (!c) return null;
  const { canvas, ctx } = c;
  ctx.fillStyle = '#071a14';
  ctx.fillRect(0, 0, 128, 128);

  ctx.strokeStyle = '#34d399';
  ctx.fillStyle = '#34d399';
  ctx.lineWidth = 14;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(24, 64);
  ctx.lineTo(86, 64);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(106, 64);
  ctx.lineTo(72, 34);
  ctx.lineTo(72, 94);
  ctx.closePath();
  ctx.fill();

  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

function createIntersectionNameplateTexture(name: string): THREE.CanvasTexture | null {
  const c = makeCanvas(512, 144);
  if (!c) return null;
  const { canvas, ctx } = c;

  // Classic Japanese white-and-navy intersection nameplate (交差点名標識板)
  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(0, 0, 512, 144);

  ctx.strokeStyle = '#1e3a8a';
  ctx.lineWidth = 10;
  ctx.strokeRect(9, 9, 494, 126);

  const label = name.length > 9 ? `${name.slice(0, 9)}…` : name;
  const fontSize = label.length <= 3 ? 68 : label.length <= 5 ? 56 : 42;
  ctx.fillStyle = '#0f172a';
  ctx.font = `bold ${fontSize}px "Noto Sans JP", "Hiragino Kaku Gothic ProN", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, 256, 74);

  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

type ArrowKind = 'straight' | 'left' | 'right' | 'straight_left' | 'straight_right';

function createArrowTexture(kind: ArrowKind): THREE.CanvasTexture | null {
  const c = makeCanvas(128, 256);
  if (!c) return null;
  const { canvas, ctx } = c;
  ctx.clearRect(0, 0, 128, 256);
  ctx.fillStyle = 'rgba(248, 250, 252, 0.92)';
  ctx.strokeStyle = 'rgba(248, 250, 252, 0.92)';
  ctx.lineWidth = 16;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const drawStraight = (cx: number) => {
    ctx.beginPath();
    ctx.moveTo(cx, 224);
    ctx.lineTo(cx, 58);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx, 22);
    ctx.lineTo(cx - 28, 76);
    ctx.lineTo(cx + 28, 76);
    ctx.closePath();
    ctx.fill();
  };

  const drawTurn = (cx: number, dir: -1 | 1, yTurn = 112) => {
    ctx.beginPath();
    ctx.moveTo(cx, 224);
    ctx.lineTo(cx, yTurn + 26);
    ctx.quadraticCurveTo(cx, yTurn, cx + dir * 28, yTurn);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx + dir * 48, yTurn);
    ctx.lineTo(cx + dir * 18, yTurn - 28);
    ctx.lineTo(cx + dir * 18, yTurn + 28);
    ctx.closePath();
    ctx.fill();
  };

  if (kind === 'straight') {
    drawStraight(64);
  } else if (kind === 'left') {
    drawTurn(68, -1, 82);
  } else if (kind === 'right') {
    drawTurn(60, 1, 82);
  } else if (kind === 'straight_left') {
    drawStraight(76);
    drawTurn(76, -1, 128);
  } else {
    drawStraight(52);
    drawTurn(52, 1, 128);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

function normalizeGeoForMerge(geo: THREE.BufferGeometry): THREE.BufferGeometry {
  const out = geo.index ? geo.toNonIndexed() : geo;
  if (!out.getAttribute('normal')) out.computeVertexNormals();
  const pos = out.getAttribute('position');
  if (!out.getAttribute('uv')) {
    out.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(pos.count * 2), 2));
  }
  for (const key of Object.keys(out.attributes)) {
    if (key !== 'position' && key !== 'normal' && key !== 'uv') {
      out.deleteAttribute(key);
    }
  }
  return out;
}

function buildRibbonGeometry(
  samples: RouteSample[],
  offsetLeftFn: (s: RouteSample) => number,
  offsetRightFn: (s: RouteSample) => number,
  y: number,
  uvScaleV = 0.2,
): THREE.BufferGeometry {
  const n = samples.length;
  const positions = new Float32Array(n * 2 * 3);
  const normals = new Float32Array(n * 2 * 3);
  const uvs = new Float32Array(n * 2 * 2);
  const indices: number[] = [];

  for (let i = 0; i < n; i++) {
    const smp = samples[i];
    const { rx, rz } = rightFromHeading(smp.heading);
    const lOff = offsetLeftFn(smp);
    const rOff = offsetRightFn(smp);

    const lx = smp.x + rx * lOff;
    const lz = smp.z + rz * lOff;
    const rxPos = smp.x + rx * rOff;
    const rzPos = smp.z + rz * rOff;

    const baseY = (smp.y ?? 0) + y;
    const vIdx = i * 2;
    positions[vIdx * 3] = lx;
    positions[vIdx * 3 + 1] = baseY;
    positions[vIdx * 3 + 2] = lz;

    positions[(vIdx + 1) * 3] = rxPos;
    positions[(vIdx + 1) * 3 + 1] = baseY;
    positions[(vIdx + 1) * 3 + 2] = rzPos;

    normals[vIdx * 3 + 1] = 1;
    normals[(vIdx + 1) * 3 + 1] = 1;

    uvs[vIdx * 2] = 0;
    uvs[vIdx * 2 + 1] = smp.s * uvScaleV;
    uvs[(vIdx + 1) * 2] = 1;
    uvs[(vIdx + 1) * 2 + 1] = smp.s * uvScaleV;

    if (i < n - 1) {
      const a = vIdx;
      const b = vIdx + 1;
      const c = vIdx + 2;
      const d = vIdx + 3;
      indices.push(a, b, c, b, d, c);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  return geo;
}

function buildVerticalSkirtGeometry(
  samples: RouteSample[],
  offsetFn: (s: RouteSample) => number,
  yTop: number,
  yBottom: number,
  facingOutwardSign: -1 | 1,
): THREE.BufferGeometry {
  const n = samples.length;
  const positions = new Float32Array(n * 2 * 3);
  const indices: number[] = [];

  for (let i = 0; i < n; i++) {
    const smp = samples[i];
    const { rx, rz } = rightFromHeading(smp.heading);
    const off = offsetFn(smp);
    const px = smp.x + rx * off;
    const pz = smp.z + rz * off;
    const baseY = smp.y ?? 0;
    const vIdx = i * 2;

    positions[vIdx * 3] = px;
    positions[vIdx * 3 + 1] = baseY + yTop;
    positions[vIdx * 3 + 2] = pz;

    positions[(vIdx + 1) * 3] = px;
    positions[(vIdx + 1) * 3 + 1] = baseY + yBottom;
    positions[(vIdx + 1) * 3 + 2] = pz;

    if (i < n - 1) {
      const a = vIdx;
      const b = vIdx + 1;
      const c = vIdx + 2;
      const d = vIdx + 3;
      if (facingOutwardSign > 0) {
        indices.push(a, c, b, b, c, d);
      } else {
        indices.push(a, b, c, b, d, c);
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

export class RoadBuilder {
  public group = new THREE.Group();
  public signals: SignalMeshHandle[] = [];

  constructor(route: RouteData, startS: number, endS: number, isRain: boolean) {
    const minS = Math.max(0, startS - 120);
    const maxS = Math.min(route.totalLengthMeters, endS + 180);
    const activeSamples = route.samples.filter((smp) => smp.s >= minS && smp.s <= maxS);
    if (activeSamples.length < 2) return;

    const intersections =
      route.intersections ??
      extractIntersections(route.samples, route.features, route.surroundingRoads);

    this.buildRoadSurfaces(activeSamples, isRain);
    this.buildLaneMarkings(activeSamples);
    if (route.surroundingRoads && route.surroundingRoads.length > 0) {
      this.buildSurroundingRoads(route.surroundingRoads, activeSamples, isRain);
      this.buildDualCarriagewayMedians(
        activeSamples,
        route.surroundingRoads,
        route.features,
        intersections,
      );
    }
    const covered = this.buildIntersections(
      intersections,
      route.samples,
      route.surroundingRoads,
      minS,
      maxS,
      isRain,
    );
    this.buildRoadsideFurniture(activeSamples, intersections, route.samples, route.surroundingRoads);
    this.buildFeatures(route.features, activeSamples, minS, maxS, route.surroundingRoads, covered);
  }

  private buildRoadSurfaces(samples: RouteSample[], isRain: boolean): void {
    const asphaltTex = createAsphaltTexture();
    const asphaltMat = new THREE.MeshStandardMaterial({
      map: asphaltTex,
      roughness: isRain ? 0.25 : 0.88,
      metalness: isRain ? 0.25 : 0.04,
      color: isRain ? 0x6b7280 : 0xffffff,
    });

    const roadGeo = buildRibbonGeometry(
      samples,
      (s) => -s.roadWidth / 2,
      (s) => s.roadWidth / 2,
      0.02,
      0.22,
    );
    const roadMesh = new THREE.Mesh(roadGeo, asphaltMat);
    roadMesh.receiveShadow = true;
    this.group.add(roadMesh);

    // Sidewalks / shoulders on both sides
    const sidewalkMat = new THREE.MeshStandardMaterial({
      color: 0xbec5ce,
      roughness: 0.92,
    });
    const leftSwGeo = buildRibbonGeometry(
      samples,
      (s) => -s.roadWidth / 2 - (s.hasSidewalk ? 2.0 : 0.7),
      (s) => -s.roadWidth / 2,
      0.08,
    );
    const rightSwGeo = buildRibbonGeometry(
      samples,
      (s) => s.roadWidth / 2,
      (s) => s.roadWidth / 2 + (s.hasSidewalk ? 2.0 : 0.7),
      0.08,
    );
    this.group.add(new THREE.Mesh(leftSwGeo, sidewalkMat));
    this.group.add(new THREE.Mesh(rightSwGeo, sidewalkMat));

    // Concrete curb / roadbed skirts down to -0.8m so sidewalks sit solidly onto the carved terrain bed
    const skirtMat = new THREE.MeshStandardMaterial({
      color: 0x8f99a6,
      roughness: 0.95,
      side: THREE.DoubleSide,
    });
    const leftSkirt = buildVerticalSkirtGeometry(
      samples,
      (s) => -s.roadWidth / 2 - (s.hasSidewalk ? 2.0 : 0.7),
      0.08,
      -0.8,
      -1,
    );
    const rightSkirt = buildVerticalSkirtGeometry(
      samples,
      (s) => s.roadWidth / 2 + (s.hasSidewalk ? 2.0 : 0.7),
      0.08,
      -0.8,
      1,
    );
    this.group.add(new THREE.Mesh(leftSkirt, skirtMat), new THREE.Mesh(rightSkirt, skirtMat));

    // School-zone green belt along left shoulder!
    const schoolSamples = samples.filter((s) => s.category === 'school_zone');
    if (schoolSamples.length > 2) {
      const greenBeltMat = new THREE.MeshBasicMaterial({ color: 0x1e8449 });
      for (let i = 0; i < samples.length - 1; i++) {
        if (samples[i].category !== 'school_zone') continue;
        const seg = [samples[i], samples[i + 1]];
        const gbGeo = buildRibbonGeometry(
          seg,
          (s) => -s.roadWidth / 2 + 0.08,
          (s) => -s.roadWidth / 2 + 0.65,
          0.032,
        );
        this.group.add(new THREE.Mesh(gbGeo, greenBeltMat));
      }
    }
  }

  private buildLaneMarkings(samples: RouteSample[]): void {
    const whiteMat = new THREE.MeshBasicMaterial({ color: 0xf4f7fa });
    const yellowMat = new THREE.MeshBasicMaterial({ color: 0xf59e0b });

    // Outer white edge lines
    const leftEdgeGeo = buildRibbonGeometry(
      samples,
      (s) => -s.roadWidth / 2 + 0.14,
      (s) => -s.roadWidth / 2 + 0.28,
      0.035,
    );
    const rightEdgeGeo = buildRibbonGeometry(
      samples,
      (s) => s.roadWidth / 2 - 0.28,
      (s) => s.roadWidth / 2 - 0.14,
      0.035,
    );
    this.group.add(new THREE.Mesh(leftEdgeGeo, whiteMat));
    this.group.add(new THREE.Mesh(rightEdgeGeo, whiteMat));

    const whiteDashGeos: THREE.BufferGeometry[] = [];
    const yellowLineGeos: THREE.BufferGeometry[] = [];

    for (let i = 0; i < samples.length - 1; i++) {
      const a = samples[i];
      const b = samples[i + 1];

      if (a.oneway) {
        // True one-way carriageway: NO yellow 2-way centerline!
        // Divide full roadWidth [-rw/2, +rw/2] into `a.lanes` equal same-direction lanes.
        const totalLanes = Math.max(1, Math.min(5, a.lanes));
        if (totalLanes >= 2 && Math.floor(a.s / 6) % 2 === 0) {
          for (let k = 1; k < totalLanes; k++) {
            const frac = k / totalLanes;
            whiteDashGeos.push(
              normalizeGeoForMerge(
                buildRibbonGeometry(
                  [a, b],
                  (s) => -s.roadWidth * 0.5 + s.roadWidth * frac - 0.075,
                  (s) => -s.roadWidth * 0.5 + s.roadWidth * frac + 0.075,
                  0.036,
                ),
              ),
            );
          }
        }
        continue;
      }

      // Two-way road centerline
      if (a.roadWidth < 5.3) continue;
      if (a.yellowCenterLine) {
        yellowLineGeos.push(
          normalizeGeoForMerge(buildRibbonGeometry([a, b], () => -0.09, () => 0.09, 0.036)),
        );
      } else if (Math.floor(a.s / 5) % 2 === 0) {
        whiteDashGeos.push(
          normalizeGeoForMerge(buildRibbonGeometry([a, b], () => -0.08, () => 0.08, 0.036)),
        );
      }

      // Two-way multi-lane divider dashed lines (片側2車線 = 4 lanes, 片側3車線 = 6 lanes)
      const lanesPerDir = Math.floor(a.lanes / 2);
      if (lanesPerDir >= 2 && Math.floor(a.s / 6) % 2 === 0) {
        for (let k = 1; k < lanesPerDir; k++) {
          const frac = k / lanesPerDir;
          whiteDashGeos.push(
            normalizeGeoForMerge(
              buildRibbonGeometry(
                [a, b],
                (s) => -s.roadWidth * 0.5 * frac - 0.07,
                (s) => -s.roadWidth * 0.5 * frac + 0.07,
                0.036,
              ),
            ),
            normalizeGeoForMerge(
              buildRibbonGeometry(
                [a, b],
                (s) => s.roadWidth * 0.5 * frac - 0.07,
                (s) => s.roadWidth * 0.5 * frac + 0.07,
                0.036,
              ),
            ),
          );
        }
      }
    }

    if (whiteDashGeos.length > 0) {
      const merged = mergeGeometries(whiteDashGeos, false);
      for (const g of whiteDashGeos) g.dispose();
      if (merged) this.group.add(new THREE.Mesh(merged, whiteMat));
    }
    if (yellowLineGeos.length > 0) {
      const merged = mergeGeometries(yellowLineGeos, false);
      for (const g of yellowLineGeos) g.dispose();
      if (merged) this.group.add(new THREE.Mesh(merged, yellowMat));
    }
  }

  /**
   * Render surrounding real OSM road network (parallel opposite dual-carriageways + real-angle
   * intersecting streets) batched into ~4 draw calls at y+0.014 (6mm below ego road to avoid Z-fighting).
   */
  private buildSurroundingRoads(
    surroundingRoads: SurroundingRoadWay[],
    activeSamples: RouteSample[],
    isRain: boolean,
  ): void {
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const s of activeSamples) {
      if (s.x < minX) minX = s.x;
      if (s.x > maxX) maxX = s.x;
      if (s.z < minZ) minZ = s.z;
      if (s.z > maxZ) maxZ = s.z;
    }
    const pad = 125;

    const asphaltGeos: THREE.BufferGeometry[] = [];
    const sidewalkGeos: THREE.BufferGeometry[] = [];
    const whiteGeos: THREE.BufferGeometry[] = [];
    const yellowGeos: THREE.BufferGeometry[] = [];

    const pushSegQuad = (
      target: THREE.BufferGeometry[],
      ax: number,
      ay: number,
      az: number,
      bx: number,
      by: number,
      bz: number,
      rx: number,
      rz: number,
      offL: number,
      offR: number,
      yOff: number,
    ) => {
      const pos = new Float32Array([
        ax + rx * offL, ay + yOff, az + rz * offL,
        ax + rx * offR, ay + yOff, az + rz * offR,
        bx + rx * offL, by + yOff, bz + rz * offL,
        ax + rx * offR, ay + yOff, az + rz * offR,
        bx + rx * offR, by + yOff, bz + rz * offR,
        bx + rx * offL, by + yOff, bz + rz * offL,
      ]);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      geo.setAttribute(
        'normal',
        new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]), 3),
      );
      geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(12), 2));
      target.push(geo);
    };

    for (const way of surroundingRoads) {
      const pts = way.points;
      if (pts.length < 2) continue;
      const halfW = way.roadWidth * 0.5;
      let distAccum = 0;

      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        if (
          Math.max(a.x, b.x) < minX - pad ||
          Math.min(a.x, b.x) > maxX + pad ||
          Math.max(a.z, b.z) < minZ - pad ||
          Math.min(a.z, b.z) > maxZ + pad
        ) {
          continue;
        }
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const len = Math.hypot(dx, dz);
        if (len < 0.4) continue;
        const hdg = headingFromDelta(dx, dz);
        const { rx, rz } = rightFromHeading(hdg);

        // Asphalt surface at y + 0.014 (6mm below ego road y + 0.020)
        pushSegQuad(asphaltGeos, a.x, a.y, a.z, b.x, b.y, b.z, rx, rz, -halfW, halfW, 0.014);

        // Flanking sidewalks for arterial/shopping surrounding roads
        if (way.hasSidewalk) {
          const swW = 1.6;
          pushSegQuad(sidewalkGeos, a.x, a.y, a.z, b.x, b.y, b.z, rx, rz, -halfW - swW, -halfW, 0.068);
          pushSegQuad(sidewalkGeos, a.x, a.y, a.z, b.x, b.y, b.z, rx, rz, halfW, halfW + swW, 0.068);
        }

        // White edge lines
        pushSegQuad(whiteGeos, a.x, a.y, a.z, b.x, b.y, b.z, rx, rz, -halfW + 0.14, -halfW + 0.28, 0.026);
        pushSegQuad(whiteGeos, a.x, a.y, a.z, b.x, b.y, b.z, rx, rz, halfW - 0.28, halfW - 0.14, 0.026);

        // Centerline / lane dividers
        if (way.oneway) {
          const totalLanes = Math.max(1, Math.min(5, way.lanes));
          if (totalLanes >= 2 && Math.floor(distAccum / 6) % 2 === 0) {
            for (let k = 1; k < totalLanes; k++) {
              const off = -halfW + way.roadWidth * (k / totalLanes);
              pushSegQuad(whiteGeos, a.x, a.y, a.z, b.x, b.y, b.z, rx, rz, off - 0.07, off + 0.07, 0.027);
            }
          }
        } else if (way.roadWidth >= 5.3) {
          if (way.yellowCenterLine) {
            pushSegQuad(yellowGeos, a.x, a.y, a.z, b.x, b.y, b.z, rx, rz, -0.08, 0.08, 0.027);
          } else if (Math.floor(distAccum / 6) % 2 === 0) {
            pushSegQuad(whiteGeos, a.x, a.y, a.z, b.x, b.y, b.z, rx, rz, -0.07, 0.07, 0.027);
          }
        }

        distAccum += len;
      }
    }

    const addMerged = (geos: THREE.BufferGeometry[], mat: THREE.Material) => {
      if (geos.length === 0) return;
      const merged = mergeGeometries(geos, false);
      for (const g of geos) g.dispose();
      if (merged) this.group.add(new THREE.Mesh(merged, mat));
    };

    addMerged(
      asphaltGeos,
      new THREE.MeshStandardMaterial({
        color: isRain ? 0x2c323b : 0x3b414b,
        roughness: isRain ? 0.3 : 0.9,
        metalness: isRain ? 0.2 : 0.04,
      }),
    );
    addMerged(
      sidewalkGeos,
      new THREE.MeshStandardMaterial({ color: 0xb6bec8, roughness: 0.92 }),
    );
    addMerged(whiteGeos, new THREE.MeshBasicMaterial({ color: 0xe2e8f0 }));
    addMerged(yellowGeos, new THREE.MeshBasicMaterial({ color: 0xf59e0b }));
  }

  /**
   * Generate raised concrete curbs + landscaped green central medians between our oneway=yes
   * carriageway and its parallel opposite carriageway, opening cleanly (+/-14m) at junctions.
   */
  private buildDualCarriagewayMedians(
    activeSamples: RouteSample[],
    surroundingRoads: SurroundingRoadWay[],
    features: RouteFeature[],
    intersections?: IntersectionCluster[],
  ): void {
    const oppWays = surroundingRoads.filter((w) => w.isOppositeCarriageway && w.points.length >= 2);
    if (oppWays.length === 0) return;

    const junctionFeatures = features.filter(
      (f) =>
        f.kind === 'traffic_signal' ||
        f.kind === 'crosswalk' ||
        f.kind === 'turn_left' ||
        f.kind === 'turn_right' ||
        f.kind === 'stop_sign',
    );

    const curbGeos: THREE.BufferGeometry[] = [];
    const shrubGeos: THREE.BufferGeometry[] = [];
    const m4 = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const yAxis = new THREE.Vector3(0, 1, 0);

    for (let i = 0; i < activeSamples.length - 1; i++) {
      const a = activeSamples[i];
      const b = activeSamples[i + 1];
      if (!a.oneway) continue;

      // Leave clean opening around intersections (wider than filleted plaza + crosswalks), crosswalks, and turns
      let nearJunction = false;
      for (let fi = 0; fi < junctionFeatures.length; fi++) {
        if (Math.abs(junctionFeatures[fi].s - a.s) < 15) {
          nearJunction = true;
          break;
        }
      }
      if (!nearJunction && intersections) {
        for (let ii = 0; ii < intersections.length; ii++) {
          const ix = intersections[ii];
          if (Math.abs(ix.s - a.s) < Math.max(16, ix.plazaRadius + 5.5)) {
            nearJunction = true;
            break;
          }
        }
      }
      if (nearJunction) continue;

      const { rx, rz } = rightFromHeading(a.heading);
      const egoHalfW = a.roadWidth * 0.5;
      let bestGap = Infinity;
      let bestMedOffset = 0;

      // Find nearest opposite-carriageway segment on our right side (d > 0)
      for (let wi = 0; wi < oppWays.length; wi++) {
        const way = oppWays[wi];
        const oppHalfW = way.roadWidth * 0.5;
        const pts = way.points;
        for (let pi = 0; pi < pts.length - 1; pi++) {
          const p0 = pts[pi];
          const p1 = pts[pi + 1];
          const mx = (p0.x + p1.x) * 0.5;
          const mz = (p0.z + p1.z) * 0.5;
          const dx = mx - a.x;
          const dz = mz - a.z;
          const along = dx * Math.sin(a.heading) - dz * Math.cos(a.heading);
          if (Math.abs(along) > 22) continue;
          const lateral = dx * rx + dz * rz;
          if (lateral <= egoHalfW + 0.5) continue;
          const gap = lateral - egoHalfW - oppHalfW;
          if (gap >= 0.7 && gap <= 6.8 && gap < bestGap) {
            bestGap = gap;
            bestMedOffset = egoHalfW + gap * 0.5;
          }
        }
      }

      if (!Number.isFinite(bestGap)) continue;

      const segLen = Math.hypot(b.x - a.x, b.z - a.z);
      if (segLen < 0.5) continue;
      const medW = Math.max(0.55, Math.min(4.6, bestGap - 0.15));
      const cx = (a.x + b.x) * 0.5 + rx * bestMedOffset;
      const cz = (a.z + b.z) * 0.5 + rz * bestMedOffset;
      const cy = ((a.y ?? 0) + (b.y ?? 0)) * 0.5;

      q.setFromAxisAngle(yAxis, -a.heading);
      const curbBox = new THREE.BoxGeometry(medW, 0.24, segLen + 0.25);
      m4.compose(new THREE.Vector3(cx, cy + 0.12, cz), q, new THREE.Vector3(1, 1, 1));
      curbBox.applyMatrix4(m4);
      curbGeos.push(normalizeGeoForMerge(curbBox));
      curbBox.dispose();

      // Landscaped green shrub belt when median is wide enough (>= 1.1m)
      if (medW >= 1.05) {
        const shrubBox = new THREE.BoxGeometry(medW * 0.62, 0.52, segLen * 0.92);
        m4.compose(new THREE.Vector3(cx, cy + 0.44, cz), q, new THREE.Vector3(1, 1, 1));
        shrubBox.applyMatrix4(m4);
        shrubGeos.push(normalizeGeoForMerge(shrubBox));
        shrubBox.dispose();
      }
    }

    if (curbGeos.length > 0) {
      const merged = mergeGeometries(curbGeos, false);
      for (const g of curbGeos) g.dispose();
      if (merged) {
        this.group.add(
          new THREE.Mesh(merged, new THREE.MeshStandardMaterial({ color: 0xbec5ce, roughness: 0.92 })),
        );
      }
    }
    if (shrubGeos.length > 0) {
      const merged = mergeGeometries(shrubGeos, false);
      for (const g of shrubGeos) g.dispose();
      if (merged) {
        this.group.add(
          new THREE.Mesh(merged, new THREE.MeshStandardMaterial({ color: 0x2f6b3c, roughness: 0.95 })),
        );
      }
    }
  }

  /**
   * Step 2: Render realistic Japanese intersections — filleted asphalt corner plazas (隅切り),
   * sidewalk corner aprons + yellow tactile blocks (点字ブロック), white dashed right-turn guide
   * arcs (右折誘導線), full-arm crosswalks & stop lines outside fillets, and Japanese diagonal
   * far-side multi-signals (main + auxiliary + green right-turn arrow + pedestrian 2-bulb signals +
   * perpendicular inverse-phase cross-street signals + white-and-navy Japanese nameplate).
   */
  private buildIntersections(
    intersections: IntersectionCluster[],
    allSamples: RouteSample[],
    surroundingRoads: SurroundingRoadWay[] | undefined,
    minS: number,
    maxS: number,
    isRain: boolean,
  ): { signalFeatureIndices: Set<number>; crosswalkZonesS: Array<{ s: number; radius: number }> } {
    const signalFeatureIndices = new Set<number>();
    const crosswalkZonesS: Array<{ s: number; radius: number }> = [];
    if (intersections.length === 0) {
      return { signalFeatureIndices, crosswalkZonesS };
    }

    const asphaltTex = createAsphaltTexture();
    const plazaMat = new THREE.MeshStandardMaterial({
      map: asphaltTex,
      roughness: isRain ? 0.25 : 0.88,
      metalness: isRain ? 0.25 : 0.04,
      color: isRain ? 0x6b7280 : 0xffffff,
    });
    const apronMat = new THREE.MeshStandardMaterial({ color: 0xc2c9d2, roughness: 0.92 });
    const tactileMat = new THREE.MeshBasicMaterial({ color: 0xfacc15 });
    const whiteMat = new THREE.MeshBasicMaterial({ color: 0xf8fafc });
    const poleMat = new THREE.MeshStandardMaterial({ color: 0x94a3b8, metalness: 0.38, roughness: 0.48 });
    const housingMat = new THREE.MeshStandardMaterial({ color: 0x263140, roughness: 0.58 });
    const visorMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.65 });
    const rightArrowTex = createRightArrowLensTexture();

    const bulbGeo = new THREE.SphereGeometry(0.16, 12, 12);
    const visorGeo = new THREE.CylinderGeometry(0.18, 0.18, 0.22, 10, 1, true, 0, Math.PI);
    const pedLensGeo = new THREE.PlaneGeometry(0.24, 0.24);
    const zebraMatCache = new Map<number, THREE.MeshBasicMaterial>();
    const getZebraMat = (repeatX: number): THREE.MeshBasicMaterial => {
      let mat = zebraMatCache.get(repeatX);
      if (!mat) {
        mat = new THREE.MeshBasicMaterial({ map: createZebraTexture(repeatX), transparent: true });
        zebraMatCache.set(repeatX, mat);
      }
      return mat;
    };

    const addVehicularGantry = (
      parent: THREE.Group,
      opts: {
        px: number;
        py: number;
        pz: number;
        /** World heading of vehicles this signal faces (lenses look back along -heading) */
        facingHeading: number;
        /** +1 = pole on driver's left (arm extends +localX right), -1 = pole on driver's right (arm extends -localX left) */
        armDir: 1 | -1;
        armLen: number;
        featureIndex: number;
        featureId: string;
        role: 'ego' | 'cross';
        withRightArrow?: boolean;
        nameplate?: string;
        withPedestrian?: { role: 'pedestrian' | 'pedestrian_cross'; yawOffset: number };
      },
    ) => {
      const g = new THREE.Group();
      g.userData.__signalPole = true;
      g.position.set(opts.px, opts.py, opts.pz);
      g.rotation.y = -opts.facingHeading;

      const poleH = 5.75;
      const armY = 5.42;
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.125, poleH, 8), poleMat);
      pole.position.y = poleH * 0.5;
      g.add(pole);

      const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.062, 0.068, opts.armLen, 8), poleMat);
      arm.rotation.z = Math.PI / 2;
      arm.position.set(opts.armDir * (opts.armLen * 0.5), armY, 0);
      g.add(arm);

      const headX = opts.armDir * Math.min(opts.armLen - 0.95, Math.max(1.5, opts.armLen * 0.68));
      const housing = new THREE.Mesh(new THREE.BoxGeometry(1.62, 0.52, 0.34), housingMat);
      housing.position.set(headX, armY, 0.08);
      g.add(housing);

      const greenMat = new THREE.MeshStandardMaterial({
        color: 0x064e3b,
        emissive: 0x10b981,
        emissiveIntensity: opts.role === 'ego' ? 1.8 : 0.05,
      });
      const yellowMat = new THREE.MeshStandardMaterial({
        color: 0x78350f,
        emissive: 0xf59e0b,
        emissiveIntensity: 0.05,
      });
      const redMat = new THREE.MeshStandardMaterial({
        color: 0x7f1d1d,
        emissive: 0xef4444,
        emissiveIntensity: opts.role === 'ego' ? 0.05 : 2.0,
      });

      // Strict Japan standard order left-to-right: Green (青), Yellow (黄), Red (赤)
      const lensOffsets: Array<[number, THREE.MeshStandardMaterial]> = [
        [-0.47, greenMat],
        [0, yellowMat],
        [0.47, redMat],
      ];
      for (const [ox, mat] of lensOffsets) {
        const bulb = new THREE.Mesh(bulbGeo, mat);
        bulb.position.set(headX + ox, armY, 0.25);
        g.add(bulb);

        const visor = new THREE.Mesh(visorGeo, visorMat);
        visor.rotation.x = Math.PI / 2;
        visor.position.set(headX + ox, armY + 0.04, 0.32);
        g.add(visor);
      }

      let rightArrowBulb: THREE.MeshStandardMaterial | undefined;
      if (opts.withRightArrow) {
        const arrowHousing = new THREE.Mesh(new THREE.BoxGeometry(0.52, 0.48, 0.3), housingMat);
        arrowHousing.position.set(headX + 0.47, armY - 0.5, 0.08);
        g.add(arrowHousing);

        rightArrowBulb = new THREE.MeshStandardMaterial({
          color: 0x064e3b,
          map: rightArrowTex,
          emissive: 0x10b981,
          emissiveMap: rightArrowTex,
          emissiveIntensity: 1.6,
        });
        const arrowLens = new THREE.Mesh(new THREE.PlaneGeometry(0.38, 0.38), rightArrowBulb);
        arrowLens.position.set(headX + 0.47, armY - 0.5, 0.24);
        g.add(arrowLens);
      }

      if (opts.nameplate) {
        const plateTex = createIntersectionNameplateTexture(opts.nameplate);
        const plateMat = new THREE.MeshStandardMaterial({
          map: plateTex,
          color: 0xffffff,
          roughness: 0.45,
        });
        const plateW = Math.min(2.1, Math.max(1.3, opts.nameplate.length * 0.34 + 0.55));
        const plateX =
          opts.armDir > 0
            ? Math.max(0.95, headX - 0.85 - plateW * 0.55)
            : Math.min(-0.95, headX + 0.85 + plateW * 0.55);
        const plateY = Math.abs(plateX - headX) < 1.1 ? armY + 0.58 : armY;
        const plate = new THREE.Mesh(new THREE.BoxGeometry(plateW, 0.46, 0.06), plateMat);
        plate.position.set(plateX, plateY, 0.14);
        g.add(plate);
      }

      this.signals.push({
        featureIndex: opts.featureIndex,
        featureId: opts.featureId,
        role: opts.role,
        greenBulb: greenMat,
        yellowBulb: yellowMat,
        redBulb: redMat,
        rightArrowBulb,
      });

      // Co-mounted Japanese vertical 2-bulb pedestrian signal (歩行者用信号機) on the same corner pole
      if (opts.withPedestrian) {
        const pedGroup = new THREE.Group();
        pedGroup.position.set(0, 3.3, 0);
        pedGroup.rotation.y = opts.withPedestrian.yawOffset;

        const pedBody = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.72, 0.24), housingMat);
        pedBody.position.set(0, 0, 0.22);
        pedGroup.add(pedBody);

        const pedRedMat = new THREE.MeshStandardMaterial({
          color: 0x7f1d1d,
          emissive: 0xef4444,
          emissiveIntensity: opts.withPedestrian.role === 'pedestrian' ? 0.05 : 2.0,
        });
        const pedGreenMat = new THREE.MeshStandardMaterial({
          color: 0x064e3b,
          emissive: 0x10b981,
          emissiveIntensity: opts.withPedestrian.role === 'pedestrian' ? 1.8 : 0.05,
        });

        const topRed = new THREE.Mesh(pedLensGeo, pedRedMat);
        topRed.position.set(0, 0.16, 0.35);
        const botGreen = new THREE.Mesh(pedLensGeo, pedGreenMat);
        botGreen.position.set(0, -0.16, 0.35);
        pedGroup.add(topRed, botGreen);
        g.add(pedGroup);

        this.signals.push({
          featureIndex: opts.featureIndex,
          featureId: opts.featureId,
          role: opts.withPedestrian.role,
          greenBulb: pedGreenMat,
          redBulb: pedRedMat,
        });
      }

      parent.add(g);
    };

    for (const cluster of intersections) {
      if (cluster.s < minS || cluster.s > maxS) continue;

      const plazaData = computeIntersectionPlazaGeometry(cluster);
      if (plazaData.polygon.length < 3) continue;

      const ixGroup = new THREE.Group();
      ixGroup.position.set(cluster.x, cluster.y, cluster.z);

      const appSin = Math.sin(cluster.approachHeading);
      const appCos = Math.cos(cluster.approachHeading);
      const slopeAt = (lx: number, lz: number): number =>
        (lx * appSin - lz * appCos) * cluster.grade;

      // 1. Filleted asphalt intersection plaza (y + 0.022 cleanly masks road seam overlaps)
      const shape = new THREE.Shape();
      shape.moveTo(plazaData.polygon[0].x, -plazaData.polygon[0].z);
      for (let i = 1; i < plazaData.polygon.length; i++) {
        shape.lineTo(plazaData.polygon[i].x, -plazaData.polygon[i].z);
      }
      shape.closePath();

      const plazaGeo = new THREE.ShapeGeometry(shape);
      const posAttr = plazaGeo.getAttribute('position');
      const uvAttr = plazaGeo.getAttribute('uv');
      const normArr = new Float32Array(posAttr.count * 3);
      for (let i = 0; i < posAttr.count; i++) {
        const lx = posAttr.getX(i);
        const lz = -posAttr.getY(i);
        posAttr.setXYZ(i, lx, slopeAt(lx, lz) + 0.022, lz);
        normArr[i * 3 + 1] = 1;
        if (uvAttr) {
          uvAttr.setXY(i, lx * 0.22, lz * 0.22);
        }
      }
      plazaGeo.setAttribute('normal', new THREE.BufferAttribute(normArr, 3));
      posAttr.needsUpdate = true;
      if (uvAttr) uvAttr.needsUpdate = true;
      plazaGeo.computeBoundingSphere();

      const plazaMesh = new THREE.Mesh(plazaGeo, plazaMat);
      plazaMesh.receiveShadow = true;
      ixGroup.add(plazaMesh);

      // 2. Corner sidewalk aprons + Japanese yellow tactile paving strips (点字ブロック)
      for (const corner of plazaData.corners) {
        const { ux, uz } = forwardFromHeading(corner.outHeading);
        const cx = corner.x + ux * 1.35;
        const cz = corner.z + uz * 1.35;
        const cy = slopeAt(cx, cz);

        const apron = new THREE.Mesh(new THREE.BoxGeometry(2.6, 0.14, 2.6), apronMat);
        apron.position.set(cx, cy + 0.02, cz);
        apron.rotation.y = -corner.outHeading;
        ixGroup.add(apron);

        if (cluster.hasCrosswalk || cluster.hasSignal) {
          const tA = new THREE.Mesh(new THREE.PlaneGeometry(1.9, 0.34), tactileMat);
          tA.rotation.order = 'YXZ';
          tA.rotation.set(-Math.PI / 2, -corner.armAHeading, 0);
          tA.position.set(cx - ux * 0.45, cy + 0.095, cz - uz * 0.45);
          ixGroup.add(tA);

          const tB = new THREE.Mesh(new THREE.PlaneGeometry(1.9, 0.34), tactileMat);
          tB.rotation.order = 'YXZ';
          tB.rotation.set(-Math.PI / 2, -corner.armBHeading, 0);
          tB.position.set(cx - ux * 0.15, cy + 0.095, cz - uz * 0.15);
          ixGroup.add(tB);
        }
      }

      // 3. White dashed right-turn guide arc (右折誘導線) on multi-lane / right-turn intersections
      const egoInMetric = plazaData.armMetrics.find((m) => m.arm.role === 'ego_in');
      const rightTargetHdg = normalizeAngle(cluster.approachHeading + Math.PI / 2);
      const rightExitMetric = plazaData.armMetrics.find(
        (m) =>
          m.arm.role !== 'ego_in' &&
          Math.abs(normalizeAngle(m.arm.heading - rightTargetHdg)) < 0.72,
      );
      if (cluster.hasRightTurnArrow && egoInMetric && rightExitMetric) {
        const inU = forwardFromHeading(egoInMetric.arm.heading);
        const inR = rightFromHeading(egoInMetric.arm.heading);
        const outU = forwardFromHeading(rightExitMetric.arm.heading);
        const outR = rightFromHeading(rightExitMetric.arm.heading);

        // Start from ego right-most approach lane inner boundary -> curve gently into right exit left lane
        const p0x = inU.ux * (egoInMetric.reach * 0.85) - inR.rx * (egoInMetric.arm.roadWidth * 0.32);
        const p0z = inU.uz * (egoInMetric.reach * 0.85) - inR.rz * (egoInMetric.arm.roadWidth * 0.32);
        const p2x = outU.ux * (rightExitMetric.reach * 0.85) - outR.rx * (rightExitMetric.arm.roadWidth * 0.25);
        const p2z = outU.uz * (rightExitMetric.reach * 0.85) - outR.rz * (rightExitMetric.arm.roadWidth * 0.25);
        const p1x = (p0x + p2x) * 0.5 + inU.ux * -2.2 + outU.ux * -1.4;
        const p1z = (p0z + p2z) * 0.5 + inU.uz * -2.2 + outU.uz * -1.4;

        const dashCount = 7;
        for (let di = 0; di < dashCount; di++) {
          const t0 = (di + 0.15) / dashCount;
          const t1 = (di + 0.65) / dashCount;
          const tm = (t0 + t1) * 0.5;
          const inv = 1 - tm;
          const gx = inv * inv * p0x + 2 * inv * tm * p1x + tm * tm * p2x;
          const gz = inv * inv * p0z + 2 * inv * tm * p1z + tm * tm * p2z;
          const tx = 2 * inv * (p1x - p0x) + 2 * tm * (p2x - p1x);
          const tz = 2 * inv * (p1z - p0z) + 2 * tm * (p2z - p1z);
          if (Math.hypot(tx, tz) < 0.05) continue;

          const dash = new THREE.Mesh(new THREE.PlaneGeometry(0.18, 1.05), whiteMat);
          dash.rotation.order = 'YXZ';
          dash.rotation.set(-Math.PI / 2, -headingFromDelta(tx, tz), 0);
          dash.position.set(gx, slopeAt(gx, gz) + 0.039, gz);
          ixGroup.add(dash);
        }
      }

      // 4. Full-arm crosswalks & stop lines outside corner fillets
      if (cluster.hasCrosswalk || cluster.hasSignal) {
        const crosswalks = computeIntersectionCrosswalks(cluster);
        const totalLen = allSamples[allSamples.length - 1]?.s ?? 0;
        for (const cw of crosswalks) {
          let cwX = cw.x;
          let cwZ = cw.z;
          let cwHdg = cw.heading;
          let stopLine = cw.stopLine;

          // On curved turns, snap ego_out / ego_in crosswalk onto the actual route sample centerline
          // so the zebra stays centered across the real carriageway instead of drifting into the median.
          if (
            (cw.role === 'ego_out' || cw.role === 'ego_in') &&
            allSamples.length >= 2 &&
            !(cluster.dualExtraRight && cluster.dualExtraRight > 0.5 && cw.role === 'ego_in')
          ) {
            const distFromCenter = Math.hypot(cw.x, cw.z);
            const targetS =
              cw.role === 'ego_out'
                ? Math.min(totalLen, cluster.s + distFromCenter)
                : Math.max(0, cluster.s - distFromCenter);
            const smp = sampleRouteAtS(allSamples, targetS);
            const lx = smp.x - cluster.x;
            const lz = smp.z - cluster.z;
            if (Math.hypot(lx - cw.x, lz - cw.z) > 0.9) {
              const outH = cw.role === 'ego_out' ? smp.heading : normalizeAngle(smp.heading + Math.PI);
              cwX = lx;
              cwZ = lz;
              cwHdg = outH;
              if (stopLine) {
                const { ux, uz } = forwardFromHeading(outH);
                const { rx, rz } = rightFromHeading(outH);
                const stopOffset = cw.depth * 0.5 + 1.5;
                const stopLat = smp.oneway ? 0 : smp.roadWidth * 0.25;
                stopLine = {
                  x: cwX + ux * stopOffset + rx * stopLat,
                  z: cwZ + uz * stopOffset + rz * stopLat,
                  width: smp.oneway ? smp.roadWidth * 0.92 : smp.roadWidth * 0.46,
                };
              }
            }
          }

          const repeatX = Math.max(1, Math.min(5, Math.round(cw.width / 4.2)));
          const zebra = new THREE.Mesh(new THREE.PlaneGeometry(cw.width, cw.depth), getZebraMat(repeatX));
          zebra.rotation.order = 'YXZ';
          zebra.rotation.set(-Math.PI / 2, -cwHdg, 0);
          zebra.position.set(cwX, slopeAt(cwX, cwZ) + 0.041, cwZ);
          ixGroup.add(zebra);

          if (stopLine) {
            const stop = new THREE.Mesh(new THREE.PlaneGeometry(stopLine.width, 0.42), whiteMat);
            stop.rotation.order = 'YXZ';
            stop.rotation.set(-Math.PI / 2, -cwHdg, 0);
            stop.position.set(stopLine.x, slopeAt(stopLine.x, stopLine.z) + 0.041, stopLine.z);
            ixGroup.add(stop);
          }
        }
        crosswalkZonesS.push({ s: cluster.s, radius: Math.max(18, cluster.plazaRadius + 6) });
      }

      // 5. Japanese diagonal far-side multi-signals + right-turn arrow + pedestrian + cross-street + nameplate
      //    Every single pole is verified against ALL ego & surrounding carriageways via resolveSafeSignalPolePosition
      //    so NO pole can ever stand inside a drivable lane on curved turns or dual-carriageway exits!
      if (cluster.hasSignal && cluster.signalFeatureIndex !== undefined) {
        const sigIdx = cluster.signalFeatureIndex;
        signalFeatureIndices.add(sigIdx);

        const appU = forwardFromHeading(cluster.approachHeading);
        const appR = rightFromHeading(cluster.approachHeading);
        const egoW = egoInMetric?.arm.roadWidth ?? 8.0;
        const egoHalfW = egoW * 0.5;
        const dualExtra = cluster.dualExtraRight ?? 0;
        const totalLen = allSamples[allSamples.length - 1]?.s ?? 0;

        const placeSafeGantry = (
          localCandX: number,
          localCandZ: number,
          pushX: number,
          pushZ: number,
          fwdX: number,
          fwdZ: number,
          gantryOpts: {
            facingHeading: number;
            armDir: 1 | -1;
            baseArmLen: number;
            role: 'ego' | 'cross';
            withRightArrow?: boolean;
            nameplate?: string;
            withPedestrian?: { role: 'pedestrian' | 'pedestrian_cross'; yawOffset: number };
          },
        ) => {
          const safe = resolveSafeSignalPolePosition(
            cluster.x + localCandX,
            cluster.z + localCandZ,
            pushX,
            pushZ,
            fwdX,
            fwdZ,
            allSamples,
            surroundingRoads,
            0.85,
            11.0,
          );
          if (!safe) return;
          const lx = safe.x - cluster.x;
          const lz = safe.z - cluster.z;
          addVehicularGantry(ixGroup, {
            px: lx,
            py: slopeAt(lx, lz),
            pz: lz,
            facingHeading: gantryOpts.facingHeading,
            armDir: gantryOpts.armDir,
            armLen: Math.min(7.6, gantryOpts.baseArmLen + Math.min(2.2, safe.lateralShift * 0.4)),
            featureIndex: sigIdx,
            featureId: cluster.id,
            role: gantryOpts.role,
            withRightArrow: gantryOpts.withRightArrow,
            nameplate: gantryOpts.nameplate,
            withPedestrian: gantryOpts.withPedestrian,
          });
        };

        // Forward reach along ego approach axis (use straight-ahead arm if present, else plazaRadius)
        const straightArm = plazaData.armMetrics.find(
          (m) => Math.abs(normalizeAngle(m.arm.heading - cluster.approachHeading)) < 0.62,
        );
        const farDist = (straightArm ? straightArm.reach : cluster.plazaRadius) + 1.5;

        // 5a. Far-left main overhead vehicular signal + optional right-turn arrow + Japanese nameplate + pedestrian signal
        const flX = appU.ux * farDist - appR.rx * (egoHalfW + 1.25);
        const flZ = appU.uz * farDist - appR.rz * (egoHalfW + 1.25);
        placeSafeGantry(flX, flZ, -appR.rx, -appR.rz, appU.ux, appU.uz, {
          facingHeading: cluster.approachHeading,
          armDir: 1,
          baseArmLen: Math.min(7.2, Math.max(4.4, egoHalfW + 2.3)),
          role: 'ego',
          withRightArrow: cluster.hasRightTurnArrow,
          nameplate: cluster.name,
          withPedestrian: { role: 'pedestrian', yawOffset: 0 },
        });

        // 5b. Far-right auxiliary vehicular signal on wide / multi-lane / dual-carriageway intersections
        const isWideArterial =
          egoW >= 7.8 || dualExtra > 0.5 || (egoInMetric ? egoInMetric.arm.lanes >= 3 : false);
        if (isWideArterial) {
          const frX = appU.ux * farDist + appR.rx * (egoHalfW + dualExtra + 1.25);
          const frZ = appU.uz * farDist + appR.rz * (egoHalfW + dualExtra + 1.25);
          placeSafeGantry(frX, frZ, appR.rx, appR.rz, appU.ux, appU.uz, {
            facingHeading: cluster.approachHeading,
            armDir: -1,
            baseArmLen: Math.min(6.4, Math.max(4.2, egoHalfW + 1.6)),
            role: 'ego',
            withRightArrow: cluster.hasRightTurnArrow,
            withPedestrian: { role: 'pedestrian_cross', yawOffset: -Math.PI / 2 },
          });
        }

        // 5c. Perpendicular cross-street vehicular signals (inverse phase: RED when ego is GREEN!)
        const crossArms = plazaData.armMetrics
          .filter((m) => {
            const dFwd = Math.abs(normalizeAngle(m.arm.heading - cluster.approachHeading));
            const dBack = Math.abs(
              normalizeAngle(m.arm.heading - normalizeAngle(cluster.approachHeading + Math.PI)),
            );
            return dFwd >= 0.7 && dBack >= 0.7;
          })
          .slice(0, 2);

        for (const cm of crossArms) {
          let armHeading = cm.arm.heading;
          let cu = forwardFromHeading(armHeading);
          let cr = rightFromHeading(armHeading);
          let cx = cu.ux * (cm.reach + 1.35) - cr.rx * (cm.halfWL + 1.25);
          let cz = cu.uz * (cm.reach + 1.35) - cr.rz * (cm.halfWL + 1.25);

          // When this perpendicular arm IS our curved `ego_out` exit carriageway (e.g. turning onto
          // Shin-Yokohama Dori at Izumicho), anchor directly to the actual exit RouteSample left curb
          // so the pole stands squarely on the left sidewalk instead of inside the curved 2-lane exit!
          if (cm.arm.role === 'ego_out' && allSamples.length >= 2) {
            const exitS = Math.min(totalLen, cluster.s + cm.reach + 1.6);
            const exitSmp = sampleRouteAtS(allSamples, exitS);
            armHeading = exitSmp.heading;
            cu = forwardFromHeading(armHeading);
            cr = rightFromHeading(armHeading);
            cx = exitSmp.x - cluster.x - cr.rx * (exitSmp.roadWidth * 0.5 + 1.25);
            cz = exitSmp.z - cluster.z - cr.rz * (exitSmp.roadWidth * 0.5 + 1.25);
          }

          placeSafeGantry(cx, cz, -cr.rx, -cr.rz, cu.ux, cu.uz, {
            facingHeading: armHeading,
            armDir: 1,
            baseArmLen: Math.min(6.0, Math.max(3.8, cm.arm.roadWidth * 0.5 + 1.7)),
            role: 'cross',
            withPedestrian: { role: 'pedestrian_cross', yawOffset: 0 },
          });
        }
      }

      this.group.add(ixGroup);
    }

    return { signalFeatureIndices, crosswalkZonesS };
  }

  private buildRoadsideFurniture(
    samples: RouteSample[],
    intersections?: IntersectionCluster[],
    allSamples?: RouteSample[],
    surroundingRoads?: SurroundingRoadWay[],
  ): void {
    // Utility poles (電柱) every ~34m for strong Japanese street feel & speed cue
    const poleGeo = new THREE.CylinderGeometry(0.11, 0.15, 7.6, 8);
    const poleMat = new THREE.MeshStandardMaterial({ color: 0x7c8591, roughness: 0.9 });
    const crossArmGeo = new THREE.BoxGeometry(1.4, 0.1, 0.1);
    const lampMat = new THREE.MeshStandardMaterial({
      color: 0xfef3c7,
      emissive: 0xf59e0b,
      emissiveIntensity: 0.35,
    });
    const lampGeo = new THREE.BoxGeometry(0.45, 0.12, 0.2);

    const railPostGeo = new THREE.BoxGeometry(0.08, 0.8, 0.08);
    const railBarGeo = new THREE.BoxGeometry(0.08, 0.22, 4.0);
    const whiteGuardMat = new THREE.MeshStandardMaterial({ color: 0xe5e7eb, roughness: 0.5 });

    let lastPoleS = -40;
    let poleIdx = 0;

    for (const smp of samples) {
      // Keep utility poles & guardrails out of filleted intersection plazas
      const inIntersection =
        intersections?.some((ix) => Math.abs(ix.s - smp.s) < Math.max(15, ix.plazaRadius + 3)) ??
        false;

      if (!inIntersection && smp.s - lastPoleS >= 34) {
        lastPoleS = smp.s;
        poleIdx++;
        const side = poleIdx % 2 === 0 ? -1 : 1;
        const { rx, rz } = rightFromHeading(smp.heading);
        const offset = smp.roadWidth / 2 + (smp.hasSidewalk ? 1.85 : 0.55);
        const wx = smp.x + rx * side * offset;
        const wz = smp.z + rz * side * offset;

        // Skip utility pole if it would fall inside an opposite carriageway or cross street
        if (
          allSamples &&
          isPointInsideAnyRoadAsphalt(wx, wz, allSamples, surroundingRoads, 0.45)
        ) {
          continue;
        }

        const poleGroup = new THREE.Group();
        poleGroup.position.set(wx, smp.y ?? 0, wz);
        poleGroup.rotation.y = -smp.heading;

        const pole = new THREE.Mesh(poleGeo, poleMat);
        pole.position.y = 3.8;
        poleGroup.add(pole);

        const arm = new THREE.Mesh(crossArmGeo, poleMat);
        arm.position.y = 7.1;
        poleGroup.add(arm);

        const lamp = new THREE.Mesh(lampGeo, lampMat);
        lamp.position.set(-side * 0.55, 6.2, 0);
        poleGroup.add(lamp);

        this.group.add(poleGroup);
      }

      // White Japanese pedestrian guardrails in school zones & shopping streets
      if (
        !inIntersection &&
        (smp.category === 'school_zone' || smp.category === 'shopping') &&
        Math.round(smp.s) % 12 === 0
      ) {
        const { rx, rz } = rightFromHeading(smp.heading);
        const offset = smp.roadWidth / 2 + 0.12;
        const g = new THREE.Group();
        g.position.set(smp.x - rx * offset, smp.y ?? 0, smp.z - rz * offset);
        g.rotation.order = 'YXZ';
        g.rotation.set(Math.atan(smp.grade ?? 0), -smp.heading, 0);
        const p = new THREE.Mesh(railPostGeo, whiteGuardMat);
        p.position.y = 0.4;
        const bar = new THREE.Mesh(railBarGeo, whiteGuardMat);
        bar.position.y = 0.62;
        g.add(p, bar);
        this.group.add(g);
      }
    }
  }

  private buildFeatures(
    features: RouteFeature[],
    samples: RouteSample[],
    minS: number,
    maxS: number,
    surroundingRoads?: SurroundingRoadWay[],
    covered?: { signalFeatureIndices: Set<number>; crosswalkZonesS: Array<{ s: number; radius: number }> },
  ): void {
    const stopLineMat = new THREE.MeshBasicMaterial({ color: 0xf8fafc });
    const zebraTex = createZebraTexture();
    const zebraMat = new THREE.MeshBasicMaterial({ map: zebraTex, transparent: true });
    const tomareTex = createTomarePavementTexture();
    const tomareMat = new THREE.MeshBasicMaterial({ map: tomareTex, transparent: true });
    const stopSignTex = createStopSignTexture();
    const stopSignMat = new THREE.MeshStandardMaterial({
      map: stopSignTex,
      transparent: true,
      side: THREE.DoubleSide,
    });
    const crossRoadMat = new THREE.MeshStandardMaterial({ color: 0x3f454e, roughness: 0.9 });
    const crossSidewalkMat = new THREE.MeshStandardMaterial({ color: 0xbec5ce, roughness: 0.92 });
    const yellowLineMat = new THREE.MeshBasicMaterial({ color: 0xf59e0b });
    const straightArrowMat = new THREE.MeshBasicMaterial({ map: createArrowTexture('straight'), transparent: true });
    const leftArrowMat = new THREE.MeshBasicMaterial({ map: createArrowTexture('left'), transparent: true });
    const rightArrowMat = new THREE.MeshBasicMaterial({ map: createArrowTexture('right'), transparent: true });
    const straightLeftArrowMat = new THREE.MeshBasicMaterial({
      map: createArrowTexture('straight_left'),
      transparent: true,
    });
    const straightRightArrowMat = new THREE.MeshBasicMaterial({
      map: createArrowTexture('straight_right'),
      transparent: true,
    });
    const poleMat = new THREE.MeshStandardMaterial({ color: 0x94a3b8, metalness: 0.35, roughness: 0.5 });

    const nonOppositeRoads = (surroundingRoads ?? []).filter((w) => !w.isOppositeCarriageway);
    const hasRealCrossRoadNear = (fx: number, fz: number): boolean => {
      for (let wi = 0; wi < nonOppositeRoads.length; wi++) {
        const pts = nonOppositeRoads[wi].points;
        for (let i = 0; i < pts.length; i++) {
          if (Math.hypot(pts[i].x - fx, pts[i].z - fz) < 26) {
            return true;
          }
        }
      }
      return false;
    };

    const resolveArrowMat = (turnTag?: string): THREE.MeshBasicMaterial => {
      if (!turnTag) return straightArrowMat;
      const hasLeft = turnTag.includes('left');
      const hasRight = turnTag.includes('right');
      const hasThrough = turnTag.includes('through');
      if (hasLeft && hasThrough) return straightLeftArrowMat;
      if (hasRight && hasThrough) return straightRightArrowMat;
      if (hasLeft) return leftArrowMat;
      if (hasRight) return rightArrowMat;
      return straightArrowMat;
    };

    for (let idx = 0; idx < features.length; idx++) {
      const f = features[idx];
      if (f.s < minS || f.s > maxS) continue;

      // Nearest sample road width & elevation
      const nearest = samples.reduce((best, s) =>
        Math.abs(s.s - f.s) < Math.abs(best.s - f.s) ? s : best,
      );
      const rw = nearest.roadWidth;

      const anchor = new THREE.Group();
      anchor.position.set(f.x, nearest.y ?? 0, f.z);
      anchor.rotation.order = 'YXZ';
      anchor.rotation.set(Math.atan(nearest.grade ?? 0), -f.heading, 0);

      if (f.kind === 'stop_sign' || f.kind === 'traffic_signal' || f.kind === 'turn_left' || f.kind === 'turn_right') {
        // Only draw synthetic 90-degree dummy cross-road when real OSM surrounding streets aren't already present!
        if (!hasRealCrossRoadNear(f.x, f.z)) {
          const crossLen = 84;
          const crossW = Math.max(6.2, Math.min(11.5, rw * 0.85));
          const zCenter = -crossW * 0.45;
          const crossRoad = new THREE.Mesh(new THREE.PlaneGeometry(crossLen, crossW), crossRoadMat);
          crossRoad.rotation.x = -Math.PI / 2;
          crossRoad.position.set(0, 0.015, zCenter);
          anchor.add(crossRoad);

          // Edge lines on both sides of the cross street (split outside main junction box)
          const armLen = (crossLen - rw) / 2;
          if (armLen > 2) {
            for (const side of [-1, 1] as const) {
              const cx = side * (rw / 2 + armLen / 2);
              for (const edgeSide of [-1, 1] as const) {
                const edge = new THREE.Mesh(new THREE.PlaneGeometry(armLen, 0.14), stopLineMat);
                edge.rotation.x = -Math.PI / 2;
                edge.position.set(cx, 0.032, zCenter + edgeSide * (crossW / 2 - 0.2));
                anchor.add(edge);
              }
              // Cross street centerline
              const center = new THREE.Mesh(
                new THREE.PlaneGeometry(armLen, 0.14),
                nearest.yellowCenterLine ? yellowLineMat : stopLineMat,
              );
              center.rotation.x = -Math.PI / 2;
              center.position.set(cx, 0.032, zCenter);
              anchor.add(center);
              // Cross street flanking sidewalks
              for (const swSide of [-1, 1] as const) {
                const sw = new THREE.Mesh(new THREE.PlaneGeometry(armLen, 1.6), crossSidewalkMat);
                sw.rotation.x = -Math.PI / 2;
                sw.position.set(cx, 0.075, zCenter + swSide * (crossW / 2 + 0.8));
                anchor.add(sw);
              }
            }
          }

          // At 90° turns, also draw a straight-ahead continuation road on synthetic courses
          if (f.kind === 'turn_left' || f.kind === 'turn_right') {
            const contLen = 44;
            const contW = Math.min(9.5, rw);
            const cont = new THREE.Mesh(new THREE.PlaneGeometry(contW, contLen), crossRoadMat);
            cont.rotation.x = -Math.PI / 2;
            cont.position.set(0, 0.014, zCenter - crossW / 2 - contLen / 2);
            anchor.add(cont);
            for (const eSide of [-1, 1] as const) {
              const ce = new THREE.Mesh(new THREE.PlaneGeometry(0.14, contLen), stopLineMat);
              ce.rotation.x = -Math.PI / 2;
              ce.position.set(eSide * (contW / 2 - 0.2), 0.032, zCenter - crossW / 2 - contLen / 2);
              anchor.add(ce);
            }
            const cc = new THREE.Mesh(new THREE.PlaneGeometry(0.14, contLen), stopLineMat);
            cc.rotation.x = -Math.PI / 2;
            cc.position.set(0, 0.032, zCenter - crossW / 2 - contLen / 2);
            anchor.add(cc);
          }
        }

        // Dedicated lane arrows & solid lane-change restriction lines on multi-lane approaches
        const isOneway = Boolean(nearest.oneway);
        const lanesInDir = isOneway
          ? Math.max(1, Math.min(5, nearest.lanes))
          : Math.max(1, Math.floor(nearest.lanes / 2));
        const dirSpanW = isOneway ? rw : rw * 0.5;

        if (lanesInDir >= 2) {
          const laneW = dirSpanW / lanesInDir;
          // Solid yellow lane boundary for last 28m before intersection (進路変更禁止区間)
          for (let k = 1; k < lanesInDir; k++) {
            const solidX = -rw * 0.5 + laneW * k;
            const solid = new THREE.Mesh(new THREE.PlaneGeometry(0.15, 26), yellowLineMat);
            solid.rotation.x = -Math.PI / 2;
            solid.position.set(solidX, 0.038, 22);
            anchor.add(solid);
          }
          // Directional arrows painted at 20m and 38m before junction (using real OSM turn:lanes when available!)
          const hasExplicitTurnLanes =
            Array.isArray(nearest.turnLanes) && nearest.turnLanes.length === lanesInDir;
          for (const az of [20, 38]) {
            for (let li = 0; li < lanesInDir; li++) {
              const lx = -rw / 2 + laneW * (li + 0.5);
              let mat = straightArrowMat;
              if (hasExplicitTurnLanes) {
                mat = resolveArrowMat(nearest.turnLanes![li]);
              } else if (li === lanesInDir - 1 && (f.kind === 'turn_right' || f.kind === 'traffic_signal')) {
                mat = rightArrowMat; // 右折専用レーン
              } else if (li === 0 && f.kind === 'turn_left') {
                mat = leftArrowMat; // 左折専用レーン
              }
              const arrow = new THREE.Mesh(new THREE.PlaneGeometry(1.4, 3.2), mat);
              arrow.rotation.x = -Math.PI / 2;
              arrow.position.set(lx, 0.043, az);
              anchor.add(arrow);
            }
          }
        } else if (f.kind === 'turn_left' || f.kind === 'turn_right') {
          const mat = f.kind === 'turn_right' ? rightArrowMat : leftArrowMat;
          const arrow = new THREE.Mesh(new THREE.PlaneGeometry(1.3, 3.0), mat);
          arrow.rotation.x = -Math.PI / 2;
          arrow.position.set(isOneway ? 0 : -rw * 0.25, 0.043, 18);
          anchor.add(arrow);
        }
      }

      if (f.kind === 'stop_sign') {
        const stopW = nearest.oneway ? rw * 0.92 : rw * 0.48;
        const stopX = nearest.oneway ? 0 : -rw * 0.25;
        const stopLine = new THREE.Mesh(new THREE.PlaneGeometry(stopW, 0.45), stopLineMat);
        stopLine.rotation.x = -Math.PI / 2;
        stopLine.position.set(stopX, 0.04, 1.2);
        anchor.add(stopLine);

        const stencil = new THREE.Mesh(new THREE.PlaneGeometry(1.4, 3.2), tomareMat);
        stencil.rotation.x = -Math.PI / 2;
        stencil.position.set(stopX, 0.042, 3.6);
        anchor.add(stencil);

        const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.06, 2.8, 8), poleMat);
        pole.position.set(-rw / 2 - 0.45, 1.4, 1.0);
        anchor.add(pole);

        const sign = new THREE.Mesh(new THREE.PlaneGeometry(0.9, 0.9), stopSignMat);
        sign.position.set(-rw / 2 - 0.45, 2.55, 1.05);
        anchor.add(sign);
      }

      const coveredByIntersectionCrosswalk =
        covered?.crosswalkZonesS.some((z) => Math.abs(z.s - f.s) <= z.radius) ?? false;
      const coveredByIntersectionSignal = covered?.signalFeatureIndices.has(idx) ?? false;

      if (
        (f.kind === 'crosswalk' && !coveredByIntersectionCrosswalk) ||
        (f.kind === 'traffic_signal' && !coveredByIntersectionSignal)
      ) {
        const zebra = new THREE.Mesh(new THREE.PlaneGeometry(rw * 0.94, 3.4), zebraMat);
        zebra.rotation.x = -Math.PI / 2;
        zebra.position.set(0, 0.041, 0);
        anchor.add(zebra);

        const stopW = nearest.oneway ? rw * 0.92 : rw * 0.48;
        const stopX = nearest.oneway ? 0 : -rw * 0.25;
        const stopLine = new THREE.Mesh(new THREE.PlaneGeometry(stopW, 0.42), stopLineMat);
        stopLine.rotation.x = -Math.PI / 2;
        stopLine.position.set(stopX, 0.041, 3.1);
        anchor.add(stopLine);
      }

      if (f.kind === 'traffic_signal' && !coveredByIntersectionSignal) {
        // Fallback single overhead horizontal traffic light gantry if not owned by an IntersectionCluster
        const post = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.11, 5.4, 8), poleMat);
        post.position.set(-rw / 2 - 0.65, 2.7, -2.5);
        anchor.add(post);

        const armLen = rw * 0.52 + 0.9;
        const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, armLen, 8), poleMat);
        arm.rotation.z = Math.PI / 2;
        arm.position.set(-rw / 2 - 0.65 + armLen / 2, 5.15, -2.5);
        anchor.add(arm);

        const housing = new THREE.Mesh(
          new THREE.BoxGeometry(1.55, 0.5, 0.36),
          new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.6 }),
        );
        housing.position.set(-rw * 0.22, 5.15, -2.42);
        anchor.add(housing);

        const greenMat = new THREE.MeshStandardMaterial({ color: 0x064e3b, emissive: 0x10b981, emissiveIntensity: 1.5 });
        const yellowMat = new THREE.MeshStandardMaterial({ color: 0x78350f, emissive: 0xf59e0b, emissiveIntensity: 0.1 });
        const redMat = new THREE.MeshStandardMaterial({ color: 0x7f1d1d, emissive: 0xef4444, emissiveIntensity: 0.1 });

        const bulbGeo = new THREE.SphereGeometry(0.16, 12, 12);
        // Japan standard order left-to-right: Green (青), Yellow (黄), Red (赤)
        const gBulb = new THREE.Mesh(bulbGeo, greenMat);
        gBulb.position.set(-rw * 0.22 - 0.45, 5.15, -2.23);
        const yBulb = new THREE.Mesh(bulbGeo, yellowMat);
        yBulb.position.set(-rw * 0.22, 5.15, -2.23);
        const rBulb = new THREE.Mesh(bulbGeo, redMat);
        rBulb.position.set(-rw * 0.22 + 0.45, 5.15, -2.23);
        anchor.add(gBulb, yBulb, rBulb);

        this.signals.push({
          featureIndex: idx,
          featureId: f.id,
          role: 'ego',
          greenBulb: greenMat,
          yellowBulb: yellowMat,
          redBulb: redMat,
        });
      }

      if (f.kind === 'parking_target') {
        // Highlighted left-curb drop-off zone for school pickup practice
        const bayMat = new THREE.MeshBasicMaterial({
          color: 0x22c55e,
          transparent: true,
          opacity: 0.32,
        });
        const bay = new THREE.Mesh(new THREE.PlaneGeometry(2.1, 6.5), bayMat);
        bay.rotation.x = -Math.PI / 2;
        bay.position.set(-rw / 2 + 1.1, 0.045, 0);
        anchor.add(bay);
      }

      this.group.add(anchor);
    }
  }

  public updateSignalLights(getColor: (featureIndex: number) => SignalColor): void {
    for (const s of this.signals) {
      const color = getColor(s.featureIndex);
      if (s.role === 'ego') {
        s.greenBulb.emissiveIntensity = color === 'green' ? 2.0 : 0.05;
        if (s.yellowBulb) s.yellowBulb.emissiveIntensity = color === 'yellow' ? 2.0 : 0.05;
        s.redBulb.emissiveIntensity = color === 'red' ? 2.2 : 0.05;
        if (s.rightArrowBulb) {
          s.rightArrowBulb.emissiveIntensity = color === 'green' || color === 'yellow' ? 2.2 : 0.05;
        }
      } else if (s.role === 'cross') {
        const crossGreen = color === 'red';
        s.greenBulb.emissiveIntensity = crossGreen ? 2.0 : 0.05;
        if (s.yellowBulb) s.yellowBulb.emissiveIntensity = 0.05;
        s.redBulb.emissiveIntensity = crossGreen ? 0.05 : 2.2;
      } else if (s.role === 'pedestrian') {
        s.greenBulb.emissiveIntensity = color === 'green' ? 2.0 : 0.05;
        s.redBulb.emissiveIntensity = color === 'green' ? 0.05 : 2.2;
      } else {
        // pedestrian_cross: green while ego vehicular traffic is stopped on red
        const pedCrossGreen = color === 'red';
        s.greenBulb.emissiveIntensity = pedCrossGreen ? 2.0 : 0.05;
        s.redBulb.emissiveIntensity = pedCrossGreen ? 0.05 : 2.2;
      }
    }
  }
}
