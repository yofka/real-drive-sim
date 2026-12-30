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
}

export class TrafficSimulation {
  public agents: TrafficAgent[] = [];
  private slots: SpawnSlot[] = [];
  private route: RouteData;
  private config: SimulationConfig;
  private nextDynamicId = 1;
  private oncomingSpawnCooldown = 1.5;
  private leadCarSpawned = false;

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

    // 1. Place waiting pedestrians at crosswalk features
    for (let i = 0; i < this.route.features.length; i++) {
      const f = this.route.features[i];
      if (f.s < startS + 35 || f.s > endS - 20) continue;
      if (f.kind === 'crosswalk' && pedFactor > 0.08) {
        if (hashSeed(i * 31 + 7) < Math.min(0.95, 0.35 + pedFactor * 0.65)) {
          const sample = sampleRouteAtS(this.route.samples, f.s);
          this.slots.push({
            id: `slot_xwalk_${i}`,
            s: f.s,
            kind: sample.category === 'school_zone' ? 'student' : 'pedestrian',
            spawned: false,
            featureId: f.id,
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
        });
      }
    }

    // 2. Plan parked trucks/cars + trailing cyclists (to trigger realistic swerve-around-parked!)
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
        this.slots.push({
          id: `slot_parked_${slotIdx}`,
          s,
          kind: isTruck ? 'parked_truck' : 'parked_car',
          spawned: false,
        });

        // Pair a cyclist approaching the parked vehicle so the cyclist swerves right!
        if (pedFactor > 0.15 && hashSeed(slotIdx * 53 + 11) < 0.35 + hazardFactor * 0.55) {
          this.slots.push({
            id: `slot_swerve_cyc_${slotIdx}`,
            s: Math.max(startS + 25, s - 34),
            kind: 'cyclist',
            spawned: false,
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
            s: s + 4.5,
            kind: sample.category === 'school_zone' ? 'student' : 'pedestrian',
            spawned: false,
            dartOut: true,
          });
        }
      } else if (pedFactor > 0.12 && hashSeed(slotIdx * 131) < 0.4 + pedFactor * 0.45) {
        // Standalone cyclist or shoulder pedestrian/student
        const isCyclist = hashSeed(slotIdx * 41) < 0.52;
        this.slots.push({
          id: `slot_vuln_${slotIdx}`,
          s,
          kind: isCyclist ? 'cyclist' : sample.category === 'school_zone' ? 'student' : 'pedestrian',
          spawned: false,
        });
      }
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
      if (spawnS > player.s + 65) {
        this.spawnOncomingCar(spawnS);
        this.oncomingSpawnCooldown = Math.max(3.5, 13 - trafficFactor * 8.5);
      }
    }

    // 3. Optionally spawn a lead car ahead on arterial/shopping roads
    if (!this.leadCarSpawned && trafficFactor >= 0.25 && this.config.segmentEndS - player.s > 250) {
      const leadS = player.s + 55;
      const smp = sampleRouteAtS(samples, leadS);
      if (smp.roadWidth >= 6.0) {
        this.leadCarSpawned = true;
        this.spawnLeadCar(leadS);
      }
    }

    // 4. Update all active agents
    const parkedVehicles = this.agents.filter(
      (a) => a.kind === 'parked_car' || a.kind === 'parked_truck',
    );

    for (const agent of this.agents) {
      this.updateAgent(agent, clampedDt, simTimeSec, player, parkedVehicles, samples);
    }

    // 5. Despawn agents far behind or beyond segment
    this.agents = this.agents.filter(
      (a) => a.s >= player.s - activeBehind && a.s <= this.config.segmentEndS + 60,
    );
  }

  private spawnFromSlot(slot: SpawnSlot): void {
    const sample = sampleRouteAtS(this.route.samples, slot.s);
    const halfRoad = sample.roadWidth / 2;

    if (slot.kind === 'parked_truck' || slot.kind === 'parked_car') {
      const isTruck = slot.kind === 'parked_truck';
      const width = isTruck ? 1.82 : 1.62;
      const length = isTruck ? 5.0 : 4.15;
      // Tuck firmly left of the left-lane midpoint (-halfRoad * 0.5) so the right half stays clear for passing
      const maxRightEdge = -halfRoad * 0.52;
      const d = maxRightEdge - width / 2;
      const world = frenetToWorld(this.route.samples, slot.s, d);
      this.agents.push({
        id: slot.id,
        kind: slot.kind,
        x: world.x,
        z: world.z,
        heading: world.heading,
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
      const d = -halfRoad + 0.62;
      const world = frenetToWorld(this.route.samples, slot.s, d);
      this.agents.push({
        id: slot.id,
        kind: 'cyclist',
        x: world.x,
        z: world.z,
        heading: world.heading,
        s: slot.s,
        d,
        speed: 4.1, // ~15 km/h
        targetSpeed: 4.1,
        width: 0.65,
        length: 1.75,
        height: 1.62,
        color: JACKET_COLORS[Math.floor(hashSeed(slot.s * 3) * JACKET_COLORS.length)],
        state: 'cruising',
        hazardLights: false,
        brakeLights: false,
        blinker: 'none',
        waitTimer: 0,
        resolved: false,
        honked: false,
      });
      return;
    }

    // Pedestrian / student with randomized realistic crossing & dart-out psychology!
    const isCrosswalk = Boolean(slot.featureId);
    const isDartOut = Boolean(slot.dartOut);
    const startD = isCrosswalk
      ? -halfRoad - 0.55
      : isDartOut
        ? -halfRoad + 0.35
        : -halfRoad - 0.45;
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
      heading: isCrosswalk || isDartOut ? normalizeAngle(world.heading + Math.PI / 2) : world.heading,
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
      crossDirection: 1,
      waitTimer: 0,
      resolved: false,
      honked: false,
    });
  }

  private spawnOncomingCar(s: number): void {
    const sample = sampleRouteAtS(this.route.samples, s);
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

  private spawnLeadCar(s: number): void {
    const sample = sampleRouteAtS(this.route.samples, s);
    const halfRoad = sample.roadWidth / 2;
    const d = -Math.max(1.1, halfRoad * 0.5);
    const world = frenetToWorld(this.route.samples, s, d);
    const targetSpeed = (sample.speedLimit * 0.86) / 3.6;

    this.agents.push({
      id: `lead_${this.nextDynamicId++}`,
      kind: 'lead_car',
      x: world.x,
      z: world.z,
      heading: world.heading,
      s,
      d,
      speed: targetSpeed,
      targetSpeed,
      width: 1.7,
      length: 4.2,
      height: 1.5,
      color: '#475569',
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
      // Check if there is a parked vehicle ahead within 18m -> swerve right into carriageway!
      const blockingParked = parkedVehicles.find(
        (p) => p.s - agent.s > -4.5 && p.s - agent.s < 18,
      );
      const baseD = -halfRoad + 0.62;
      const targetD = blockingParked ? Math.min(-0.15, blockingParked.d + blockingParked.width / 2 + 0.72) : baseD;
      agent.state = blockingParked ? 'swerving_around_parked' : 'cruising';

      agent.d += (targetD - agent.d) * Math.min(1, dt * 2.8);
      agent.s += agent.speed * dt;
      const w = frenetToWorld(samples, agent.s, agent.d);
      agent.x = w.x;
      agent.z = w.z;
      agent.heading = w.heading;
      return;
    }

    if (agent.kind === 'pedestrian' || agent.kind === 'student') {
      const distAhead = agent.s - player.s;
      const playerSpeedKmh = Math.abs(player.speed) * 3.6;
      const intent = agent.pedIntent ?? 'wait_for_stop';
      const homeD = agent.homeD ?? -halfRoad - 0.55;
      const dir = agent.crossDirection ?? 1;
      const hesitateLineD = -halfRoad + 0.95; // stepped ~1m into left edge

      const syncPedWorld = (facingOffsetRad: number) => {
        const w = frenetToWorld(samples, agent.s, agent.d);
        agent.x = w.x;
        agent.z = w.z;
        agent.heading = normalizeAngle(w.heading + facingOffsetRad);
      };

      // 1. Crosswalk waiting trigger
      if (agent.state === 'waiting_crosswalk') {
        if (intent === 'assertive_cross') {
          // Steps out and commits to crossing as car approaches (< 36m) without waiting for full stop!
          if (distAhead > 4 && distAhead < 36) {
            agent.state = 'crossing';
          }
        } else if (intent === 'hesitate_yield' || intent === 'hesitate_then_go') {
          // Starts stepping into crosswalk when car is within 32m, then notices car and hesitates
          if (distAhead > 5 && distAhead < 32) {
            agent.state = 'crossing';
          }
        } else {
          // Polite wait_for_stop: crosses once car yields (< 9 km/h)
          if (distAhead > 2.5 && distAhead < 24 && playerSpeedKmh < 9.0) {
            agent.state = 'crossing';
          }
        }
        return;
      }

      // 2. Blind-spot dart-out trigger (from behind parked vehicle / wall)
      if (agent.state === 'darting_out') {
        if (!agent.resolved && distAhead > 5 && distAhead < 28 && playerSpeedKmh > 6) {
          agent.d += dir * 1.65 * dt;
          syncPedWorld(dir > 0 ? Math.PI / 2 : -Math.PI / 2);

          if (intent === 'assertive_cross') {
            // Commits to crossing ALL the way across the road!
            if (agent.d > halfRoad + 1.1) {
              agent.resolved = true;
              agent.state = 'cruising';
              agent.speed = 0.25;
            }
          } else if (agent.d >= -halfRoad + 1.35) {
            // Peeks out past the parked vehicle, sees our car, and enters hesitation!
            agent.state = 'hesitating';
            agent.waitTimer = 0;
            syncPedWorld(Math.PI); // turns to face approaching car
          }
        }
        return;
      }

      // 3. Initial crossing movement (may transition into hesitation for hesitate_* personalities)
      if (agent.state === 'crossing') {
        agent.d += dir * 1.48 * dt;
        syncPedWorld(dir > 0 ? Math.PI / 2 : -Math.PI / 2);

        if (
          (intent === 'hesitate_yield' || intent === 'hesitate_then_go') &&
          !agent.resolved &&
          agent.d >= hesitateLineD &&
          distAhead > 4 &&
          distAhead < 28
        ) {
          // Notices our approaching car right after stepping off curb -> pauses & looks at us!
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
        syncPedWorld(Math.PI); // faces approaching car

        if (intent === 'hesitate_yield') {
          // After ~0.95s hesitation (or if car keeps coming fast), politely retreats back to curb
          if (agent.waitTimer >= 0.95 || (distAhead < 11 && playerSpeedKmh > 18)) {
            agent.state = 'retreating';
          }
        } else {
          // hesitate_then_go: if player slows down (< 18 km/h) OR after ~1.05s thinking car is yielding,
          // suddenly resumes crossing briskly all the way across!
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
        if (agent.d <= homeD) {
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
          p.s > player.s - 10 &&
          p.s < agent.s + 6 &&
          Math.abs(p.s - player.s) < 34,
      );
      const playerOutTowardCenter = player.d > -halfRoad * 0.44;

      let desiredSpeed = agent.targetSpeed;
      let desiredD = Math.max(1.0, halfRoad * 0.52);

      if (ds > 0 && ds < 56 && (playerPassingParked || playerOutTowardCenter)) {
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
          // Cooperative Japanese narrow-street passing!
          agent.state = 'yielding';
          desiredSpeed = Math.min(desiredSpeed, 4.2); // slow cautious crawl ~15km/h
        } else if (ds < 18 && player.d > -halfRoad + 1.55) {
          // Player didn't yield -> oncoming car brakes hard & honks!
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

    if (agent.kind === 'lead_car') {
      // Lead car respects red lights and occasionally brakes suddenly when hazardFrequency is high
      let desiredSpeed = (sample.speedLimit * 0.88) / 3.6;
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
      }

      // Avoid colliding with parked vehicles by shifting slightly right
      const parkedAhead = parkedVehicles.find((p) => p.s - agent.s > -3 && p.s - agent.s < 24);
      const targetD = parkedAhead ? 0.25 : -Math.max(1.1, halfRoad * 0.5);
      agent.d += (targetD - agent.d) * Math.min(1, dt * 2.5);

      const accel = desiredSpeed < agent.speed ? 6.2 : 2.2;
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
