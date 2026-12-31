import * as THREE from 'three';
import type { BuildingFootprint, RouteData, TimeOfDay, WeatherMode } from '../types/sim';

function createFacadeTexture(kind: BuildingFootprint['kind'], seed: number): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;

  if (kind === 'wall') {
    ctx.fillStyle = '#c5cbd3';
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
    return new THREE.CanvasTexture(canvas);
  }

  if (kind === 'convenience') {
    ctx.fillStyle = '#f8fafc';
    ctx.fillRect(0, 0, 256, 256);
    // Iconic Japanese convenience store fascia stripes
    ctx.fillStyle = '#0ea5e9';
    ctx.fillRect(0, 24, 256, 18);
    ctx.fillStyle = '#22c55e';
    ctx.fillRect(0, 42, 256, 14);
    ctx.fillStyle = '#f97316';
    ctx.fillRect(0, 56, 256, 12);
    // Bright glass storefront
    ctx.fillStyle = '#bae6fd';
    ctx.fillRect(16, 98, 224, 138);
    ctx.strokeStyle = '#64748b';
    ctx.lineWidth = 4;
    ctx.strokeRect(16, 98, 224, 138);
    return new THREE.CanvasTexture(canvas);
  }

  if (kind === 'school') {
    ctx.fillStyle = '#ebe6da';
    ctx.fillRect(0, 0, 256, 256);
    // Classic Japanese school classroom windows in clean horizontal bands
    for (let row = 0; row < 3; row++) {
      const y = 30 + row * 72;
      ctx.fillStyle = '#5c7a96';
      for (let col = 0; col < 5; col++) {
        ctx.fillRect(14 + col * 48, y, 36, 40);
      }
      ctx.fillStyle = '#d6cfc0';
      ctx.fillRect(0, y + 44, 256, 8);
    }
    return new THREE.CanvasTexture(canvas);
  }

  // House / Apartment / Shop
  const palettes =
    kind === 'apartment'
      ? ['#d9d2c5', '#cbd5e1', '#d6ccc2', '#cfd8dc']
      : kind === 'shop'
        ? ['#e2e8f0', '#e7e5e4', '#dbe4ee', '#efe6d8']
        : ['#e8e3d9', '#dfe5eb', '#dcd4c6', '#e4dfd7', '#d2d8de'];
  ctx.fillStyle = palettes[Math.floor(seed * palettes.length) % palettes.length];
  ctx.fillRect(0, 0, 256, 256);

  const rows = kind === 'apartment' ? 4 : 2;
  const cols = kind === 'apartment' ? 4 : 3;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const wx = 18 + c * ((256 - 36) / cols);
      const wy = 24 + r * ((210) / rows);
      ctx.fillStyle = '#334155';
      ctx.fillRect(wx, wy, 30, 32);
      ctx.strokeStyle = '#f8fafc';
      ctx.lineWidth = 2;
      ctx.strokeRect(wx, wy, 30, 32);
    }
  }

  if (kind === 'shop') {
    // Ground-floor awning
    ctx.fillStyle = seed > 0.5 ? '#1d4ed8' : '#b45309';
    ctx.fillRect(8, 175, 240, 22);
    ctx.fillStyle = '#93c5fd';
    ctx.fillRect(16, 198, 224, 52);
  }

  return new THREE.CanvasTexture(canvas);
}

/**
 * Convert WGS84 (lat, lng) into Slippy Map tile (x, y) at zoom z for GSI Seamless Aerial Photos.
 */
function latLngToTile(lat: number, lng: number, zoom: number): { tx: number; ty: number } {
  const n = Math.pow(2, zoom);
  const tx = Math.floor(((lng + 180) / 360) * n);
  const latRad = (lat * Math.PI) / 180;
  const ty = Math.floor(
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n,
  );
  return { tx, ty };
}

export class SceneryBuilder {
  public group = new THREE.Group();
  public rainPoints: THREE.Points | null = null;
  private rainPositions: Float32Array | null = null;

