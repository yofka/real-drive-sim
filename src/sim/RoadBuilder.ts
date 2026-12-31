import * as THREE from 'three';
import type { RouteData, RouteFeature, RouteSample } from '../types/sim';
import { rightFromHeading } from '../services/geoProjection';
import type { SignalColor } from './TrafficAI';

export interface SignalMeshHandle {
  featureIndex: number;
  featureId: string;
  greenBulb: THREE.MeshStandardMaterial;
  yellowBulb: THREE.MeshStandardMaterial;
  redBulb: THREE.MeshStandardMaterial;
}

function createAsphaltTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;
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

function createTomarePavementTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 512;
  const ctx = canvas.getContext('2d')!;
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

function createStopSignTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;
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

function createZebraTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, 256, 128);
  ctx.fillStyle = 'rgba(248, 250, 252, 0.92)';
  for (let x = 10; x < 246; x += 32) {
    ctx.fillRect(x, 8, 18, 112);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

function createArrowTexture(kind: 'straight' | 'left' | 'right'): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, 128, 256);
  ctx.fillStyle = 'rgba(248, 250, 252, 0.92)';
  ctx.strokeStyle = 'rgba(248, 250, 252, 0.92)';
  ctx.lineWidth = 18;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (kind === 'straight') {
    ctx.beginPath();
    ctx.moveTo(64, 224);
    ctx.lineTo(64, 58);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(64, 22);
    ctx.lineTo(30, 80);
    ctx.lineTo(98, 80);
    ctx.closePath();
    ctx.fill();
  } else {
    const dir = kind === 'right' ? 1 : -1;
    ctx.beginPath();
    ctx.moveTo(64, 224);
    ctx.lineTo(64, 120);
    ctx.quadraticCurveTo(64, 78, 64 + dir * 32, 78);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(64 + dir * 52, 78);
    ctx.lineTo(64 + dir * 18, 44);
    ctx.lineTo(64 + dir * 18, 112);
    ctx.closePath();
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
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

    this.buildRoadSurfaces(activeSamples, isRain);
    this.buildLaneMarkings(activeSamples);
    this.buildRoadsideFurniture(activeSamples);
    this.buildFeatures(route.features, activeSamples, minS, maxS);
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

    // Center line (Japanese yellow solid on shopping/arterial, white dashed on medium roads, none on narrow alleys < 5.2m)
    for (let i = 0; i < samples.length - 1; i++) {
      const a = samples[i];
      const b = samples[i + 1];
      if (a.roadWidth < 5.3) continue;
      if (a.yellowCenterLine) {
        const segGeo = buildRibbonGeometry([a, b], () => -0.09, () => 0.09, 0.036);
        this.group.add(new THREE.Mesh(segGeo, yellowMat));
      } else if (Math.floor(a.s / 5) % 2 === 0) {
        const segGeo = buildRibbonGeometry([a, b], () => -0.08, () => 0.08, 0.036);
        this.group.add(new THREE.Mesh(segGeo, whiteMat));
      }

      // Multi-lane divider dashed lines (supports 片側2車線 = 4 lanes AND 片側3車線 = 6 lanes!)
      const lanesPerDir = Math.floor(a.lanes / 2);
      if (lanesPerDir >= 2 && Math.floor(a.s / 6) % 2 === 0) {
        for (let k = 1; k < lanesPerDir; k++) {
          const frac = k / lanesPerDir;
          const lDiv = buildRibbonGeometry(
            [a, b],
            (s) => -s.roadWidth * 0.5 * frac - 0.07,
            (s) => -s.roadWidth * 0.5 * frac + 0.07,
            0.036,
          );
          const rDiv = buildRibbonGeometry(
            [a, b],
            (s) => s.roadWidth * 0.5 * frac - 0.07,
            (s) => s.roadWidth * 0.5 * frac + 0.07,
            0.036,
          );
          this.group.add(new THREE.Mesh(lDiv, whiteMat));
          this.group.add(new THREE.Mesh(rDiv, whiteMat));
        }
      }
    }
  }

  private buildRoadsideFurniture(samples: RouteSample[]): void {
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
      if (smp.s - lastPoleS >= 34) {
        lastPoleS = smp.s;
        poleIdx++;
        const side = poleIdx % 2 === 0 ? -1 : 1;
        const { rx, rz } = rightFromHeading(smp.heading);
        const offset = smp.roadWidth / 2 + (smp.hasSidewalk ? 1.85 : 0.55);

        const poleGroup = new THREE.Group();
        poleGroup.position.set(smp.x + rx * side * offset, smp.y ?? 0, smp.z + rz * side * offset);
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
      if ((smp.category === 'school_zone' || smp.category === 'shopping') && Math.round(smp.s) % 12 === 0) {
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
    const poleMat = new THREE.MeshStandardMaterial({ color: 0x94a3b8, metalness: 0.35, roughness: 0.5 });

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
        // Real 3D intersecting cross road extending left & right with markings & sidewalks (no longer just a stub!)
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

        // At 90° turns, also draw a straight-ahead continuation road so it reads as a true 4-way/T intersection!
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

        // Dedicated lane arrows & solid lane-change restriction lines on multi-lane approaches (片側2/3車線)
        const lanesPerDir = Math.floor(nearest.lanes / 2);
        if (lanesPerDir >= 2) {
          const laneW = (rw / 2) / lanesPerDir;
          // Solid yellow/white lane boundary for last 22m before intersection (進路変更禁止区間)
          for (let k = 1; k < lanesPerDir; k++) {
            const solidX = -rw * 0.5 * (k / lanesPerDir);
            const solid = new THREE.Mesh(new THREE.PlaneGeometry(0.14, 22), yellowLineMat);
            solid.rotation.x = -Math.PI / 2;
            solid.position.set(solidX, 0.038, 13.5);
            anchor.add(solid);
          }
          // Directional arrows painted at 15m and 34m before stop line
          for (const az of [15, 34]) {
            for (let li = 0; li < lanesPerDir; li++) {
              // li = 0 is leftmost lane, li = lanesPerDir - 1 is innermost (right-turn lane)
              const lx = -rw / 2 + laneW * (li + 0.5);
              let mat = straightArrowMat;
              if (li === lanesPerDir - 1 && (f.kind === 'turn_right' || f.kind === 'traffic_signal')) {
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
          // Single-lane turn approach arrow
          const mat = f.kind === 'turn_right' ? rightArrowMat : leftArrowMat;
          const arrow = new THREE.Mesh(new THREE.PlaneGeometry(1.3, 3.0), mat);
          arrow.rotation.x = -Math.PI / 2;
          arrow.position.set(-rw * 0.25, 0.043, 14);
          anchor.add(arrow);
        }
      }

      if (f.kind === 'stop_sign') {
        // White stop line across left lane
        const stopLine = new THREE.Mesh(new THREE.PlaneGeometry(rw * 0.48, 0.45), stopLineMat);
        stopLine.rotation.x = -Math.PI / 2;
        stopLine.position.set(-rw * 0.25, 0.04, 1.2);
        anchor.add(stopLine);

        // "止まれ" stencil painted in left lane
        const stencil = new THREE.Mesh(new THREE.PlaneGeometry(1.4, 3.2), tomareMat);
        stencil.rotation.x = -Math.PI / 2;
        stencil.position.set(-rw * 0.25, 0.042, 3.6);
        anchor.add(stencil);

        // Red inverted triangle sign pole on left edge
        const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.06, 2.8, 8), poleMat);
        pole.position.set(-rw / 2 - 0.45, 1.4, 1.0);
        anchor.add(pole);

        const sign = new THREE.Mesh(new THREE.PlaneGeometry(0.9, 0.9), stopSignMat);
        sign.position.set(-rw / 2 - 0.45, 2.55, 1.05);
        anchor.add(sign);
      }

      if (f.kind === 'crosswalk' || f.kind === 'traffic_signal') {
        const zebra = new THREE.Mesh(new THREE.PlaneGeometry(rw * 0.94, 3.4), zebraMat);
        zebra.rotation.x = -Math.PI / 2;
        zebra.position.set(0, 0.041, 0);
        anchor.add(zebra);

        const stopLine = new THREE.Mesh(new THREE.PlaneGeometry(rw * 0.48, 0.42), stopLineMat);
        stopLine.rotation.x = -Math.PI / 2;
        stopLine.position.set(-rw * 0.25, 0.041, 3.1);
        anchor.add(stopLine);
      }

      if (f.kind === 'traffic_signal') {
        // Japanese overhead horizontal traffic light gantry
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
      s.greenBulb.emissiveIntensity = color === 'green' ? 2.0 : 0.05;
      s.yellowBulb.emissiveIntensity = color === 'yellow' ? 2.0 : 0.05;
      s.redBulb.emissiveIntensity = color === 'red' ? 2.2 : 0.05;
    }
  }
}
