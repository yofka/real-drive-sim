import type {
  RouteData,
  RouteFeature,
  RouteSample,
  SimulationConfig,
  SurroundingRoadWay,
  TrafficAgent,
  VehicleState,
} from '../types/sim';
import {
  forwardFromHeading,
  frenetToWorld,
  normalizeAngle,
  rightFromHeading,
  sampleRouteAtS,
} from '../services/geoProjection';

export type SignalColor = 'green' | 'yellow' | 'red';

export interface OppositeCarriagewayInfo {
  /** Lateral offset (+right of ego centerline, meters) to the center of the separated opposite carriageway */
  centerD: number;
  roadWidth: number;
  lanes: number;
}

/**
 * Pure helper: find the physically separated parallel opposite carriageway
 * (`SurroundingRoadWay` with `isOppositeCarriageway === true`) at route station `s`.
 * Returns null if no separated opposite carriageway runs alongside `s`.
 */
export function findOppositeCarriagewayAtS(
  samples: RouteSample[],
  surroundingRoads: SurroundingRoadWay[] | undefined,
  s: number,
): OppositeCarriagewayInfo | null {
  if (!surroundingRoads || surroundingRoads.length === 0 || samples.length === 0) {
    return null;
  }
  const smp = sampleRouteAtS(samples, s);
  const fwd = forwardFromHeading(smp.heading);
  const right = rightFromHeading(smp.heading);
  const minRight = smp.roadWidth * 0.5 + 1.5;

  let best: OppositeCarriagewayInfo | null = null;
  let bestFErr = Infinity;
  let bestCenterD = Infinity;

  for (let rIdx = 0; rIdx < surroundingRoads.length; rIdx++) {
    const road = surroundingRoads[rIdx];
    if (!road.isOppositeCarriageway || road.points.length < 2) continue;

    for (let i = 0; i < road.points.length - 1; i++) {
      const a = road.points[i];
      const b = road.points[i + 1];
      const fA = (a.x - smp.x) * fwd.fx + (a.z - smp.z) * fwd.fz;
      const rA = (a.x - smp.x) * right.rx + (a.z - smp.z) * right.rz;
      const fB = (b.x - smp.x) * fwd.fx + (b.z - smp.z) * fwd.fz;
      const rB = (b.x - smp.x) * right.rx + (b.z - smp.z) * right.rz;

      let fErr: number;
      let centerD: number;
      if ((fA <= 0 && fB >= 0) || (fB <= 0 && fA >= 0)) {
        const span = fB - fA;
        const t = Math.abs(span) > 1e-4 ? -fA / span : 0.5;
        centerD = rA + (rB - rA) * t;
        fErr = 0;
      } else {
        const absA = Math.abs(fA);
        const absB = Math.abs(fB);
        fErr = Math.min(absA, absB);
        if (fErr > 10) continue;
        centerD = absA <= absB ? rA : rB;
      }

      if (centerD <= minRight || centerD > 36) continue;
      if (fErr < bestFErr - 0.5 || (Math.abs(fErr - bestFErr) <= 0.5 && centerD < bestCenterD)) {
        bestFErr = fErr;
        bestCenterD = centerD;
        best = {
          centerD,
          roadWidth: Math.max(3.2, road.roadWidth),
          lanes: Math.max(1, Math.min(5, road.lanes || 2)),
        };
      }
    }
  }

  return best;
}

/**
 * Pure helper: compute lateral Frenet `d` for a same-direction vehicle lane.
 * - On `oneway=true`: all `lanes` span `[-halfRoad, +halfRoad]`.
 * - On `oneway=false`: same-direction lanes span `[-halfRoad, 0]`.
 */
