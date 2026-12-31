import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { OsmLandArea, OsmStructure, OsmTree, RouteSample } from '../types/sim';

function normalizeForMerge(geo: THREE.BufferGeometry): THREE.BufferGeometry {
  const out = geo.index ? geo.toNonIndexed() : geo.clone();
  if (!out.getAttribute('normal')) {
    out.computeVertexNormals();
  }
  const count = out.getAttribute('position').count;
  if (!out.getAttribute('uv')) {
    out.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(count * 2), 2));
  }
  for (const key of Object.keys(out.attributes)) {
    if (key !== 'position' && key !== 'normal' && key !== 'uv') {
      out.deleteAttribute(key);
    }
  }
  return out;
}

/**
 * Build OSM non-building structures (bridges/viaducts, footbridges, railways & level crossings,
 * retaining walls/walls/hedges/fences, power towers/chimneys/water towers/torii),
 * land-cover polygons (rivers/water, parks, forests, pitches, parking lots),
 * and InstancedMesh broadleaf/conifer trees.
 */
export function buildOsmStructuresAndLandGroup(
  structures: OsmStructure[] = [],
  landAreas: OsmLandArea[] = [],
  trees: OsmTree[] = [],
  activeSamples: RouteSample[],
  hasAerialDrape = false,
): THREE.Group {
  const group = new THREE.Group();
  if (activeSamples.length === 0) return group;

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
  const margin = 120;
  const inBounds = (x: number, z: number) =>
    x >= minX - margin && x <= maxX + margin && z >= minZ - margin && z <= maxZ + margin;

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

  const matConcrete = () => new THREE.MeshStandardMaterial({ color: 0x9ca3af, roughness: 0.92 });
  const matDarkConcrete = () => new THREE.MeshStandardMaterial({ color: 0x6b7280, roughness: 0.9 });
  const matSteel = () => new THREE.MeshStandardMaterial({ color: 0x94a3b8, roughness: 0.55, metalness: 0.45 });
  const matRail = () => new THREE.MeshStandardMaterial({ color: 0x475569, roughness: 0.4, metalness: 0.7 });
  const matBallast = () => new THREE.MeshStandardMaterial({ color: 0x78716c, roughness: 0.96 });
  const matHedge = () => new THREE.MeshStandardMaterial({ color: 0x2f6b3c, roughness: 0.95 });
  const matToriiRed = () => new THREE.MeshStandardMaterial({ color: 0xc8231d, roughness: 0.65 });
  const matWarnYellow = () => new THREE.MeshStandardMaterial({ color: 0xfacc15, roughness: 0.5 });
  const matWarnRed = () =>
    new THREE.MeshStandardMaterial({
      color: 0xdc2626,
      emissive: 0xef4444,
      emissiveIntensity: 0.9,
    });

  const m4 = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const yAxis = new THREE.Vector3(0, 1, 0);

  const addSegmentBox = (
    key: string,
    makeMat: () => THREE.Material,
    ax: number,
    az: number,
    bx: number,
    bz: number,
    yCenter: number,
    width: number,
    height: number,
  ) => {
    const dx = bx - ax;
    const dz = bz - az;
    const len = Math.hypot(dx, dz);
    if (len < 0.25) return;
    const angle = Math.atan2(dx, dz);
    const geo = new THREE.BoxGeometry(width, height, len);
    q.setFromAxisAngle(yAxis, angle);
    m4.compose(
      new THREE.Vector3((ax + bx) * 0.5, yCenter, (az + bz) * 0.5),
      q,
      new THREE.Vector3(1, 1, 1),
    );
    geo.applyMatrix4(m4);
    pushGeo(key, makeMat, geo);
  };

  // 1. Structures
  for (const st of structures) {
    if (st.points.length === 0) continue;
    const p0 = st.points[0];
    if (!inBounds(p0.x, p0.z)) continue;
    const baseY = p0.y ?? 0;

    if (st.kind === 'bridge' || st.kind === 'footbridge' || st.kind === 'railway_elevated') {
      const isFoot = st.kind === 'footbridge';
      const isRail = st.kind === 'railway_elevated';
      const deckW = st.width ?? (isFoot ? 2.6 : isRail ? 5.6 : 9.0);
      const elevOff = st.elevationOffset ?? (isFoot ? 5.2 : 6.0);
      const deckThick = isFoot ? 0.45 : 1.05;
      const railH = isFoot ? 1.15 : 1.2;
      let distAccum = 0;

      for (let i = 0; i < st.points.length - 1; i++) {
        const a = st.points[i];
        const b = st.points[i + 1];
        const segY = ((a.y ?? baseY) + (b.y ?? baseY)) * 0.5;
        const deckY = segY + elevOff;
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const len = Math.hypot(dx, dz);
        if (len < 0.5) continue;

        // Deck box girder
        addSegmentBox(
          isFoot ? 'steel' : 'concrete',
          isFoot ? matSteel : matConcrete,
          a.x,
          a.z,
          b.x,
          b.z,
          deckY,
          deckW,
          deckThick,
        );

        // Side guard walls / sound barriers
        const nx = -dz / len;
        const nz = dx / len;
        for (const side of [-1, 1]) {
          const off = side * (deckW * 0.5 - 0.16);
          addSegmentBox(
            isFoot ? 'steel' : 'dark_concrete',
            isFoot ? matSteel : matDarkConcrete,
            a.x + nx * off,
            a.z + nz * off,
            b.x + nx * off,
            b.z + nz * off,
            deckY + deckThick * 0.5 + railH * 0.5,
            0.24,
            railH,
          );
        }

        // Piers every ~18m (avoiding piers right on the main roadway)
        const pierSpacing = isFoot ? 14 : 20;
        const steps = Math.floor((distAccum + len) / pierSpacing) - Math.floor(distAccum / pierSpacing);
        for (let k = 1; k <= steps; k++) {
          const target = Math.floor(distAccum / pierSpacing) * pierSpacing + k * pierSpacing - distAccum;
          const t = Math.max(0, Math.min(1, target / len));
          const px = a.x + dx * t;
          const pz = a.z + dz * t;
          // Skip pier if directly inside drivable route centerline
          let onRoad = false;
          for (let si = 0; si < activeSamples.length; si += 2) {
            const smp = activeSamples[si];
            if (Math.hypot(smp.x - px, smp.z - pz) < smp.roadWidth * 0.5 + 1.8) {
              onRoad = true;
              break;
            }
          }
          if (!onRoad && elevOff > 2.2) {
            const pierH = elevOff + 2.0;
            const pierGeo = new THREE.CylinderGeometry(
              isFoot ? 0.25 : 0.65,
              isFoot ? 0.3 : 0.78,
              pierH,
              8,
            );
            pierGeo.translate(px, segY + elevOff - pierH * 0.5, pz);
            pushGeo('concrete', matConcrete, pierGeo);
          }
        }
        distAccum += len;
      }
      continue;
    }

    if (st.kind === 'railway') {
      let poleAccum = 0;
      for (let i = 0; i < st.points.length - 1; i++) {
        const a = st.points[i];
        const b = st.points[i + 1];
        const segY = ((a.y ?? baseY) + (b.y ?? baseY)) * 0.5;
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const len = Math.hypot(dx, dz);
        if (len < 0.5) continue;
        const nx = -dz / len;
        const nz = dx / len;

        // Gravel ballast bed
        addSegmentBox('ballast', matBallast, a.x, a.z, b.x, b.z, segY + 0.05, 3.2, 0.14);
        // Two parallel steel rails (1.067m Japanese narrow gauge)
        for (const side of [-0.54, 0.54]) {
          addSegmentBox(
            'rail',
            matRail,
            a.x + nx * side,
            a.z + nz * side,
            b.x + nx * side,
            b.z + nz * side,
            segY + 0.16,
            0.1,
            0.12,
          );
        }

        // Overhead catenary poles every 32m
        poleAccum += len;
        if (poleAccum >= 32) {
          poleAccum = 0;
          const px = b.x + nx * 2.1;
          const pz = b.z + nz * 2.1;
          const poleGeo = new THREE.CylinderGeometry(0.11, 0.14, 6.8, 6);
          poleGeo.translate(px, segY + 3.4, pz);
          pushGeo('steel', matSteel, poleGeo);
        }
      }
      continue;
    }

    if (st.kind === 'level_crossing') {
      const hdg = st.heading ?? 0;
      const rx = Math.cos(hdg);
      const rz = Math.sin(hdg);
      // Place iconic Japanese black-and-yellow railway crossing posts on both edges of the road
      for (const side of [-1, 1]) {
        const px = p0.x + rx * side * 3.8;
        const pz = p0.z + rz * side * 3.8;
        const postGeo = new THREE.CylinderGeometry(0.08, 0.1, 3.4, 6);
        postGeo.translate(px, baseY + 1.7, pz);
        pushGeo('warn_yellow', matWarnYellow, postGeo);

        // Twin red flashing warning lamp pods
        for (const lx of [-0.22, 0.22]) {
          const lampGeo = new THREE.SphereGeometry(0.14, 8, 8);
          lampGeo.translate(px + rx * lx, baseY + 2.6, pz + rz * lx);
          pushGeo('warn_red', matWarnRed, lampGeo);
        }

        // Raised crossing barrier arm
        const armGeo = new THREE.BoxGeometry(0.08, 2.8, 0.08);
        q.setFromAxisAngle(yAxis, -hdg);
        m4.compose(new THREE.Vector3(px, baseY + 2.2, pz), q, new THREE.Vector3(1, 1, 1));
        armGeo.applyMatrix4(m4);
        pushGeo('warn_yellow', matWarnYellow, armGeo);
      }
      continue;
    }

    if (
      st.kind === 'retaining_wall' ||
      st.kind === 'wall' ||
      st.kind === 'hedge' ||
      st.kind === 'fence'
    ) {
      const w =
        st.kind === 'retaining_wall'
          ? 0.7
          : st.kind === 'hedge'
            ? 0.65
            : st.kind === 'wall'
              ? 0.28
              : 0.12;
      const h =
        st.height ??
        (st.kind === 'retaining_wall'
          ? 2.8
          : st.kind === 'hedge'
            ? 1.45
            : st.kind === 'wall'
              ? 1.65
              : 1.25);
      const key =
        st.kind === 'hedge'
          ? 'hedge'
          : st.kind === 'fence'
            ? 'steel'
            : st.kind === 'retaining_wall'
              ? 'dark_concrete'
              : 'concrete';
      const matFn =
        st.kind === 'hedge'
          ? matHedge
          : st.kind === 'fence'
            ? matSteel
            : st.kind === 'retaining_wall'
              ? matDarkConcrete
              : matConcrete;

      for (let i = 0; i < st.points.length - 1; i++) {
        const a = st.points[i];
        const b = st.points[i + 1];
        const segY = ((a.y ?? baseY) + (b.y ?? baseY)) * 0.5;
        addSegmentBox(key, matFn, a.x, a.z, b.x, b.z, segY + h * 0.5 - 0.3, w, h + 0.6);
      }
      continue;
    }

    // Point landmarks
    if (st.kind === 'power_tower') {
      const h = st.height ?? 28;
      const bodyGeo = new THREE.CylinderGeometry(0.6, 2.2, h, 4);
      bodyGeo.translate(p0.x, baseY + h * 0.5, p0.z);
      pushGeo('steel', matSteel, bodyGeo);
      for (const armFrac of [0.62, 0.78, 0.92]) {
        const armW = 7.5 * (1.2 - armFrac * 0.45);
        const armGeo = new THREE.BoxGeometry(armW, 0.35, 0.35);
        armGeo.translate(p0.x, baseY + h * armFrac, p0.z);
        pushGeo('steel', matSteel, armGeo);
      }
    } else if (st.kind === 'chimney') {
      const h = st.height ?? 26;
      const cGeo = new THREE.CylinderGeometry(0.75, 1.35, h, 10);
      cGeo.translate(p0.x, baseY + h * 0.5, p0.z);
      pushGeo('concrete', matConcrete, cGeo);
      const bandGeo = new THREE.CylinderGeometry(0.85, 0.95, 3.2, 10);
      bandGeo.translate(p0.x, baseY + h * 0.85, p0.z);
      pushGeo('torii_red', matToriiRed, bandGeo);
    } else if (st.kind === 'water_tower') {
      const h = st.height ?? 18;
      const stem = new THREE.CylinderGeometry(1.1, 1.5, h * 0.7, 10);
      stem.translate(p0.x, baseY + h * 0.35, p0.z);
      pushGeo('concrete', matConcrete, stem);
      const tank = new THREE.CylinderGeometry(3.2, 2.8, h * 0.32, 12);
      tank.translate(p0.x, baseY + h * 0.82, p0.z);
      pushGeo('steel', matSteel, tank);
    } else if (st.kind === 'torii') {
      const h = st.height ?? 5.6;
      const span = 4.2;
      const rot = st.heading ?? 0;
      const cosR = Math.cos(rot);
      const sinR = Math.sin(rot);
      for (const side of [-1, 1]) {
        const lx = side * (span * 0.5);
        const col = new THREE.CylinderGeometry(0.22, 0.28, h, 8);
        col.translate(p0.x + lx * cosR, baseY + h * 0.5, p0.z - lx * sinR);
        pushGeo('torii_red', matToriiRed, col);
      }
      // Top kasagi & lower nuki crossbeams
      for (const [beamY, beamW, beamH] of [
        [h, span + 1.8, 0.42],
        [h * 0.78, span + 0.9, 0.28],
      ] as const) {
        const beam = new THREE.BoxGeometry(beamW, beamH, 0.38);
        q.setFromAxisAngle(yAxis, rot);
        m4.compose(new THREE.Vector3(p0.x, baseY + beamY, p0.z), q, new THREE.Vector3(1, 1, 1));
        beam.applyMatrix4(m4);
        pushGeo('torii_red', matToriiRed, beam);
      }
    }
  }

  // 2. Land-cover polygons (rivers/water always rendered; parks/parking rendered slightly subtle when aerial drape is active)
  const autoTrees: OsmTree[] = [...trees];
  for (const area of landAreas) {
    if (area.polygon.length < 3 || !inBounds(area.x, area.z)) continue;
    try {
      const shape = new THREE.Shape();
      shape.moveTo(area.polygon[0].x, -area.polygon[0].z);
      for (let i = 1; i < area.polygon.length; i++) {
        shape.lineTo(area.polygon[i].x, -area.polygon[i].z);
      }
      shape.closePath();

      const yBase = area.y ?? 0;
      if (area.kind === 'water') {
        const geo = new THREE.ShapeGeometry(shape);
        geo.rotateX(-Math.PI / 2);
        geo.translate(area.x, yBase - 0.12, area.z);
        pushGeo(
          'water',
          () =>
            new THREE.MeshStandardMaterial({
              color: 0x28678a,
              roughness: 0.18,
              metalness: 0.38,
              polygonOffset: true,
              polygonOffsetFactor: -1,
            }),
          geo,
        );
      } else if (!hasAerialDrape) {
        const geo = new THREE.ShapeGeometry(shape);
        geo.rotateX(-Math.PI / 2);
        geo.translate(area.x, yBase - 0.06, area.z);
        const color =
          area.kind === 'parking'
            ? 0x4b5563
            : area.kind === 'pitch'
              ? 0xb59b78
              : area.kind === 'forest'
                ? 0x3b5e3b
                : 0x4d7c49;
        pushGeo(
          `land_${area.kind}`,
          () =>
            new THREE.MeshStandardMaterial({
              color,
              roughness: 0.94,
              polygonOffset: true,
              polygonOffsetFactor: -1,
            }),
          geo,
        );
      }

      // Scatter a few lightweight trees inside parks & forests when no explicit tree nodes exist
      if ((area.kind === 'park' || area.kind === 'forest') && autoTrees.length < 450) {
        const step = area.kind === 'forest' ? 1 : 2;
        for (let i = 0; i < area.polygon.length; i += step) {
          if (autoTrees.length >= 450) break;
          const pt = area.polygon[i];
          const wx = area.x + pt.x * 0.65;
          const wz = area.z + pt.z * 0.65;
          autoTrees.push({
            x: wx,
            y: yBase,
            z: wz,
            height: 5.5 + ((i * 17) % 5),
            kind: area.kind === 'forest' && i % 2 === 0 ? 'conifer' : 'broadleaf',
          });
        }
      }
    } catch {
      // Ignore degenerate OSM polygons
    }
  }

  for (const [, bucket] of buckets) {
    if (bucket.geos.length === 0) continue;
    const merged = mergeGeometries(bucket.geos, false);
    for (const g of bucket.geos) g.dispose();
    if (merged) {
      group.add(new THREE.Mesh(merged, bucket.material));
    }
  }

  // 3. InstancedMesh Trees (hundreds of street & park trees in only 4 draw calls!)
  const visibleTrees: OsmTree[] = [];
  for (const t of autoTrees) {
    if (!inBounds(t.x, t.z)) continue;
    // Never place a tree inside the drivable road or sidewalk (keep crown clear of lane)
    let clear = true;
    for (let i = 0; i < activeSamples.length; i += 2) {
      const s = activeSamples[i];
      const clearance = s.roadWidth * 0.5 + (s.hasSidewalk ? 3.5 : 2.3);
      if (Math.hypot(s.x - t.x, s.z - t.z) < clearance) {
        clear = false;
        break;
      }
    }
    if (clear) visibleTrees.push(t);
    if (visibleTrees.length >= 420) break;
  }

  const broadleaf = visibleTrees.filter((t) => t.kind === 'broadleaf');
  const conifers = visibleTrees.filter((t) => t.kind === 'conifer');

  const trunkMat = new THREE.MeshStandardMaterial({ color: 0x5c4033, roughness: 0.95 });
  const leafBroadMat = new THREE.MeshStandardMaterial({ color: 0x3f7a3e, roughness: 0.9 });
  const leafConiferMat = new THREE.MeshStandardMaterial({ color: 0x2d5a36, roughness: 0.92 });

  const buildTreeInstanced = (
    list: OsmTree[],
    crownGeo: THREE.BufferGeometry,
    crownMat: THREE.Material,
    crownYFrac: number,
  ) => {
    if (list.length === 0) return;
    const trunkGeo = new THREE.CylinderGeometry(0.14, 0.22, 1.0, 6);
    const trunkInst = new THREE.InstancedMesh(trunkGeo, trunkMat, list.length);
    const crownInst = new THREE.InstancedMesh(crownGeo, crownMat, list.length);
    const mat4 = new THREE.Matrix4();
    const pos = new THREE.Vector3();
    const rot = new THREE.Quaternion();
    const scl = new THREE.Vector3();

    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      const h = Math.max(3.2, Math.min(14, t.height));
      const trunkH = h * 0.45;
      const baseY = t.y ?? 0;

      pos.set(t.x, baseY + trunkH * 0.5, t.z);
      scl.set(1, trunkH, 1);
      mat4.compose(pos, rot, scl);
      trunkInst.setMatrixAt(i, mat4);

      const crownR = h * 0.34;
      pos.set(t.x, baseY + h * crownYFrac, t.z);
      scl.set(crownR, h * 0.52, crownR);
      mat4.compose(pos, rot, scl);
      crownInst.setMatrixAt(i, mat4);
    }
    trunkInst.instanceMatrix.needsUpdate = true;
    crownInst.instanceMatrix.needsUpdate = true;
    group.add(trunkInst, crownInst);
  };

  buildTreeInstanced(broadleaf, new THREE.IcosahedronGeometry(1.0, 1), leafBroadMat, 0.72);
  buildTreeInstanced(conifers, new THREE.ConeGeometry(0.85, 1.4, 7), leafConiferMat, 0.68);

  return group;
}