  constructor(
    scene: THREE.Scene,
    route: RouteData,
    startS: number,
    endS: number,
    timeOfDay: TimeOfDay,
    weather: WeatherMode,
  ) {
    this.setupLightingAndSky(scene, timeOfDay, weather);
    this.buildGroundWithGsiTiles(route, startS, endS);
    this.buildBuildings(route, startS, endS);
    if (weather === 'rain') {
      this.buildRainSystem();
    }
  }

  private setupLightingAndSky(
    scene: THREE.Scene,
    timeOfDay: TimeOfDay,
    weather: WeatherMode,
  ): void {
    let skyHex = 0x9ec5e8;
    let fogHex = 0xc5d8ea;
    let sunColor = 0xfff8eb;
    let sunIntensity = 1.6;
    let hemiIntensity = 0.85;
    let sunPos = new THREE.Vector3(80, 120, 60);

    if (timeOfDay === 'morning') {
      skyHex = 0xb5d6f0;
      fogHex = 0xd6e6f5;
      sunColor = 0xffeed6;
      sunIntensity = 1.45;
      sunPos.set(120, 65, 50);
    } else if (timeOfDay === 'dusk') {
      skyHex = 0xd98a5b;
      fogHex = 0xb87659;
      sunColor = 0xff9b54;
      sunIntensity = 1.05;
      hemiIntensity = 0.5;
      sunPos.set(-140, 28, -40);
    } else if (timeOfDay === 'night') {
      skyHex = 0x0b1322;
      fogHex = 0x0f1829;
      sunColor = 0x64748b;
      sunIntensity = 0.25;
      hemiIntensity = 0.24;
      sunPos.set(40, 90, 40);
    }

    if (weather === 'cloudy') {
      skyHex = timeOfDay === 'night' ? 0x0b1322 : 0x9aa8b8;
      fogHex = timeOfDay === 'night' ? 0x0f1829 : 0xb2becb;
      sunIntensity *= 0.65;
    } else if (weather === 'rain') {
      skyHex = timeOfDay === 'night' ? 0x09101c : 0x6b7c8e;
      fogHex = timeOfDay === 'night' ? 0x0d1524 : 0x7e8f9f;
      sunIntensity *= 0.45;
    }

    scene.background = new THREE.Color(skyHex);
    const fogFar = weather === 'rain' ? 145 : timeOfDay === 'night' ? 125 : 290;
    scene.fog = new THREE.Fog(fogHex, 24, fogFar);

    const hemi = new THREE.HemisphereLight(skyHex, 0x3b444f, hemiIntensity);
    scene.add(hemi);

    const sun = new THREE.DirectionalLight(sunColor, sunIntensity);
    sun.position.copy(sunPos);
    scene.add(sun);
  }

  private buildGroundWithGsiTiles(route: RouteData, startS: number, endS: number): void {
    const active = route.samples.filter((s) => s.s >= startS - 120 && s.s <= endS + 180);
    if (active.length < 2) return;
    const mid = active[Math.floor(active.length / 2)] ?? route.samples[0];

    let minY = Infinity;
    for (const s of active) {
      if ((s.y ?? 0) < minY) minY = s.y ?? 0;
    }
    if (!Number.isFinite(minY)) minY = 0;

    // 1. Smooth single-valued heightfield terrain mesh (NEVER folds or slices across roads on curves/hills!)
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const s of active) {
      if (s.x < minX) minX = s.x;
      if (s.x > maxX) maxX = s.x;
      if (s.z < minZ) minZ = s.z;
      if (s.z > maxZ) maxZ = s.z;
    }
    const pad = 135;
    minX -= pad;
    maxX += pad;
    minZ -= pad;
    maxZ += pad;