export function computeSameDirLaneD(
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

/**
 * Pure helper: compute lateral Frenet `d` for an oncoming vehicle.
 * - When a physically separated opposite carriageway (`opp`) exists across a median:
 *   places the vehicle strictly inside the opposite carriageway's lanes (never on ego lanes!).
 * - When `sample.oneway` is true with NO separated opposite carriageway: returns `null`.
 * - When undivided 2-way (`oneway=false`): places the vehicle squarely in the center of one
 *   of the oncoming lanes on `(0, +halfRoad]` (supports 2, 4, and 6-lane roads).
 */
export function computeOncomingLaneD(
  sample: RouteSample,
  opp: OppositeCarriagewayInfo | null,
  laneIdx = 0,
): number | null {
  if (opp) {
    const oppHalf = opp.roadWidth * 0.5;
    const oppLanes = Math.max(1, opp.lanes);
    const oppLaneW = opp.roadWidth / oppLanes;
    const clampedIdx = Math.max(0, Math.min(oppLanes - 1, laneIdx));
    // In Japan, oncoming vehicles travel in -s and keep to their left (= our far right edge)
    return opp.centerD + oppHalf - oppLaneW * (clampedIdx + 0.5);
  }
  if (sample.oneway) return null;

  const halfRoad = sample.roadWidth * 0.5;
  const oppLanes = Math.max(1, Math.floor(sample.lanes / 2));
  if (oppLanes <= 1) {
    return Math.max(1.05, halfRoad * 0.52);
  }
  const laneW = halfRoad / oppLanes;
  const clampedIdx = Math.max(0, Math.min(oppLanes - 1, laneIdx));
  return halfRoad - laneW * (clampedIdx + 0.5);
}

/**
 * Pure helper: tuck parked cars/trucks cleanly against the outer curb regardless of lane count.
 */
export function computeParkedVehicleD(
  halfRoad: number,
  vehicleWidth: number,
  side: -1 | 1,
): number {
  const curbTucked = Math.max(0.95, halfRoad - vehicleWidth * 0.5 - 0.22);
  const legacyNarrow = halfRoad * 0.52 + vehicleWidth * 0.5;
  // On wide multi-lane roads (halfRoad > 3.6m), always tuck against outer curb instead of middle lane
  const offset = halfRoad > 3.6 ? curbTucked : Math.min(curbTucked, legacyNarrow);
  return side < 0 ? -offset : offset;
}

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
        // On oneway=true (dual-carriageway) roads, NEVER park backwards along the central median (side=+1)!
        // On undivided 2-way roads, ~30% of parked vehicles sit on the opposite (right) curb so oncoming cars dodge them.
        const side: -1 | 1 =
          !sample.oneway && sample.roadWidth >= 6.2 && hashSeed(slotIdx * 67 + 23) < 0.32 ? 1 : -1;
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
        // Standalone cyclist or shoulder pedestrian/student
        const isCyclist = hashSeed(slotIdx * 41) < 0.52;
        const hasSeparatedOpp = sample.oneway
          ? findOppositeCarriagewayAtS(this.route.samples, this.route.surroundingRoads, s) !== null
          : false;
        // On oneway=true: mid-block pedestrians stay on left sidewalk (-1); oncoming cyclists (+1)
        // ONLY spawn when a physically separated opposite carriageway exists across the median!
        const allowOppositeSide = sample.oneway ? isCyclist && hasSeparatedOpp : true;
        const side: -1 | 1 = allowOppositeSide && hashSeed(slotIdx * 59 + 5) < 0.35 ? 1 : -1;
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
      if (spawnS > player.s + 65) {
        if (spawnSmp.oneway) {
          // On oneway=true dual carriageways, spawn oncoming traffic ONLY on the separated opposite road!
          const opp = findOppositeCarriagewayAtS(samples, this.route.surroundingRoads, spawnS);
          if (opp) {
            const laneIdx = oncomingCount % opp.lanes;
            this.spawnOncomingCar(spawnS, laneIdx, opp);
            this.oncomingSpawnCooldown = Math.max(3.2, 12 - trafficFactor * 8.0);
          }
        } else if (!playerSmp.oneway) {
          const oppLanes = Math.max(1, Math.floor(spawnSmp.lanes / 2));
          const laneIdx = oncomingCount % oppLanes;
          this.spawnOncomingCar(spawnS, laneIdx, null);
          this.oncomingSpawnCooldown = Math.max(3.5, 13 - trafficFactor * 8.5);
        }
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

    // 5. Despawn agents far behind, beyond segment, or non-separated oncoming traffic entering a oneway=yes section
    this.agents = this.agents.filter((a) => {
      if (a.s < player.s - activeBehind || a.s > this.config.segmentEndS + 60) return false;
      if (a.onSeparatedOpposite && a.resolved) return false;
      const smp = sampleRouteAtS(samples, a.s);
      if (a.kind === 'oncoming_car' && !a.onSeparatedOpposite && smp.oneway) return false;
      if (
        a.kind === 'cyclist' &&
        (a.crossDirection ?? 1) < 0 &&
        !a.onSeparatedOpposite &&
        smp.oneway
      ) {
        return false;
      }
      return true;
    });
  }

  private spawnFromSlot(slot: SpawnSlot): void {
    const sample = sampleRouteAtS(this.route.samples, slot.s);
    const halfRoad = sample.roadWidth / 2;

    const side = slot.side ?? -1;

    if (slot.kind === 'parked_truck' || slot.kind === 'parked_car') {
      // Never spawn backwards parked vehicles on the median/right side of a oneway=true carriageway
      const effectiveSide: -1 | 1 = sample.oneway ? -1 : side;
      const isTruck = slot.kind === 'parked_truck';
      const width = isTruck ? 1.82 : 1.62;
      const length = isTruck ? 5.0 : 4.15;
      const d = computeParkedVehicleD(halfRoad, width, effectiveSide);
      const world = frenetToWorld(this.route.samples, slot.s, d);
      this.agents.push({
        id: slot.id,
        kind: slot.kind,
        x: world.x,
        z: world.z,
        heading: effectiveSide < 0 ? world.heading : normalizeAngle(world.heading + Math.PI),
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

      // On oneway=true carriageways, an oncoming (side=+1) cyclist MUST ride on the outer curb of
      // the separated opposite carriageway across the median—never wrong-way along our median!
      let effectiveSide: -1 | 1 = side;
      let onSeparatedOpposite = false;
      let d: number;
      if (sample.oneway && side > 0) {
        const opp = findOppositeCarriagewayAtS(
          this.route.samples,
          this.route.surroundingRoads,
          slot.s,
        );
        if (opp) {
          onSeparatedOpposite = true;
          d = opp.centerD + opp.roadWidth * 0.5 - 0.62;
        } else {
          effectiveSide = -1;
          d = -halfRoad + 0.62;
        }
      } else {
        d = effectiveSide < 0 ? -halfRoad + 0.62 : halfRoad - 0.62;
      }

      const world = frenetToWorld(this.route.samples, slot.s, d);
      this.agents.push({
        id: slot.id,
        kind: 'cyclist',
        x: world.x,
        z: world.z,
        heading: effectiveSide < 0 ? world.heading : normalizeAngle(world.heading + Math.PI),
        s: slot.s,
        d,
        speed: 4.1, // ~15 km/h
        targetSpeed: 4.1,
        width: 0.65,
        length: 1.75,
        height: 1.62,
        color: JACKET_COLORS[Math.floor(hashSeed(slot.s * 3) * JACKET_COLORS.length)],
        state: 'cruising',
        crossDirection: effectiveSide < 0 ? 1 : -1,
        onSeparatedOpposite,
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
    // Keep non-crosswalk pedestrians off the central median on oneway=true carriageways
    const effectiveSide: -1 | 1 = sample.oneway && !isCrosswalk ? -1 : side;
    const crossDir: 1 | -1 = effectiveSide > 0 ? -1 : 1;
    const startD = isCrosswalk
      ? effectiveSide * (halfRoad + 0.55)
      : isDartOut
        ? effectiveSide * (halfRoad - 0.35)
        : effectiveSide * (halfRoad + 0.45);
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

  private spawnOncomingCar(
    s: number,
    laneIdx = 0,
    separatedOpp: OppositeCarriagewayInfo | null = null,
  ): void {
    const sample = sampleRouteAtS(this.route.samples, s);
    const d = computeOncomingLaneD(sample, separatedOpp, laneIdx);
    if (d === null) return;
    const world = frenetToWorld(this.route.samples, s, d);
    const targetSpeed = Math.min(sample.speedLimit, separatedOpp ? 50 : 42) / 3.6;

    this.agents.push({
      id: `oncoming_${this.nextDynamicId++}`,
      kind: 'oncoming_car',
      x: world.x,
      z: world.z,
      heading: normalizeAngle(world.heading + Math.PI),
      s,
      d,
      homeD: d,
      laneIndex: laneIdx,
      onSeparatedOpposite: Boolean(separatedOpp),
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

  private spawnLeadCar(s: number, laneIdx = 0, lanesPerDir = 1): void {
    const sample = sampleRouteAtS(this.route.samples, s);
    const halfRoad = sample.roadWidth / 2;
    const d = computeSameDirLaneD(halfRoad, laneIdx, lanesPerDir, Boolean(sample.oneway));
    const world = frenetToWorld(this.route.samples, s, d);
    const targetSpeed = (sample.speedLimit * (0.82 + laneIdx * 0.08)) / 3.6;

    this.agents.push({
      id: `lead_${this.nextDynamicId++}`,
      kind: 'lead_car',
      x: world.x,
      z: world.z,
      heading: world.heading,
      s,
      d,
      homeD: d,
      laneIndex: laneIdx,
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
    const d = computeSameDirLaneD(halfRoad, laneIdx, lanesPerDir, Boolean(sample.oneway));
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
      laneIndex: laneIdx,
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

    const moveToward = (current: number, target: number, maxDelta: number): number => {
      const diff = target - current;
      if (Math.abs(diff) <= maxDelta) return target;
      return current + Math.sign(diff) * maxDelta;
    };

    const moveAngleToward = (current: number, target: number, maxDelta: number): number => {
      const diff = normalizeAngle(target - current);
      if (Math.abs(diff) <= maxDelta) return target;
      return normalizeAngle(current + Math.sign(diff) * maxDelta);
    };

    if (agent.kind === 'parked_car' || agent.kind === 'parked_truck') {
      return;
    }

    if (agent.kind === 'cyclist') {
      // Guaranteed intersection left-side bicycle dart-out event!
      // Once resolved on the far sidewalk, stay calmly there (NEVER fall through to left-curb baseD!).
      const isDartCyclist =
        agent.state === 'darting_out' ||
        (agent.resolved && agent.homeD !== undefined && agent.homeD < -halfRoad);
      if (isDartCyclist) {
        if (agent.resolved) {
          agent.speed = 0;
          return;
        }
        const distAhead = agent.s - player.s;
        const playerSpeedKmh = Math.abs(player.speed) * 3.6;
        if (distAhead > 2.5 && distAhead < 28 && playerSpeedKmh > 5) {
          const nextD = agent.d + agent.targetSpeed * dt;
          // Stop cleanly instead of pedaling straight into the side of the player car
          const playerBlocks =
            Math.abs(player.s - agent.s) < 2.9 &&
            agent.d < player.d - 0.9 &&
            nextD + 0.65 > player.d - 0.95;
          if (!playerBlocks) {
            agent.speed = agent.targetSpeed;
            agent.d = nextD;
          } else {
            agent.speed = 0;
          }
          const w = frenetToWorld(samples, agent.s, agent.d);
          agent.x = w.x;
          agent.z = w.z;
          agent.heading = normalizeAngle(w.heading + Math.PI / 2);
          if (agent.d >= halfRoad + 1.8) {
            agent.resolved = true;
            agent.state = 'yielded_to_car';
            agent.speed = 0;
          }
        }
        return;
      }

      const cycDir = agent.crossDirection ?? 1; // +1 = left lane going +s, -1 = right lane going -s
      if (cycDir > 0) {
        // Generous lead-in (20m) and lead-out (-7.0m) window so cyclist clears parked vehicle fully before returning
        const blockingParked = parkedVehicles.find(
          (p) => p.d < 0 && p.s - agent.s > -7.0 && p.s - agent.s < 20,
        );
        const baseD = -halfRoad + 0.62;
        const swerveTargetD = blockingParked
          ? Math.min(-0.15, blockingParked.d + blockingParked.width / 2 + 0.72)
          : baseD;

        // Check if player or another vehicle is right alongside before swinging out laterally
        const wantsSwerveOut = Boolean(blockingParked) && swerveTargetD > agent.d + 0.12;
        const sideBlockedByPlayer =
          wantsSwerveOut &&
          Math.abs(player.s - agent.s) < 5.2 &&
          Math.abs(player.d - swerveTargetD) < 1.65;
        const sideBlockedByAi =
          wantsSwerveOut &&
          this.agents.some(
            (o) =>
              o.id !== agent.id &&
              (o.kind === 'lead_car' || o.kind === 'rear_car') &&
              Math.abs(o.s - agent.s) < 5.2 &&
              Math.abs(o.d - swerveTargetD) < 1.65,
          );

        const targetD = sideBlockedByPlayer || sideBlockedByAi ? agent.d : swerveTargetD;
        agent.state = blockingParked ? 'swerving_around_parked' : 'cruising';

        // Also slow down if blocked directly ahead by parked car or slow vehicle
        let desiredSpeed = agent.targetSpeed;
        if (
          (sideBlockedByPlayer || sideBlockedByAi) &&
          blockingParked &&
          blockingParked.s - agent.s > 0 &&
          blockingParked.s - agent.s < 8.5
        ) {
          desiredSpeed = blockingParked.s - agent.s < 4.2 ? 0 : 1.4;
        }
        const aheadBlockedByPlayer =
          player.s - agent.s > 0 &&
          player.s - agent.s < 8.5 &&
          Math.abs(player.d - agent.d) < 1.45;
        if (aheadBlockedByPlayer) {
          desiredSpeed = Math.min(desiredSpeed, Math.max(0, player.speed * 0.85));
          if (player.s - agent.s < 4.0) desiredSpeed = 0;
        }

        // Smooth rate-limited lateral movement (max 0.90 m/s swerve out, gentle 0.65 m/s return — zero sudden snap!)
        const prevD = agent.d;
        const maxLatSpeed = targetD > agent.d ? 0.9 : 0.65;
        agent.d = moveToward(agent.d, targetD, maxLatSpeed * dt);
        const actualLatVel = (agent.d - prevD) / Math.max(0.001, dt);

        agent.speed = moveToward(agent.speed, desiredSpeed, (desiredSpeed < agent.speed ? 5.0 : 2.2) * dt);
        agent.s += agent.speed * dt;
        const w = frenetToWorld(samples, agent.s, agent.d);
        agent.x = w.x;
        agent.z = w.z;
        const steerVisual =
          agent.speed > 0.5 ? Math.max(-0.32, Math.min(0.32, Math.atan2(actualLatVel, agent.speed) * 0.65)) : 0;
        agent.heading = normalizeAngle(w.heading + steerVisual);
      } else {
        if (agent.onSeparatedOpposite) {
          const opp = findOppositeCarriagewayAtS(samples, this.route.surroundingRoads, agent.s);
          if (!opp) {
            agent.resolved = true;
            return;
          }
          const baseD = opp.centerD + opp.roadWidth * 0.5 - 0.62;
          agent.state = 'cruising';
          agent.d = moveToward(agent.d, baseD, 0.75 * dt);
          agent.s = Math.max(0, agent.s - agent.speed * dt);
          const w = frenetToWorld(samples, agent.s, agent.d);
          agent.x = w.x;
          agent.z = w.z;
          agent.heading = normalizeAngle(w.heading + Math.PI);
          return;
        }
        const blockingParked = parkedVehicles.find(
          (p) => p.d > 0 && agent.s - p.s > -7.0 && agent.s - p.s < 20,
        );
        const baseD = halfRoad - 0.62;
        const targetD = blockingParked
          ? Math.max(0.15, blockingParked.d - blockingParked.width / 2 - 0.72)
          : baseD;
        agent.state = blockingParked ? 'swerving_around_parked' : 'cruising';

        const prevD = agent.d;
        const maxLatSpeed = targetD < agent.d ? 0.9 : 0.65;
        agent.d = moveToward(agent.d, targetD, maxLatSpeed * dt);
        const actualLatVel = (agent.d - prevD) / Math.max(0.001, dt);

        agent.s = Math.max(0, agent.s - agent.speed * dt);
        const w = frenetToWorld(samples, agent.s, agent.d);
        agent.x = w.x;
        agent.z = w.z;
        const steerVisual =
          agent.speed > 0.5 ? Math.max(-0.32, Math.min(0.32, Math.atan2(-actualLatVel, agent.speed) * 0.65)) : 0;
        agent.heading = normalizeAngle(w.heading + Math.PI + steerVisual);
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
      const farSidewalkD = dir > 0 ? halfRoad + 1.15 : -halfRoad - 1.15;

      const syncPedWorld = (facingOffsetRad: number, instant = false) => {
        const w = frenetToWorld(samples, agent.s, agent.d);
        agent.x = w.x;
        agent.z = w.z;
        const desiredHeading = normalizeAngle(w.heading + facingOffsetRad);
        agent.heading = instant
          ? desiredHeading
          : moveAngleToward(agent.heading, desiredHeading, dt * 6.5);
      };

      // Prevent pedestrians from stepping straight into the side of a stationary/passing car
      const isStepBlockedByVehicle = (nextD: number): boolean => {
        const checkCar = (cs: number, cd: number, clen: number, cwid: number): boolean => {
          if (Math.abs(cs - agent.s) > clen * 0.5 + 0.85) return false;
          const halfSpan = cwid * 0.5 + 0.45;
          const currentlyInside = Math.abs(agent.d - cd) < halfSpan;
          const nextInside = Math.abs(nextD - cd) < halfSpan;
          return !currentlyInside && nextInside;
        };
        if (checkCar(player.s, player.d, 4.4, 1.85)) return true;
        for (const o of this.agents) {
          if (
            o.kind === 'lead_car' ||
            o.kind === 'rear_car' ||
            o.kind === 'oncoming_car' ||
            o.kind === 'parked_car' ||
            o.kind === 'parked_truck'
          ) {
            if (checkCar(o.s, o.d, o.length, o.width)) return true;
          }
        }
        return false;
      };

      const reachedFarSidewalk = (): boolean =>
        dir > 0 ? agent.d >= farSidewalkD : agent.d <= farSidewalkD;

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
          const nextD = agent.d + dir * 1.65 * dt;
          if (!isStepBlockedByVehicle(nextD)) {
            agent.d = nextD;
          }
          syncPedWorld(dir > 0 ? Math.PI / 2 : -Math.PI / 2);

          if (intent === 'assertive_cross') {
            if (reachedFarSidewalk()) {
              agent.resolved = true;
              agent.state = 'yielded_to_car';
              agent.speed = 0;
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
        const nextD = agent.d + dir * 1.48 * dt;
        if (!isStepBlockedByVehicle(nextD)) {
          agent.d = nextD;
        }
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

        if (reachedFarSidewalk()) {
          // Stay calmly on the far sidewalk instead of walking along s through a sharp intersection corner
          agent.resolved = true;
          agent.state = 'yielded_to_car';
          agent.speed = 0;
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

      // 5. Politely retreating back off the lane (continuous smooth step, never snaps/teleports)
      if (agent.state === 'retreating') {
        agent.d = moveToward(agent.d, homeD, 1.25 * dt);
        syncPedWorld(dir > 0 ? -Math.PI / 2 : Math.PI / 2);
        if (Math.abs(agent.d - homeD) <= 0.04) {
          agent.d = homeD;
          agent.state = 'yielded_to_car';
          agent.resolved = true;
          syncPedWorld(Math.PI);
        }
        return;
      }

      // 6. Yielded to car / finished crossing on sidewalk (waits calmly without teleporting)
      if (agent.state === 'yielded_to_car') {
        syncPedWorld(Math.PI);
        return;
      }

      // 7. Resuming cross briskly ("oh, they're waiting for me!") all the way across!
      if (agent.state === 'resuming_cross') {
        const nextD = agent.d + dir * 1.85 * dt;
        if (!isStepBlockedByVehicle(nextD)) {
          agent.d = nextD;
        }
        syncPedWorld(dir > 0 ? Math.PI / 2 : -Math.PI / 2);
        if (reachedFarSidewalk()) {
          agent.resolved = true;
          agent.state = 'yielded_to_car';
          agent.speed = 0;
        }
        return;
      }

      // 8. Shoulder walking (pause smoothly if approaching a sharp corner to avoid Frenet arc whip)
      const nearCorner = this.route.features.some(
        (f) => (f.kind === 'turn_left' || f.kind === 'turn_right') && Math.abs(f.s - agent.s) < 14,
      );
      if (!nearCorner) {
        agent.s += agent.speed * dt;
      }
      syncPedWorld(0);
      return;
    }

    if (agent.kind === 'oncoming_car') {
      // Separated dual-carriageway oncoming car: stays strictly in its lane across the central median
      if (agent.onSeparatedOpposite) {
        const opp = findOppositeCarriagewayAtS(samples, this.route.surroundingRoads, agent.s);
        if (!opp) {
          agent.resolved = true;
          return;
        }
        const laneD = computeOncomingLaneD(sample, opp, agent.laneIndex ?? 0);
        if (laneD === null) {
          agent.resolved = true;
          return;
        }
        let desiredSpeed = agent.targetSpeed;
        let desiredD = laneD;

        // Yield gently to slower vehicles/cyclists ahead in the same separated opposite carriageway
        const oppAhead = this.agents.find((o) => {
          if (o.id === agent.id || !o.onSeparatedOpposite) return false;
          const aheadDist = agent.s - o.s;
          return aheadDist > -3 && aheadDist < 24 && Math.abs(o.d - agent.d) < 1.9;
        });
        if (oppAhead) {
          const dist = agent.s - oppAhead.s;
          if (oppAhead.kind === 'cyclist') {
            desiredD = Math.max(
              opp.centerD - opp.roadWidth * 0.5 + agent.width * 0.5 + 0.25,
              oppAhead.d - oppAhead.width * 0.5 - agent.width * 0.5 - 0.6,
            );
            desiredSpeed = Math.min(desiredSpeed, 6.5);
          } else {
            const bumperGap = dist - (agent.length * 0.5 + oppAhead.length * 0.5);
            desiredSpeed = bumperGap < 5.0 ? 0 : Math.min(desiredSpeed, oppAhead.speed * 0.9);
          }
          agent.state = 'yielding';
        } else {
          agent.state = 'cruising';
        }

        const accel = desiredSpeed < agent.speed ? 7.5 : 2.5;
        agent.brakeLights = desiredSpeed < agent.speed - 0.6 || desiredSpeed === 0;
        agent.speed = moveToward(agent.speed, desiredSpeed, accel * dt);
        agent.d = moveToward(agent.d, desiredD, 1.5 * dt);
        let nextS = Math.max(0, agent.s - agent.speed * dt);
        if (oppAhead && oppAhead.kind === 'oncoming_car') {
          const minAllowedS = oppAhead.s + agent.length * 0.5 + oppAhead.length * 0.5 + 2.0;
          if (agent.s >= oppAhead.s && nextS < minAllowedS) {
            nextS = minAllowedS;
            agent.speed = Math.min(agent.speed, oppAhead.speed);
          }
        }
        agent.s = nextS;
        const w = frenetToWorld(samples, agent.s, agent.d);
        agent.x = w.x;
        agent.z = w.z;
        agent.heading = normalizeAngle(w.heading + Math.PI);
        return;
      }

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
      const oppLanes = Math.max(1, Math.floor(sample.lanes / 2));
      const playerOutTowardCenter =
        oppLanes <= 1 ? player.d > -halfRoad * 0.44 : player.d > -0.35;

      // Oncoming car ALSO detects & swerves around parked cars or cyclists on its own (right) side!
      const oncomingObstacle = this.agents.find((o) => {
        if (o.id === agent.id || o.d <= 0 || o.onSeparatedOpposite) return false;
        if (o.kind !== 'parked_car' && o.kind !== 'parked_truck' && o.kind !== 'cyclist') return false;
        const aheadForOncoming = agent.s - o.s;
        return aheadForOncoming > -3.5 && aheadForOncoming < 26 && Math.abs(o.d - agent.d) < 2.3;
      });

      // Also yield to another oncoming car ahead or an active crossing pedestrian in its lane
      const oncomingCarAhead = this.agents.find((o) => {
        if (o.id === agent.id || o.kind !== 'oncoming_car' || o.onSeparatedOpposite) return false;
        const aheadDist = agent.s - o.s;
        return aheadDist > 0 && aheadDist < 24 && Math.abs(o.d - agent.d) < 2.0;
      });
      const crossingPedAhead = this.agents.find((o) => {
        if (o.kind !== 'pedestrian' && o.kind !== 'student') return false;
        if (
          o.state !== 'crossing' &&
          o.state !== 'resuming_cross' &&
          o.state !== 'hesitating' &&
          o.state !== 'darting_out'
        ) {
          return false;
        }
        const aheadDist = agent.s - o.s;
        return aheadDist > 1.5 && aheadDist < 20 && Math.abs(o.d - agent.d) < 2.4;
      });

      let desiredSpeed = agent.targetSpeed;
      let desiredD =
        computeOncomingLaneD(sample, null, agent.laneIndex ?? 0) ?? Math.max(1.0, halfRoad * 0.52);

      if (crossingPedAhead) {
        const pedDist = agent.s - crossingPedAhead.s;
        desiredSpeed = pedDist < 9 ? 0 : Math.min(desiredSpeed, 2.2);
        agent.state = 'yielding';
      } else if (oncomingObstacle) {
        const clearD = oncomingObstacle.d - oncomingObstacle.width / 2 - agent.width / 2 - 0.55;
        desiredD = Math.max(oppLanes >= 2 ? 0.9 : -0.25, Math.min(desiredD, clearD));
        desiredSpeed = Math.min(desiredSpeed, 4.4);
        agent.state = 'yielding';
        // If player is right alongside while oncoming wants to swing wide, oncoming slows/stops cooperatively
        if (ds > -4 && ds < 22 && player.d > -halfRoad * 0.65 && desiredD < 0.8) {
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

      if (oncomingCarAhead) {
        const bumperGap = agent.s - oncomingCarAhead.s - (agent.length * 0.5 + oncomingCarAhead.length * 0.5);
        const followCap = bumperGap < 5.0 ? 0 : Math.min(desiredSpeed, oncomingCarAhead.speed * 0.9);
        if (followCap < desiredSpeed) {
          desiredSpeed = followCap;
          agent.state = 'yielding';
        }
      }

      const accel = desiredSpeed < agent.speed ? 7.5 : 2.5;
      agent.brakeLights = desiredSpeed < agent.speed - 0.6 || desiredSpeed === 0;
      agent.speed = moveToward(agent.speed, desiredSpeed, accel * dt);
      agent.d = moveToward(agent.d, desiredD, 1.8 * dt);
      let nextS = Math.max(0, agent.s - agent.speed * dt);
      if (oncomingCarAhead) {
        const minAllowedS = oncomingCarAhead.s + agent.length * 0.5 + oncomingCarAhead.length * 0.5 + 2.0;
        if (agent.s >= oncomingCarAhead.s && nextS < minAllowedS) {
          nextS = minAllowedS;
          agent.speed = Math.min(agent.speed, oncomingCarAhead.speed);
        }
      }
      agent.s = nextS;
      const w = frenetToWorld(samples, agent.s, agent.d);
      agent.x = w.x;
      agent.z = w.z;
      agent.heading = normalizeAngle(w.heading + Math.PI);
      return;
    }

    if (agent.kind === 'lead_car' || agent.kind === 'rear_car') {
      const isRear = agent.kind === 'rear_car';
      const lanesPerDir = sample.oneway
        ? Math.max(1, Math.min(5, sample.lanes))
        : Math.max(1, Math.floor(sample.lanes / 2));
      const baseLaneD =
        agent.laneIndex !== undefined
          ? computeSameDirLaneD(halfRoad, agent.laneIndex, lanesPerDir, Boolean(sample.oneway))
          : agent.homeD ?? -Math.max(1.1, halfRoad * 0.5);
      let desiredSpeed = agent.targetSpeed > 0 ? agent.targetSpeed : (sample.speedLimit * 0.88) / 3.6;
      agent.hazardLights = false;

      // Detect upcoming left/right turn where both ego and same-direction cars follow the turn curve
      const nearTurn = this.route.features.some(
        (f) =>
          (f.kind === 'turn_left' || f.kind === 'turn_right') &&
          ((player.s >= f.s - 48 && player.s <= f.s + 16) ||
            (agent.s >= f.s - 42 && agent.s <= f.s + 14)),
      );
      const playerTurningOrSignaling =
        nearTurn || player.blinker !== 'none' || Math.abs(player.steerAngle) > 0.12;

      // Check upcoming red traffic signal
      const nearRedSignal = this.route.features.find((f, idx) => {
        if (f.kind !== 'traffic_signal') return false;
        const dist = f.s - agent.s;
        return dist > 3 && dist < 24 && getSignalColorAtTime(idx, simTimeSec) !== 'green';
      });

      // Check crossing pedestrians/students in our path
      const crossingPedAhead = this.agents.find((o) => {
        if (o.kind !== 'pedestrian' && o.kind !== 'student') return false;
        if (
          o.state !== 'crossing' &&
          o.state !== 'resuming_cross' &&
          o.state !== 'hesitating' &&
          o.state !== 'darting_out'
        ) {
          return false;
        }
        const dsAhead = o.s - agent.s;
        return dsAhead > 1.5 && dsAhead < 22 && Math.abs(o.d - agent.d) < 2.5;
      });

      // Check closest same-direction AI vehicle ahead in overlapping lateral band
      let sameLaneAhead: TrafficAgent | undefined;
      let sameLaneAheadDist = Infinity;
      for (const o of this.agents) {
        if (o.id === agent.id) continue;
        if (o.kind !== 'lead_car' && o.kind !== 'rear_car') continue;
        const dsAhead = o.s - agent.s;
        const latOverlap = Math.abs(o.d - agent.d) < (agent.width + o.width) * 0.5 + 0.55;
        if (dsAhead > 0 && dsAhead < 32 && latOverlap && dsAhead < sameLaneAheadDist) {
          sameLaneAheadDist = dsAhead;
          sameLaneAhead = o;
        }
      }

      // Check same-direction cyclist ahead in our lane
      const cyclistAhead = this.agents.find((o) => {
        if (o.kind !== 'cyclist' || (o.crossDirection ?? 1) < 0 || o.onSeparatedOpposite) return false;
        const dsAhead = o.s - agent.s;
        return dsAhead > 0.5 && dsAhead < 18 && Math.abs(o.d - agent.d) < 1.65;
      });

      // Player awareness applies to BOTH rear_car AND lead_car whenever behind the player!
      const playerAheadDist = player.s - agent.s;
      const playerLatDiff = Math.abs(player.d - agent.d);
      const minSafePassLat = (agent.width + 1.85) * 0.5 + 0.65; // ~2.42m center-to-center
      // At turns or when player signals/turns, adjacent-lane cars behind MUST ALSO yield rather than cutting through!
      const yieldLatBand = playerTurningOrSignaling ? 5.4 : minSafePassLat;
      const mustYieldToPlayer =
        playerAheadDist > -1.2 && playerAheadDist < 42 && playerLatDiff < yieldLatBand;

      let emergencyBrake = false;
      if (nearRedSignal) {
        desiredSpeed = 0;
        agent.state = 'stopped_for_signal';
      } else if (crossingPedAhead) {
        const pedDist = crossingPedAhead.s - agent.s;
        desiredSpeed = pedDist < 9.5 ? 0 : Math.min(desiredSpeed, 2.2);
        emergencyBrake = pedDist < 10;
        agent.state = 'yielding';
      } else {
        agent.state = 'cruising';

        // 1. Yield to player car ahead (physically based stopping curve so AI NEVER rear-ends or clips turning player!)
        if (mustYieldToPlayer) {
          const bumperGap = playerAheadDist - (agent.length * 0.5 + 2.25);
          const safeStopSpeed = Math.sqrt(Math.max(0, 2 * 5.2 * Math.max(0, bumperGap - 3.4)));
          let playerCap: number;
          if (bumperGap < 5.5) {
            playerCap = player.speed < 1.0 ? 0 : Math.min(player.speed * 0.6, safeStopSpeed);
            emergencyBrake = true;
          } else if (bumperGap < 16) {
            playerCap = Math.min(Math.max(0, player.speed * 0.88), safeStopSpeed);
            if (safeStopSpeed < agent.speed - 2.0) emergencyBrake = true;
          } else {
            playerCap = Math.min(desiredSpeed, Math.max(player.speed * 0.96, safeStopSpeed));
          }
          if (playerCap < desiredSpeed) {
            desiredSpeed = playerCap;
            agent.state = 'yielding';
          }
        }

        // 2. Yield to any same-direction AI vehicle ahead
        if (sameLaneAhead) {
          const bumperGap = sameLaneAheadDist - (agent.length * 0.5 + sameLaneAhead.length * 0.5);
          const safeStopSpeed = Math.sqrt(Math.max(0, 2 * 5.2 * Math.max(0, bumperGap - 3.0)));
          const aiCap =
            bumperGap < 5.0
              ? 0
              : Math.min(Math.max(0, sameLaneAhead.speed * 0.88), safeStopSpeed);
          if (aiCap < desiredSpeed) {
            desiredSpeed = aiCap;
            if (bumperGap < 8.5) emergencyBrake = true;
            agent.state = 'yielding';
          }
        }

        // 3. Slow down gently behind a cyclist in the same lane
        if (cyclistAhead) {
          const cycGap = cyclistAhead.s - agent.s;
          const cycCap = cycGap < 7.5 ? Math.min(cyclistAhead.speed * 0.9, 3.0) : Math.min(desiredSpeed, 5.5);
          if (cycCap < desiredSpeed) {
            desiredSpeed = cycCap;
            agent.state = 'yielding';
          }
        }

        // 4. Slow naturally into sharp turns even when road ahead is clear
        if (nearTurn) {
          desiredSpeed = Math.min(desiredSpeed, 5.8);
        }

        // 5. Occasional sudden hazard braking on lead_car (only when ahead of player on straight road)
        if (!isRear && agent.state === 'cruising' && !nearTurn) {
          const hazardFreq = this.config.hazardFrequency / 100;
          const gap = agent.s - player.s;
          if (hazardFreq > 0.35 && gap > 14 && gap < 38 && Math.sin(simTimeSec * 0.35) > 0.92) {
            agent.state = 'braking_hard';
            desiredSpeed = 1.0;
            agent.hazardLights = true;
          }
        }
      }

      // Avoid colliding with parked vehicles by shifting gently right (ONLY if clear of player!)
      const parkedAhead = parkedVehicles.find(
        (p) => p.d < 0 && p.s - agent.s > -4.5 && p.s - agent.s < 24 && Math.abs(p.d - baseLaneD) < 1.9,
      );
      const maxAvoidD = sample.oneway ? halfRoad - agent.width / 2 - 0.3 : halfRoad * -0.1;
      let targetD = parkedAhead
        ? Math.min(maxAvoidD, parkedAhead.d + parkedAhead.width / 2 + agent.width / 2 + 0.5)
        : baseLaneD;
      // Do not swerve laterally into the player car if player is alongside
      if (
        Math.abs(player.s - agent.s) < 6.5 &&
        Math.abs(targetD - player.d) < (agent.width + 1.85) * 0.5 + 0.45 &&
        Math.abs(agent.d - player.d) > Math.abs(targetD - player.d)
      ) {
        targetD = agent.d;
        if (parkedAhead && parkedAhead.s - agent.s > 0 && parkedAhead.s - agent.s < 14) {
          desiredSpeed = Math.min(desiredSpeed, parkedAhead.s - agent.s < 6.5 ? 0 : 2.5);
          agent.state = 'yielding';
        }
      }
      agent.d = moveToward(agent.d, targetD, 1.45 * dt);

      const accel = desiredSpeed < agent.speed ? (emergencyBrake ? 10.5 : 6.5) : 2.3;
      agent.brakeLights = desiredSpeed < agent.speed - 0.6 || desiredSpeed < 0.2;
      agent.speed = moveToward(agent.speed, desiredSpeed, accel * dt);

      const prevS = agent.s;
      let nextS = prevS + agent.speed * dt;

      // Hard physical no-overlap safety clamp against player car when following behind
      const clampLatBand = playerTurningOrSignaling ? 4.8 : minSafePassLat;
      if (prevS <= player.s - 1.0 && Math.abs(player.d - agent.d) < clampLatBand) {
        const maxAllowedS = player.s - (agent.length * 0.5 + 2.25 + 2.2);
        if (nextS > maxAllowedS) {
          nextS = Math.min(nextS, Math.max(prevS, maxAllowedS));
          agent.speed = Math.min(agent.speed, Math.max(0, player.speed));
          agent.brakeLights = true;
          agent.state = 'yielding';
        }
      }

      // Hard physical no-overlap safety clamp against same-lane AI car ahead
      if (sameLaneAhead && prevS <= sameLaneAhead.s - 1.0) {
        const maxAllowedS = sameLaneAhead.s - (agent.length * 0.5 + sameLaneAhead.length * 0.5 + 2.0);
        if (nextS > maxAllowedS) {
          nextS = Math.min(nextS, Math.max(prevS, maxAllowedS));
          agent.speed = Math.min(agent.speed, Math.max(0, sameLaneAhead.speed));
          agent.brakeLights = true;
          agent.state = 'yielding';
        }
      }

      agent.s = nextS;
      const w = frenetToWorld(samples, Math.min(this.route.totalLengthMeters, agent.s), agent.d);
      agent.x = w.x;
      agent.z = w.z;
      agent.heading = w.heading;
    }
  }
}
