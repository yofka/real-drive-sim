import type {
  RouteData,
  RouteFeature,
  RouteSample,
  SimulationConfig,
  TrafficAgent,
  VehicleState,
} from '../types/sim';
import {
  frenetToWorld,
  normalizeAngle,
  sampleRouteAtS,
} from '../services/geoProjection';

export type SignalColor = 'green' | 'yellow' | 'red';

export function getSignalColorAtTime(featureIndex: number, simTimeSec: number): SignalColor {
  const cycle = 44; // 22s green, 3.5s yellow, 18.5s red
  const phase = (simTimeSec + featureIndex * 11.7) % cycle;
  if (phase < 22) return 'green';
  if (phase < 25.5) return 'yellow';
  return 'red';
}

function hashSeed(n: number): number {
  const x = Math.sin(n * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
}

const CAR_COLORS = ['#d8dde6', '#2c3e50', '#5a6c7d', '#8c2d2d', '#1f4e79', '#c4a77d', '#3a5a40'];
const JACKET_COLORS = ['#1e3a5f', '#2d4a22', '#7c2d12', '#374151', '#1d4ed8', '#9f1239'];

interface SpawnSlot {
  id: string;
  s: number;
  kind: TrafficAgent['kind'];
  spawned: boolean;
  featureId?: string;
  dartOut?: boolean;
  side?: -1 | 1; // -1 = left (player lane side), +1 = right (opposite lane side)
}

export class TrafficSimulation {
  public agents: TrafficAgent[] = [];
  private slots: SpawnSlot[] = [];
  private route: RouteData;
  private config: SimulationConfig;
  private nextDynamicId = 1;
  private oncomingSpawnCooldown = 1.5;
  private leadSpawnCooldown = 1.2;
  private rearSpawnCooldown = 2.0;

  constructor(route: RouteData, config: SimulationConfig) {
    this.route = route;
    this.config = config;
    this.planHazardSlots();
  }

  private planHazardSlots(): void {
    const startS = this.config.segmentStartS;
    const endS = this.config.segmentEndS;
    const pedFactor = this.config.pedestrianCyclistDensity / 100;
    const trafficFactor = this.config.trafficDensity / 100;
    const hazardFactor = this.config.hazardFrequency / 100;

    // 1. Place waiting pedestrians at crosswalk features (randomly from LEFT or OPPOSITE RIGHT side!)
    for (let i = 0; i < this.route.features.length; i++) {
      const f = this.route.features[i];
      if (f.s < startS + 35 || f.s > endS - 20) continue;
      if (f.kind === 'crosswalk' && pedFactor > 0.08) {
        if (hashSeed(i * 31 + 7) < Math.min(0.95, 0.35 + pedFactor * 0.65)) {
          const sample = sampleRouteAtS(this.route.samples, f.s);
          const fromRight: -1 | 1 = hashSeed(i * 43 + 13) < 0.45 ? 1 : -1;
          this.slots.push({
            id: `slot_xwalk_${i}`,
            s: f.s,
            kind: sample.category === 'school_zone' ? 'student' : 'pedestrian',
            spawned: false,
            featureId: f.id,
            side: fromRight,
          });
        }
      }
      // Left-turn cyclist conflict near turn_left intersections
      if (f.kind === 'turn_left' && pedFactor > 0.15) {
        this.slots.push({
          id: `slot_turncyc_${i}`,
          s: Math.max(startS + 15, f.s - 38),
          kind: 'cyclist',
          spawned: false,
          featureId: f.id,
          side: -1,
        });
      }
    }

    // 2. Plan parked trucks/cars (both left side & occasional opposite right side) + cyclists
    const stepMeters = Math.max(95, 220 - Math.round((trafficFactor + hazardFactor) * 65));
    let slotIdx = 0;
    for (let s = startS + 85; s < endS - 75; s += stepMeters) {
      slotIdx++;
      const sample = sampleRouteAtS(this.route.samples, s);
      // Avoid placing parked vehicles directly on intersections/crosswalks
      const nearFeature = this.route.features.some((f) => Math.abs(f.s - s) < 28);
      if (nearFeature) continue;

      const r = hashSeed(slotIdx * 97 + Math.round(s));
      const parkedChance =
        sample.category === 'shopping'
          ? 0.55 + trafficFactor * 0.35
          : sample.category === 'residential' || sample.category === 'school_zone'
            ? 0.32 + trafficFactor * 0.35
            : 0.2 + trafficFactor * 0.25;

      if (r < parkedChance && trafficFactor > 0.05) {
        const isTruck = sample.category === 'shopping' ? r < parkedChance * 0.55 : r < parkedChance * 0.35;
        // ~30% of parked vehicles on wider roads sit on the opposite (right) side so oncoming cars dodge them!
        const side: -1 | 1 =
          sample.roadWidth >= 6.2 && hashSeed(slotIdx * 67 + 23) < 0.32 ? 1 : -1;
        this.slots.push({
          id: `slot_parked_${slotIdx}`,
          s,
          kind: isTruck ? 'parked_truck' : 'parked_car',
          spawned: false,
          side,
        });

        // Pair a cyclist approaching the parked vehicle so the cyclist swerves around it!
        if (pedFactor > 0.15 && hashSeed(slotIdx * 53 + 11) < 0.35 + hazardFactor * 0.55) {
          this.slots.push({
            id: `slot_swerve_cyc_${slotIdx}`,
            s: side < 0 ? Math.max(startS + 25, s - 34) : Math.min(endS - 25, s + 34),
            kind: 'cyclist',
            spawned: false,
            side,
          });
        }

        // Blind-spot pedestrian dart-out in front of parked car on higher hazard settings
        if (
          pedFactor > 0.2 &&
          hazardFactor > 0.25 &&
          hashSeed(slotIdx * 71 + 19) < hazardFactor * 0.52
        ) {
          this.slots.push({
            id: `slot_dart_ped_${slotIdx}`,
            s: side < 0 ? s + 4.5 : s - 4.5,
            kind: sample.category === 'school_zone' ? 'student' : 'pedestrian',
            spawned: false,
            dartOut: true,
            side,
          });
        }
      } else if (pedFactor > 0.12 && hashSeed(slotIdx * 131) < 0.4 + pedFactor * 0.45) {
        // Standalone cyclist or shoulder pedestrian/student (left or opposite right side)
        const isCyclist = hashSeed(slotIdx * 41) < 0.52;
        const side: -1 | 1 = hashSeed(slotIdx * 59 + 5) < 0.35 ? 1 : -1;
        this.slots.push({
          id: `slot_vuln_${slotIdx}`,
          s,
          kind: isCyclist ? 'cyclist' : sample.category === 'school_zone' ? 'student' : 'pedestrian',
          spawned: false,
          side,
        });
      }
    }

    // 3. Guarantee at least ONE intersection left-side bicycle dart-out event per drive!
    if (endS - startS >= 100) {
      const candidates = this.route.features.filter(
        (f) =>
          f.s >= startS + 45 &&
          f.s <= endS - 30 &&
          (f.kind === 'stop_sign' ||
            f.kind === 'traffic_signal' ||
            f.kind === 'crosswalk' ||
            f.kind === 'turn_left' ||
            f.kind === 'turn_right'),
      );
      const chosen =
        candidates.length > 0
          ? candidates[Math.floor(Math.random() * candidates.length)]
          : null;
      const dartS = chosen
        ? chosen.s
        : startS + Math.min(endS - startS - 35, Math.max(55, (endS - startS) * 0.42));
      this.slots.push({
        id: 'slot_dart_cyc_guaranteed',
        s: dartS,
        kind: 'cyclist',
        spawned: false,
        dartOut: true,
        side: -1,
        featureId: chosen?.id,
      });
    }
  }

  public getActiveSignalColor(feature: RouteFeature, simTimeSec: number): SignalColor {
    const idx = this.route.features.findIndex((f) => f.id === feature.id);
    return getSignalColorAtTime(Math.max(0, idx), simTimeSec);
  }

  public step(dt: number, simTimeSec: number, player: VehicleState): void {
    const clampedDt = Math.min(0.05, Math.max(0.001, dt));
    const samples = this.route.samples;
    const activeAhead = 280;
    const activeBehind = 85;

    // 1. Spawn planned slots entering the active window
    for (const slot of this.slots) {
      if (slot.spawned) continue;
      if (slot.s >= player.s - 20 && slot.s <= player.s + activeAhead) {
        slot.spawned = true;
        this.spawnFromSlot(slot);
      }
    }

    // 2. Dynamically spawn oncoming cars based on trafficDensity
    const trafficFactor = this.config.trafficDensity / 100;
    this.oncomingSpawnCooldown -= clampedDt;
    const oncomingCount = this.agents.filter((a) => a.kind === 'oncoming_car').length;
    const maxOncoming = Math.round(trafficFactor * 5);

    if (trafficFactor > 0.05 && this.oncomingSpawnCooldown <= 0 && oncomingCount < maxOncoming) {
      const spawnS = Math.min(this.config.segmentEndS - 10, player.s + 135 + Math.random() * 95);
      const spawnSmp = sampleRouteAtS(samples, spawnS);
      const playerSmp = sampleRouteAtS(samples, player.s);
      // NEVER spawn oncoming traffic on a oneway=yes carriageway (opposite flow is on its own separated road!)
      if (spawnS > player.s + 65 && !spawnSmp.oneway && !playerSmp.oneway) {
        this.spawnOncomingCar(spawnS);
        this.oncomingSpawnCooldown = Math.max(3.5, 13 - trafficFactor * 8.5);
      }
    }

    // 3. Dynamically spawn same-direction lead cars (車間距離) & rear/adjacent-lane cars (ミラー確認)
    this.leadSpawnCooldown -= clampedDt;
    const leadCount = this.agents.filter((a) => a.kind === 'lead_car').length;
    const maxLeads = Math.max(1, Math.round(trafficFactor * 3));
    if (
      trafficFactor >= 0.15 &&
      this.leadSpawnCooldown <= 0 &&
      leadCount < maxLeads &&
      this.config.segmentEndS - player.s > 90
    ) {
      const leadS = player.s + 42 + Math.random() * 55;
      const smp = sampleRouteAtS(samples, leadS);
      if (smp.roadWidth >= 5.8 || smp.oneway) {
        const lanesPerDir = smp.oneway
          ? Math.max(1, Math.min(5, smp.lanes))
          : Math.max(1, Math.floor(smp.lanes / 2));
        const laneIdx = leadCount % lanesPerDir;
        this.spawnLeadCar(leadS, laneIdx, lanesPerDir);
        this.leadSpawnCooldown = Math.max(4.5, 11 - trafficFactor * 5.5);
      }
    }

    this.rearSpawnCooldown -= clampedDt;
    const rearCount = this.agents.filter((a) => a.kind === 'rear_car').length;
    const maxRears = Math.max(1, Math.round(trafficFactor * 2));
    if (
      trafficFactor >= 0.15 &&
      this.rearSpawnCooldown <= 0 &&
      rearCount < maxRears &&
      player.s - this.config.segmentStartS > 32
    ) {
      const rearS = Math.max(this.config.segmentStartS + 4, player.s - 28 - Math.random() * 28);
      const smp = sampleRouteAtS(samples, rearS);
      if (smp.roadWidth >= 5.8 || smp.oneway) {
        const lanesPerDir = smp.oneway
          ? Math.max(1, Math.min(5, smp.lanes))
          : Math.max(1, Math.floor(smp.lanes / 2));
        // On multi-lane roads, spawn one car in an adjacent lane to overtake cleanly in the side mirrors!
        const laneIdx = lanesPerDir >= 2 ? (rearCount % 2 === 0 ? 1 : 0) : 0;
        this.spawnRearCar(rearS, laneIdx, lanesPerDir);
        this.rearSpawnCooldown = Math.max(5.5, 13 - trafficFactor * 6.5);
      }
    }

    // 4. Update all active agents
    const parkedVehicles = this.agents.filter(
      (a) => a.kind === 'parked_car' || a.kind === 'parked_truck',
    );

    for (const agent of this.agents) {
      this.updateAgent(agent, clampedDt, simTimeSec, player, parkedVehicles, samples);
    }

    // 5. Despawn agents far behind, beyond segment, or oncoming cars entering a oneway=yes section
    this.agents = this.agents.filter(
      (a) =>
        a.s >= player.s - activeBehind &&
        a.s <= this.config.segmentEndS + 60 &&
        !(a.kind === 'oncoming_car' && sampleRouteAtS(samples, a.s).oneway),
    );
  }

  private spawnFromSlot(slot: SpawnSlot): void {
    const sample = sampleRouteAtS(this.route.samples, slot.s);
    const halfRoad = sample.roadWidth / 2;

    const side = slot.side ?? -1;

    if (slot.kind === 'parked_truck' || slot.kind === 'parked_car') {
      const isTruck = slot.kind === 'parked_truck';
      const width = isTruck ? 1.82 : 1.62;
      const length = isTruck ? 5.0 : 4.15;
      // Tuck firmly left of left-lane midpoint (or right of right-lane midpoint for opposite side)
      const edgeOffset = halfRoad * 0.52 + width / 2;
      const d = side < 0 ? -edgeOffset : edgeOffset;
      const world = frenetToWorld(this.route.samples, slot.s, d);
      this.agents.push({
        id: slot.id,
        kind: slot.kind,
        x: world.x,
        z: world.z,
        heading: side < 0 ? world.heading : normalizeAngle(world.heading + Math.PI),
        s: slot.s,
        d,
        speed: 0,
        targetSpeed: 0,
        width,
        length,
        height: isTruck ? 2.65 : 1.52,
        color: isTruck ? '#f1f5f9' : CAR_COLORS[Math.floor(hashSeed(slot.s) * CAR_COLORS.length)],
        state: 'parked',
        hazardLights: true,
        brakeLights: false,
        blinker: 'none',
        waitTimer: 0,
        resolved: false,
        honked: false,
      });
      return;
    }

    if (slot.kind === 'cyclist') {
      if (slot.dartOut) {
        // Intersection left-side bicycle dart-out: waits just off left curb and dashes straight across!
        const startD = -halfRoad - 2.4;
        const world = frenetToWorld(this.route.samples, slot.s, startD);
        this.agents.push({
          id: slot.id,
          kind: 'cyclist',
          x: world.x,
          z: world.z,
          heading: normalizeAngle(world.heading + Math.PI / 2),
          s: slot.s,
          d: startD,
          speed: 0,
          targetSpeed: 4.5, // ~16 km/h dash across intersection
          width: 0.65,
          length: 1.75,
          height: 1.62,
          color: '#dc2626',
          state: 'darting_out',
          homeD: startD,
          crossDirection: 1,
          hazardLights: false,
          brakeLights: false,
          blinker: 'none',
          waitTimer: 0,
          resolved: false,
          honked: false,
        });
        return;
      }

      const d = side < 0 ? -halfRoad + 0.62 : halfRoad - 0.62;
      const world = frenetToWorld(this.route.samples, slot.s, d);
      this.agents.push({
        id: slot.id,
        kind: 'cyclist',
        x: world.x,
        z: world.z,
        heading: side < 0 ? world.heading : normalizeAngle(world.heading + Math.PI),
        s: slot.s,
        d,
        speed: 4.1, // ~15 km/h
        targetSpeed: 4.1,
        width: 0.65,
        length: 1.75,
        height: 1.62,
        color: JACKET_COLORS[Math.floor(hashSeed(slot.s * 3) * JACKET_COLORS.length)],
        state: 'cruising',
        crossDirection: side < 0 ? 1 : -1,
        hazardLights: false,
        brakeLights: false,
        blinker: 'none',
        waitTimer: 0,
        resolved: false,
        honked: false,
      });
      return;
    }

    // Pedestrian / student with randomized realistic crossing & dart-out psychology (from left OR opposite right!)
    const isCrosswalk = Boolean(slot.featureId);
    const isDartOut = Boolean(slot.dartOut);
    const crossDir: 1 | -1 = side > 0 ? -1 : 1;
    const startD = isCrosswalk
      ? side * (halfRoad + 0.55)
      : isDartOut
        ? side * (halfRoad - 0.35)
        : side * (halfRoad + 0.45);
    const world = frenetToWorld(this.route.samples, slot.s, startD);

    const roll = Math.random();
    let pedIntent: TrafficAgent['pedIntent'] = 'wait_for_stop';
    if (isDartOut) {
      if (roll < 0.35) pedIntent = 'assertive_cross';
      else if (roll < 0.65) pedIntent = 'hesitate_yield';
      else pedIntent = 'hesitate_then_go';
    } else if (isCrosswalk) {
      if (roll < 0.30) pedIntent = 'assertive_cross';
      else if (roll < 0.55) pedIntent = 'hesitate_yield';
      else if (roll < 0.80) pedIntent = 'hesitate_then_go';
      else pedIntent = 'wait_for_stop';
    }

    this.agents.push({
      id: slot.id,
      kind: slot.kind,
      x: world.x,
      z: world.z,
      heading:
        isCrosswalk || isDartOut
          ? normalizeAngle(world.heading + (crossDir > 0 ? Math.PI / 2 : -Math.PI / 2))
          : world.heading,
      s: slot.s,
      d: startD,
      speed: isCrosswalk || isDartOut ? 0 : 1.25,
      targetSpeed: 1.45,
      width: 0.55,
      length: 0.55,
      height: slot.kind === 'student' ? 1.62 : 1.68,
      color: slot.kind === 'student' ? '#1e293b' : JACKET_COLORS[Math.floor(hashSeed(slot.s * 7) * JACKET_COLORS.length)],
      state: isCrosswalk ? 'waiting_crosswalk' : isDartOut ? 'darting_out' : 'cruising',
      pedIntent,
      homeD: startD,
      hazardLights: false,
      brakeLights: false,
      blinker: 'none',
      crossDirection: crossDir,
      waitTimer: 0,
      resolved: false,
      honked: false,
    });
  }

  private spawnOncomingCar(s: number): void {
    const sample = sampleRouteAtS(this.route.samples, s);
    if (sample.oneway) return;
    const halfRoad = sample.roadWidth / 2;
    const d = Math.max(1.05, halfRoad * 0.52);
    const world = frenetToWorld(this.route.samples, s, d);
    const targetSpeed = Math.min(sample.speedLimit, 42) / 3.6;

    this.agents.push({
      id: `oncoming_${this.nextDynamicId++}`,
      kind: 'oncoming_car',
      x: world.x,
      z: world.z,
      heading: normalizeAngle(world.heading + Math.PI),
      s,
      d,
      speed: targetSpeed,
      targetSpeed,
      width: 1.72,
      length: 4.3,
      height: 1.54,
      color: CAR_COLORS[this.nextDynamicId % CAR_COLORS.length],
      state: 'cruising',
      hazardLights: false,
      brakeLights: false,
      blinker: 'none',
      waitTimer: 0,
      resolved: false,
      honked: false,
    });
  }

  private getSameDirLaneD(
    halfRoad: number,
    laneIdx: number,
    lanesPerDir: number,
    oneway = false,
  ): number {
    if (oneway) {
      const totalLanes = Math.max(1, lanesPerDir);
      const laneW = (halfRoad * 2) / totalLanes;
      const clampedIdx = Math.max(0, Math.min(totalLanes - 1, laneIdx));
      return -halfRoad + laneW * (clampedIdx + 0.5);
    }
    if (lanesPerDir <= 1) return -Math.max(1.1, halfRoad * 0.5);
    const laneW = halfRoad / lanesPerDir;
    const clampedIdx = Math.max(0, Math.min(lanesPerDir - 1, laneIdx));
    // laneIdx 0 = leftmost lane, laneIdx (lanesPerDir - 1) = rightmost lane nearest center
    return -halfRoad + laneW * (clampedIdx + 0.5);
  }

  private spawnLeadCar(s: number, laneIdx = 0, lanesPerDir = 1): void {
    const sample = sampleRouteAtS(this.route.samples, s);
    const halfRoad = sample.roadWidth / 2;
    const d = this.getSameDirLaneD(halfRoad, laneIdx, lanesPerDir, Boolean(sample.oneway));
    const world = frenetToWorld(this.route.samples, s, d);
    const targetSpeed = (sample.speedLimit * (0.82 + (laneIdx * 0.08))) / 3.6;

    this.agents.push({
      id: `lead_${this.nextDynamicId++}`,
      kind: 'lead_car',
      x: world.x,
      z: world.z,
      heading: world.heading,
      s,
      d,
      homeD: d,
      speed: targetSpeed,
      targetSpeed,
      width: 1.7,
      length: 4.2,
      height: 1.5,
      color: CAR_COLORS[this.nextDynamicId % CAR_COLORS.length],
      state: 'cruising',
      hazardLights: false,
      brakeLights: false,
      blinker: 'none',
      waitTimer: 0,
      resolved: false,
      honked: false,
    });
  }

  private spawnRearCar(s: number, laneIdx = 0, lanesPerDir = 1): void {
    const sample = sampleRouteAtS(this.route.samples, s);
    const halfRoad = sample.roadWidth / 2;
    const d = this.getSameDirLaneD(halfRoad, laneIdx, lanesPerDir, Boolean(sample.oneway));
    const world = frenetToWorld(this.route.samples, s, d);
    // Cars in the adjacent lane travel slightly faster so you see them approaching in your side mirror!
    const speedFactor = lanesPerDir >= 2 && laneIdx > 0 ? 1.02 : 0.9;
    const targetSpeed = (sample.speedLimit * speedFactor) / 3.6;

    this.agents.push({
      id: `rear_${this.nextDynamicId++}`,
      kind: 'rear_car',
      x: world.x,
      z: world.z,
      heading: world.heading,
      s,
      d,
      homeD: d,
      speed: Math.min(targetSpeed, 12),
      targetSpeed,
      width: 1.7,
      length: 4.2,
      height: 1.5,
      color: CAR_COLORS[(this.nextDynamicId + 2) % CAR_COLORS.length],
      state: 'cruising',
      hazardLights: false,
      brakeLights: false,
      blinker: 'none',
      waitTimer: 0,
      resolved: false,
      honked: false,
    });
  }

  private updateAgent(
    agent: TrafficAgent,
    dt: number,
    simTimeSec: number,
    player: VehicleState,
    parkedVehicles: TrafficAgent[],
    samples: RouteSample[],
  ): void {
    const sample = sampleRouteAtS(samples, agent.s);
    const halfRoad = sample.roadWidth / 2;

    if (agent.kind === 'parked_car' || agent.kind === 'parked_truck') {
      return;
    }

    if (agent.kind === 'cyclist') {
      // Guaranteed intersection left-side bicycle dart-out event!
      if (agent.state === 'darting_out') {
        const distAhead = agent.s - player.s;
        const playerSpeedKmh = Math.abs(player.speed) * 3.6;
        if (!agent.resolved && distAhead > 2.5 && distAhead < 28 && playerSpeedKmh > 5) {
          agent.speed = agent.targetSpeed;
          agent.d += agent.speed * dt;
          const w = frenetToWorld(samples, agent.s, agent.d);
          agent.x = w.x;
          agent.z = w.z;
          agent.heading = normalizeAngle(w.heading + Math.PI / 2);
          if (agent.d > halfRoad + 1.8) {
            agent.resolved = true;
            agent.state = 'cruising';
            agent.speed = 0;
          }
        }
        return;
      }

      const cycDir = agent.crossDirection ?? 1; // +1 = left lane going +s, -1 = right lane going -s
      if (cycDir > 0) {
        const blockingParked = parkedVehicles.find(
          (p) => p.d < 0 && p.s - agent.s > -4.5 && p.s - agent.s < 18,
        );
        const baseD = -halfRoad + 0.62;
        const targetD = blockingParked
          ? Math.min(-0.15, blockingParked.d + blockingParked.width / 2 + 0.72)
          : baseD;
        agent.state = blockingParked ? 'swerving_around_parked' : 'cruising';

        agent.d += (targetD - agent.d) * Math.min(1, dt * 2.8);
        agent.s += agent.speed * dt;
        const w = frenetToWorld(samples, agent.s, agent.d);
        agent.x = w.x;
        agent.z = w.z;
        agent.heading = w.heading;
      } else {
        const blockingParked = parkedVehicles.find(
          (p) => p.d > 0 && agent.s - p.s > -4.5 && agent.s - p.s < 18,
        );
        const baseD = halfRoad - 0.62;
        const targetD = blockingParked
          ? Math.max(0.15, blockingParked.d - blockingParked.width / 2 - 0.72)
          : baseD;
        agent.state = blockingParked ? 'swerving_around_parked' : 'cruising';

        agent.d += (targetD - agent.d) * Math.min(1, dt * 2.8);
        agent.s = Math.max(0, agent.s - agent.speed * dt);
        const w = frenetToWorld(samples, agent.s, agent.d);
        agent.x = w.x;
        agent.z = w.z;
        agent.heading = normalizeAngle(w.heading + Math.PI);
      }
      return;
    }

    if (agent.kind === 'pedestrian' || agent.kind === 'student') {
      const distAhead = agent.s - player.s;
      const playerSpeedKmh = Math.abs(player.speed) * 3.6;
      const intent = agent.pedIntent ?? 'wait_for_stop';
      const dir = agent.crossDirection ?? 1;
      const homeD = agent.homeD ?? (dir > 0 ? -halfRoad - 0.55 : halfRoad + 0.55);
      const hesitateLineD = dir > 0 ? -halfRoad + 0.95 : halfRoad - 0.95;

      const syncPedWorld = (facingOffsetRad: number) => {
        const w = frenetToWorld(samples, agent.s, agent.d);
        agent.x = w.x;
        agent.z = w.z;
        agent.heading = normalizeAngle(w.heading + facingOffsetRad);
      };

      // 1. Crosswalk waiting trigger
      if (agent.state === 'waiting_crosswalk') {
        if (intent === 'assertive_cross') {
          if (distAhead > 4 && distAhead < 36) {
            agent.state = 'crossing';
          }
        } else if (intent === 'hesitate_yield' || intent === 'hesitate_then_go') {
          if (distAhead > 5 && distAhead < 32) {
            agent.state = 'crossing';
          }
        } else {
          if (distAhead > 2.5 && distAhead < 24 && playerSpeedKmh < 9.0) {
            agent.state = 'crossing';
          }
        }
        return;
      }

      // 2. Blind-spot dart-out trigger (from behind parked vehicle / wall on left OR opposite right)
      if (agent.state === 'darting_out') {
        if (!agent.resolved && distAhead > 5 && distAhead < 28 && playerSpeedKmh > 6) {
          agent.d += dir * 1.65 * dt;
          syncPedWorld(dir > 0 ? Math.PI / 2 : -Math.PI / 2);

          if (intent === 'assertive_cross') {
            if (dir > 0 ? agent.d > halfRoad + 1.1 : agent.d < -halfRoad - 1.1) {
              agent.resolved = true;
              agent.state = 'cruising';
              agent.speed = 0.25;
            }
          } else if (
            dir > 0 ? agent.d >= -halfRoad + 1.35 : agent.d <= halfRoad - 1.35
          ) {
            agent.state = 'hesitating';
            agent.waitTimer = 0;
            syncPedWorld(Math.PI);
          }
        }
        return;
      }

      // 3. Initial crossing movement (may transition into hesitation for hesitate_* personalities)
      if (agent.state === 'crossing') {
        agent.d += dir * 1.48 * dt;
        syncPedWorld(dir > 0 ? Math.PI / 2 : -Math.PI / 2);

        const pastHesitate =
          dir > 0 ? agent.d >= hesitateLineD : agent.d <= hesitateLineD;
        if (
          (intent === 'hesitate_yield' || intent === 'hesitate_then_go') &&
          !agent.resolved &&
          pastHesitate &&
          distAhead > 4 &&
          distAhead < 28
        ) {
          agent.state = 'hesitating';
          agent.waitTimer = 0;
          syncPedWorld(Math.PI);
          return;
        }

        if (Math.abs(agent.d) > halfRoad + 1.1) {
          agent.resolved = true;
          agent.state = 'cruising';
          agent.speed = 0.2;
        }
        return;
      }

      // 4. Hesitating (looking at player car, deciding whether to retreat or resume crossing!)
      if (agent.state === 'hesitating') {
        agent.waitTimer += dt;
        syncPedWorld(Math.PI);

        if (intent === 'hesitate_yield') {
          if (agent.waitTimer >= 0.95 || (distAhead < 11 && playerSpeedKmh > 18)) {
            agent.state = 'retreating';
          }
        } else {
          if ((playerSpeedKmh < 18 && agent.waitTimer >= 0.45) || agent.waitTimer >= 1.1) {
            agent.state = 'resuming_cross';
          }
        }
        return;
      }

      // 5. Politely retreating back off the lane
      if (agent.state === 'retreating') {
        agent.d -= dir * 1.25 * dt;
        syncPedWorld(dir > 0 ? -Math.PI / 2 : Math.PI / 2);
        const reachedHome = dir > 0 ? agent.d <= homeD : agent.d >= homeD;
        if (reachedHome) {
          agent.d = homeD;
          agent.state = 'yielded_to_car';
          agent.resolved = true;
          syncPedWorld(Math.PI);
        }
        return;
      }

      // 6. Yielded to car (waits politely at curb until car passes)
      if (agent.state === 'yielded_to_car') {
        syncPedWorld(Math.PI);
        return;
      }

      // 7. Resuming cross briskly ("oh, they're waiting for me!") all the way across!
      if (agent.state === 'resuming_cross') {
        agent.d += dir * 1.85 * dt;
        syncPedWorld(dir > 0 ? Math.PI / 2 : -Math.PI / 2);
        if (Math.abs(agent.d) > halfRoad + 1.1) {
          agent.resolved = true;
          agent.state = 'cruising';
          agent.speed = 0.25;
        }
        return;
      }

      // 8. Shoulder walking
      agent.s += agent.speed * dt;
      syncPedWorld(0);
      return;
    }

    if (agent.kind === 'oncoming_car') {
      const ds = agent.s - player.s;
      const isNarrow = sample.roadWidth < 5.7;
      const playerPulledLeft = player.d < -halfRoad + 1.4;
      const playerSlowed = Math.abs(player.speed) * 3.6 < 16;
      const playerPassingParked = parkedVehicles.some(
        (p) =>
          p.d < 0 &&
          p.s > player.s - 10 &&
          p.s < agent.s + 6 &&
          Math.abs(p.s - player.s) < 34,
      );
      const playerOutTowardCenter = player.d > -halfRoad * 0.44;

      // Oncoming car ALSO detects & swerves around parked cars or cyclists on its own (right) side!
      const oncomingObstacle = this.agents.find((o) => {
        if (o.id === agent.id || o.d <= 0) return false;
        if (o.kind !== 'parked_car' && o.kind !== 'parked_truck' && o.kind !== 'cyclist') return false;
        const aheadForOncoming = agent.s - o.s;
        return aheadForOncoming > -3.5 && aheadForOncoming < 26;
      });

      let desiredSpeed = agent.targetSpeed;
      let desiredD = Math.max(1.0, halfRoad * 0.52);

      if (oncomingObstacle) {
        const clearD = oncomingObstacle.d - oncomingObstacle.width / 2 - agent.width / 2 - 0.55;
        desiredD = Math.max(-0.25, Math.min(desiredD, clearD));
        desiredSpeed = Math.min(desiredSpeed, 4.4);
        agent.state = 'yielding';
        // If player is right alongside while oncoming wants to swing wide, oncoming slows/stops cooperatively
        if (ds > -4 && ds < 22 && player.d > -halfRoad * 0.65) {
          desiredSpeed = ds < 14 ? 0 : 1.8;
        }
      } else if (ds > 0 && ds < 56 && (playerPassingParked || playerOutTowardCenter)) {
        // Polite Japanese yielding when player passes a parked vehicle or swings toward center
        desiredD = Math.min(halfRoad - agent.width / 2 - 0.1, Math.max(desiredD, halfRoad * 0.65));
        agent.state = 'yielding';
        if (playerOutTowardCenter && ds < 26) {
          desiredSpeed = ds < 17 ? 0 : 1.6;
        } else if (playerPassingParked && ds < 48) {
          desiredSpeed = Math.min(desiredSpeed, ds < 28 ? 2.6 : 4.2);
        } else {
          desiredSpeed = Math.min(desiredSpeed, 4.5);
        }
      } else if (isNarrow && ds > 0 && ds < 42) {
        desiredD = halfRoad - agent.width / 2 - 0.12;
        if (playerPulledLeft && playerSlowed) {
          agent.state = 'yielding';
          desiredSpeed = Math.min(desiredSpeed, 4.2);
        } else if (ds < 18 && player.d > -halfRoad + 1.55) {
          agent.state = 'braking_hard';
          desiredSpeed = 0;
          agent.honked = true;
        }
      } else {
        agent.state = 'cruising';
      }

      const accel = desiredSpeed < agent.speed ? 7.0 : 2.5;
      agent.brakeLights = desiredSpeed < agent.speed - 0.6 || desiredSpeed === 0;
      if (Math.abs(desiredSpeed - agent.speed) <= accel * dt) {
        agent.speed = desiredSpeed;
      } else {
        agent.speed += Math.sign(desiredSpeed - agent.speed) * accel * dt;
      }
      agent.d += (desiredD - agent.d) * Math.min(1, dt * 3.0);
      agent.s -= agent.speed * dt;
      const w = frenetToWorld(samples, Math.max(0, agent.s), agent.d);
      agent.x = w.x;
      agent.z = w.z;
      agent.heading = normalizeAngle(w.heading + Math.PI);
      return;
    }

    if (agent.kind === 'lead_car' || agent.kind === 'rear_car') {
      const isRear = agent.kind === 'rear_car';
      const baseLaneD = agent.homeD ?? -Math.max(1.1, halfRoad * 0.5);
      let desiredSpeed = agent.targetSpeed > 0 ? agent.targetSpeed : (sample.speedLimit * 0.88) / 3.6;
      agent.hazardLights = false;

      // Check upcoming red traffic signal
      const nearRedSignal = this.route.features.find((f, idx) => {
        if (f.kind !== 'traffic_signal') return false;
        const dist = f.s - agent.s;
        return dist > 3 && dist < 24 && getSignalColorAtTime(idx, simTimeSec) !== 'green';
      });

      if (nearRedSignal) {
        desiredSpeed = 0;
        agent.state = 'stopped_for_signal';
      } else {
        // Keep safe following gap to any same-lane car ahead (including player for rear_car!)
        const sameLaneAhead = this.agents.find((o) => {
          if (o.id === agent.id) return false;
          if (o.kind !== 'lead_car' && o.kind !== 'rear_car') return false;
          const dsAhead = o.s - agent.s;
          return dsAhead > 0 && dsAhead < 22 && Math.abs(o.d - agent.d) < 1.8;
        });

        const playerAheadDist = player.s - agent.s;
        const playerSameLane = Math.abs(player.d - agent.d) < 1.85;

        if (isRear && playerSameLane && playerAheadDist > 0 && playerAheadDist < 24) {
          // Maintain realistic room-mirror following gap behind player (never ram from behind!)
          if (playerAheadDist < 12) {
            desiredSpeed = Math.max(0, player.speed * 0.7);
            agent.state = 'yielding';
          } else {
            desiredSpeed = Math.min(desiredSpeed, Math.max(0, player.speed * 0.96));
            agent.state = 'cruising';
          }
        } else if (sameLaneAhead) {
          const dist = sameLaneAhead.s - agent.s;
          desiredSpeed = dist < 11 ? 0 : Math.min(desiredSpeed, Math.max(0, sameLaneAhead.speed * 0.88));
          agent.state = 'yielding';
        } else if (!isRear) {
          // Occasional sudden hazard braking if player is following closely & hazardFrequency > 35
          const hazardFreq = this.config.hazardFrequency / 100;
          const gap = agent.s - player.s;
          if (hazardFreq > 0.35 && gap > 14 && gap < 38 && Math.sin(simTimeSec * 0.35) > 0.92) {
            agent.state = 'braking_hard';
            desiredSpeed = 1.0;
            agent.hazardLights = true;
          } else {
            agent.state = 'cruising';
          }
        } else {
          agent.state = 'cruising';
        }
      }

      // Avoid colliding with parked vehicles by shifting gently right
      const parkedAhead = parkedVehicles.find(
        (p) => p.d < 0 && p.s - agent.s > -3 && p.s - agent.s < 24 && Math.abs(p.d - baseLaneD) < 1.9,
      );
      const targetD = parkedAhead
        ? Math.min(halfRoad * -0.1, parkedAhead.d + parkedAhead.width / 2 + agent.width / 2 + 0.5)
        : baseLaneD;
      agent.d += (targetD - agent.d) * Math.min(1, dt * 2.5);

      const accel = desiredSpeed < agent.speed ? 6.5 : 2.3;
      agent.brakeLights = desiredSpeed < agent.speed - 0.6 || desiredSpeed < 0.2;
      if (Math.abs(desiredSpeed - agent.speed) <= accel * dt) {
        agent.speed = desiredSpeed;
      } else {
        agent.speed += Math.sign(desiredSpeed - agent.speed) * accel * dt;
      }
      agent.s += agent.speed * dt;
      const w = frenetToWorld(samples, Math.min(this.route.totalLengthMeters, agent.s), agent.d);
      agent.x = w.x;
      agent.z = w.z;
      agent.heading = w.heading;
    }
  }
}
