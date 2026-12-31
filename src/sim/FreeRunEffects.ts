import * as THREE from 'three';
import type { TrafficAgent, VehicleState } from '../types/sim';

export interface FreeRunStats {
  hitCount: number;
  combo: number;
  maxSpeedKmh: number;
  distanceMeters: number;
  airHeightM: number;
}

export interface KnockState {
  vx: number;
  vy: number;
  vz: number;
  ox: number;
  oy: number;
  oz: number;
  spinX: number;
  spinY: number;
  rotX: number;
  rotY: number;
  cooldown: number;
}

interface SparkParticle {
  mesh: THREE.Mesh;
  vx: number;
  vy: number;
  vz: number;
  life: number;
  maxLife: number;
}

const SPARK_COLORS = [0xfbbf24, 0x38bdf8, 0xf472b6, 0x4ade80, 0xfb923c];

/**
 * Invincible stress-relief effects manager for Free Run mode:
 * - Bumping into any vehicle/cyclist/pedestrian NEVER stops or penalizes the player
 * - Knocked agents fly & spin humorously away with a cheerful burst of sparks
 * - Tracks hits, combos, max speed, and total distance explored
 */
export class FreeRunEffects {
  public stats: FreeRunStats = {
    hitCount: 0,
    combo: 0,
    maxSpeedKmh: 0,
    distanceMeters: 0,
    airHeightM: 0,
  };
  public knockStates = new Map<string, KnockState>();
  public group = new THREE.Group();

  private comboTimer = 0;
  private particles: SparkParticle[] = [];
  private sparkGeo = new THREE.BoxGeometry(0.24, 0.24, 0.24);
  private sparkMats = SPARK_COLORS.map((c) => new THREE.MeshBasicMaterial({ color: c }));
  private prevX: number | null = null;
  private prevZ: number | null = null;

  public step(
    dt: number,
    player: VehicleState,
    playerWidth: number,
    playerLength: number,
    agents: TrafficAgent[],
    jumpY: number,
    onBonk: (label: string, combo: number, intensity: number) => void,
  ): void {
    // 1. Track free-roam exploration distance & top speed
    if (this.prevX !== null && this.prevZ !== null) {
      const move = Math.hypot(player.x - this.prevX, player.z - this.prevZ);
      if (move < 25) this.stats.distanceMeters += move;
    }
    this.prevX = player.x;
    this.prevZ = player.z;

    const speedKmh = Math.round(Math.abs(player.speed) * 3.6);
    if (speedKmh > this.stats.maxSpeedKmh) this.stats.maxSpeedKmh = speedKmh;
    this.stats.airHeightM = Math.max(0, jumpY);

    if (this.comboTimer > 0) {
      this.comboTimer -= dt;
      if (this.comboTimer <= 0) this.stats.combo = 0;
    }

    // 2. Invincible bump & launch detection against traffic agents
    const pRadius = Math.max(playerWidth, playerLength * 0.48) * 0.68;
    for (const a of agents) {
      const existing = this.knockStates.get(a.id);
      if (existing && existing.cooldown > 0) {
        existing.cooldown -= dt;
        continue;
      }

      const ox = existing?.ox ?? 0;
      const oz = existing?.oz ?? 0;
      const dx = a.x + ox - player.x;
      const dz = a.z + oz - player.z;
      const dist = Math.hypot(dx, dz);
      const aRadius = Math.max(a.width, a.length * 0.42) * 0.6;

      if (dist < pRadius + aRadius && jumpY < a.height + 0.4) {
        const nx = dist > 0.01 ? dx / dist : Math.sin(player.heading);
        const nz = dist > 0.01 ? dz / dist : -Math.cos(player.heading);
        const launchPower = Math.max(9.5, Math.min(28, Math.abs(player.speed) * 1.45 + 7.5));
        const upPower = Math.max(4.5, Math.min(13, launchPower * 0.42));

        this.knockStates.set(a.id, {
          vx: nx * launchPower + (Math.random() - 0.5) * 3.5,
          vy: upPower,
          vz: nz * launchPower + (Math.random() - 0.5) * 3.5,
          ox,
          oy: existing?.oy ?? 0,
          oz,
          spinX: (Math.random() - 0.5) * 11,
          spinY: (Math.random() - 0.5) * 13,
          rotX: existing?.rotX ?? 0,
          rotY: existing?.rotY ?? 0,
          cooldown: 1.2,
        });

        this.stats.hitCount += 1;
        this.stats.combo += 1;
        this.comboTimer = 4.2;

        const label =
          a.kind === 'parked_truck'
            ? 'トラック'
            : a.kind === 'parked_car'
              ? '路駐車'
              : a.kind === 'oncoming_car' || a.kind === 'lead_car'
                ? 'クルマ'
                : a.kind === 'cyclist'
                  ? '自転車'
                  : '歩行者';

        const intensity = Math.min(1, Math.max(0.35, launchPower / 24));
        this.spawnBurst(a.x + ox, (player.y ?? 0) + 1.0, a.z + oz, intensity);
        onBonk(label, this.stats.combo, intensity);
      }
    }

    // 3. Advance tumbling knocked agents
    for (const [id, k] of this.knockStates.entries()) {
      k.ox += k.vx * dt;
      k.oz += k.vz * dt;
      k.oy += k.vy * dt;
      k.vy -= 18.0 * dt;
      k.rotX += k.spinX * dt;
      k.rotY += k.spinY * dt;
      if (k.oy <= 0) {
        k.oy = 0;
        k.vy = Math.abs(k.vy) * 0.42;
        k.vx *= 0.8;
        k.vz *= 0.8;
        k.spinX *= 0.72;
        k.spinY *= 0.72;
        if (k.vy < 0.8) k.vy = 0;
      }
      if (!agents.some((a) => a.id === id)) {
        this.knockStates.delete(id);
      }
    }

    // 4. Advance spark bursts
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.life -= dt;
      if (p.life <= 0) {
        this.group.remove(p.mesh);
        this.particles.splice(i, 1);
        continue;
      }
      p.mesh.position.x += p.vx * dt;
      p.mesh.position.y += p.vy * dt;
      p.mesh.position.z += p.vz * dt;
      p.vy -= 14 * dt;
      p.mesh.rotation.x += 6 * dt;
      p.mesh.rotation.y += 5 * dt;
      const s = Math.max(0.05, p.life / p.maxLife);
      p.mesh.scale.setScalar(s);
    }
  }

  private spawnBurst(x: number, y: number, z: number, intensity: number): void {
    const count = Math.round(7 + intensity * 8);
    // Cap total active particles for rock-solid FPS
    if (this.particles.length > 90) return;
    for (let i = 0; i < count; i++) {
      const mat = this.sparkMats[i % this.sparkMats.length];
      const mesh = new THREE.Mesh(this.sparkGeo, mat);
      mesh.position.set(x, y, z);
      const ang = (i / count) * Math.PI * 2 + Math.random() * 0.4;
      const spd = 4.5 + Math.random() * 7.5 * intensity;
      this.group.add(mesh);
      this.particles.push({
        mesh,
        vx: Math.cos(ang) * spd,
        vy: 3.5 + Math.random() * 6.5,
        vz: Math.sin(ang) * spd,
        life: 0.55 + Math.random() * 0.25,
        maxLife: 0.8,
      });
    }
  }

  public dispose(): void {
    this.sparkGeo.dispose();
    for (const m of this.sparkMats) m.dispose();
    this.particles = [];
    this.knockStates.clear();
  }
}