    const spanX = Math.max(10, maxX - minX);
    const spanZ = Math.max(10, maxZ - minZ);
    const cols = 72;
    const rows = 72;
    // Subsample route for fast IDW elevation lookup (every ~8m is plenty for smooth hills)
    const refPts: Array<{ x: number; z: number; y: number }> = [];
    for (let i = 0; i < active.length; i += 2) {
      const s = active[i];
      refPts.push({ x: s.x, z: s.z, y: s.y ?? 0 });
    }
    if (active.length > 0) {
      const last = active[active.length - 1];
      refPts.push({ x: last.x, z: last.z, y: last.y ?? 0 });
    }

    const sampleTerrainY = (vx: number, vz: number): number => {
      // Blend the closest 4 route stations by inverse-distance-squared so curves & valleys stay smooth
      let d0 = Infinity, d1 = Infinity, d2 = Infinity, d3 = Infinity;
      let y0 = 0, y1 = 0, y2 = 0, y3 = 0;
      for (let k = 0; k < refPts.length; k++) {
        const p = refPts[k];
        const dx = vx - p.x;
        const dz = vz - p.z;
        const dSq = dx * dx + dz * dz;
        if (dSq < d0) {
          d3 = d2; y3 = y2;
          d2 = d1; y2 = y1;
          d1 = d0; y1 = y0;
          d0 = dSq; y0 = p.y;
        } else if (dSq < d1) {
          d3 = d2; y3 = y2;
          d2 = d1; y2 = y1;
          d1 = dSq; y1 = p.y;
        } else if (dSq < d2) {
          d3 = d2; y3 = y2;
          d2 = dSq; y2 = p.y;
        } else if (dSq < d3) {
          d3 = dSq; y3 = p.y;
        }
      }
      // If very close to the road, lock tightly underneath the asphalt so roads never clip or float
      if (d0 < 36) return y0 - 0.18;
      const w0 = 1 / (d0 + 25);
      const w1 = d1 < Infinity ? 1 / (d1 + 25) : 0;
      const w2 = d2 < Infinity ? 1 / (d2 + 25) : 0;
      const w3 = d3 < Infinity ? 1 / (d3 + 25) : 0;
      const wSum = w0 + w1 + w2 + w3;
      return (y0 * w0 + y1 * w1 + y2 * w2 + y3 * w3) / wSum - 0.22;
    };

    const pos = new Float32Array((cols + 1) * (rows + 1) * 3);
    const idxArr: number[] = [];
    for (let rz = 0; rz <= rows; rz++) {
      const vz = minZ + (rz / rows) * spanZ;
      for (let cx = 0; cx <= cols; cx++) {
        const vx = minX + (cx / cols) * spanX;
        const v = rz * (cols + 1) + cx;
        pos[v * 3] = vx;
        pos[v * 3 + 1] = sampleTerrainY(vx, vz);
        pos[v * 3 + 2] = vz;
      }
    }
    for (let rz = 0; rz < rows; rz++) {
      for (let cx = 0; cx < cols; cx++) {
        const a = rz * (cols + 1) + cx;
        const b = a + 1;
        const c = a + (cols + 1);
        const d = c + 1;
        // Counter-clockwise upward-facing triangles (+Y normal)
        idxArr.push(a, c, b, b, c, d);
      }
    }
    const terrainGeo = new THREE.BufferGeometry();
    terrainGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    terrainGeo.setIndex(idxArr);
    terrainGeo.computeVertexNormals();

    const terrainMat = new THREE.MeshStandardMaterial({
      color: 0x62735c,
      roughness: 0.96,
      polygonOffset: true,
      polygonOffsetFactor: 2,
      polygonOffsetUnits: 2,
    });
    this.group.add(new THREE.Mesh(terrainGeo, terrainMat));

    // 2. Far-horizon base ground plane safely below lowest valley so valleys never clip!
    const baseGround = new THREE.Mesh(
      new THREE.PlaneGeometry(4000, 4000),
      new THREE.MeshStandardMaterial({ color: 0x566651, roughness: 0.96 }),
    );
    baseGround.rotation.x = -Math.PI / 2;
    baseGround.position.set(mid.x, minY - 6.0, mid.z);
    this.group.add(baseGround);

    // 3. On mostly flat routes, also project GSI Seamless Aerial Photo tiles
    let maxY = -Infinity;
    for (const s of active) {
      if ((s.y ?? 0) > maxY) maxY = s.y ?? 0;
    }
    const isNearlyFlat = maxY - minY < 2.2;
    if (isNearlyFlat) {
      const zoom = 16;
      const { tx, ty } = latLngToTile(mid.lat, mid.lng, zoom);
      const metersPerTile =
        (Math.cos((mid.lat * Math.PI) / 180) * 40075016.686) / Math.pow(2, zoom);
      const loader = new THREE.TextureLoader();
      loader.setCrossOrigin('anonymous');

      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const url = `https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/${zoom}/${tx + dx}/${ty + dy}.jpg`;
          const tileMat = new THREE.MeshStandardMaterial({
            color: 0x70806c,
            roughness: 0.95,
          });
          const tileMesh = new THREE.Mesh(
            new THREE.PlaneGeometry(metersPerTile, metersPerTile),
            tileMat,
          );
          tileMesh.rotation.x = -Math.PI / 2;
          tileMesh.position.set(
            mid.x + dx * metersPerTile,
            (mid.y ?? 0) - 0.08,
            mid.z + dy * metersPerTile,
          );
          this.group.add(tileMesh);

          loader.load(
            url,
            (tex) => {
              tex.colorSpace = THREE.SRGBColorSpace;
              tileMat.map = tex;
              tileMat.color.setHex(0xffffff);
              tileMat.needsUpdate = true;
            },
            undefined,
            () => {
              // Offline or blocked -> keep clean suburban ground color silently
            },
          );
        }
      }
    }
  }

  private buildBuildings(route: RouteData, startS: number, endS: number): void {
    // Filter buildings near the active segment bounding box for fast load
    const active = route.samples.filter((s) => s.s >= startS - 140 && s.s <= endS + 180);
    if (active.length === 0) return;

    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const s of active) {
      if (s.x < minX) minX = s.x;
      if (s.x > maxX) maxX = s.x;
      if (s.z < minZ) minZ = s.z;
      if (s.z > maxZ) maxZ = s.z;
    }

    const materialCache = new Map<string, THREE.MeshStandardMaterial>();
    const extrudeMatCache = new Map<string, THREE.MeshStandardMaterial>();
    const roofMat = new THREE.MeshStandardMaterial({ color: 0x475569, roughness: 0.85 });
    const foundationMat = new THREE.MeshStandardMaterial({ color: 0x8b949e, roughness: 0.92 });
    const bgRoofTint = [0x64748b, 0x71717a, 0x78716c, 0x52606d];
    const bgPolyMats = bgRoofTint.map(
      (color) => new THREE.MeshStandardMaterial({ color, roughness: 0.9 }),
    );

    const getFacadeMat = (b: BuildingFootprint) => {
      const bucket = Math.floor(b.colorSeed * 4);
      const key = `${b.kind}_${bucket}`;
      let mat = materialCache.get(key);
      if (!mat) {
        const tex = createFacadeTexture(b.kind, b.colorSeed);
        tex.colorSpace = THREE.SRGBColorSpace;
        mat = new THREE.MeshStandardMaterial({ map: tex, roughness: 0.85 });
        materialCache.set(key, mat);
      }
      return mat;
    };

    const getExtrudeMat = (b: BuildingFootprint) => {
      const bucket = Math.floor(b.colorSeed * 4);
      const key = `ext_${b.kind}_${bucket}`;
      let mat = extrudeMatCache.get(key);
      if (!mat) {
        const tex = createFacadeTexture(b.kind, b.colorSeed);
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.wrapS = THREE.RepeatWrapping;
        tex.wrapT = THREE.RepeatWrapping;
        tex.repeat.set(0.11, 0.11);
        mat = new THREE.MeshStandardMaterial({ map: tex, roughness: 0.88 });
        extrudeMatCache.set(key, mat);
      }
      return mat;
    };

    const addBoxBuilding = (b: BuildingFootprint, baseY: number) => {
      if (b.isBackground) {
        const h = b.height + 3.0;
        const body = new THREE.Mesh(
          new THREE.BoxGeometry(b.width, h, b.depth),
          getFacadeMat(b),
        );
        body.position.set(b.x, baseY + (b.height - 3.0) / 2, b.z);
        body.rotation.y = b.rotation;
        this.group.add(body);
        return;
      }

      // Concrete hillside retaining foundation so buildings sit firmly on Yokohama slopes!
      const foundation = new THREE.Mesh(
        new THREE.BoxGeometry(b.width + 0.1, 4.0, b.depth + 0.1),
        foundationMat,
      );
      foundation.position.set(b.x, baseY - 2.0, b.z);
      foundation.rotation.y = b.rotation;
      this.group.add(foundation);

      const body = new THREE.Mesh(
        new THREE.BoxGeometry(b.width, b.height, b.depth),
        getFacadeMat(b),
      );
      body.position.set(b.x, baseY + b.height / 2, b.z);
      body.rotation.y = b.rotation;
      this.group.add(body);

      if (b.kind === 'house') {
        const roof = new THREE.Mesh(
          new THREE.ConeGeometry(Math.max(b.width, b.depth) * 0.72, 2.2, 4),
          roofMat,
        );
        roof.position.set(b.x, baseY + b.height + 1.1, b.z);
        roof.rotation.y = b.rotation + Math.PI / 4;
        this.group.add(roof);
      }
    };

    for (const b of route.buildings) {
      if (b.x < minX - 95 || b.x > maxX + 95 || b.z < minZ - 95 || b.z > maxZ + 95) continue;
      const baseY = b.y ?? 0;

      if (b.polygon && b.polygon.length >= 3) {
        try {
          const shape = new THREE.Shape();
          shape.moveTo(b.polygon[0].x, -b.polygon[0].z);
          for (let i = 1; i < b.polygon.length; i++) {
            shape.lineTo(b.polygon[i].x, -b.polygon[i].z);
          }
          shape.closePath();

          // Rotate -90 deg around X so (p.x, -p.z, t) -> (p.x, t, p.z) with upward +Y extrusion
          const geo = new THREE.ExtrudeGeometry(shape, {
            depth: b.height + 3.0,
            bevelEnabled: false,
          });
          geo.rotateX(-Math.PI / 2);

          const mat = b.isBackground
            ? bgPolyMats[Math.floor(b.colorSeed * bgPolyMats.length)]
            : getExtrudeMat(b);

          const mesh = new THREE.Mesh(geo, mat);
          mesh.position.set(b.x, baseY - 3.0, b.z);
          this.group.add(mesh);
          continue;
        } catch {
          // Fallback to box geometry if an OSM polygon is degenerate
        }
      }

      addBoxBuilding(b, baseY);
    }
  }

  private buildRainSystem(): void {
    const count = 900;
    const positions = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      positions[i * 3] = (Math.random() - 0.5) * 44;
      positions[i * 3 + 1] = Math.random() * 18;
      positions[i * 3 + 2] = (Math.random() - 0.5) * 44;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const mat = new THREE.PointsMaterial({
      color: 0xcbd5e1,
      size: 0.14,
      transparent: true,
      opacity: 0.65,
    });
    this.rainPositions = positions;
    this.rainPoints = new THREE.Points(geo, mat);
    this.group.add(this.rainPoints);
  }

  public updateRain(dt: number, centerX: number, centerZ: number, centerY = 0): void {
    if (!this.rainPoints || !this.rainPositions) return;
    this.rainPoints.position.set(centerX, centerY, centerZ);
    for (let i = 0; i < this.rainPositions.length; i += 3) {
      this.rainPositions[i + 1] -= 18 * dt;
      if (this.rainPositions[i + 1] < -2) {
        this.rainPositions[i + 1] = 18;
      }
    }
    this.rainPoints.geometry.attributes.position.needsUpdate = true;
  }
}
