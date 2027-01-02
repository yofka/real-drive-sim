import {
  VEHICLE_SPECS,
  type ControlInputState,
  type GearPosition,
  type RouteFeature,
  type RouteSample,
  type SurroundingRoadWay,
  type VehicleClassId,
  type VehicleSpec,
  type VehicleState,
  type WeatherMode,
} from '../types/sim';
import {
  forwardFromHeading,
  frenetToWorld,
  normalizeAngle,
  worldToFrenet,
} from '../services/geoProjection';

const CREEP_SPEED_D_MS = 1.65; // ~6 km/h Japanese AT creep
const CREEP_SPEED_R_MS = -1.35; // ~5 km/h reverse creep
const MAX_FORWARD_MS = 25.0; // 90 km/h
const MAX_REVERSE_MS = -6.5; // 23 km/h

export class VehiclePhysics {
  public spec: VehicleSpec;
  public state: VehicleState;
  private weather: WeatherMode;
  private blinkerPeakSteer = 0;

  constructor(
    vehicleClass: VehicleClassId,
    weather: WeatherMode,
    samples: RouteSample[],
    startS: number,
    requirePreDriveRoutine: boolean,
  ) {
    this.spec = VEHICLE_SPECS[vehicleClass];
    this.weather = weather;

    const startLaneD = this.computeDefaultLeftLaneD(samples, startS);
    const world = frenetToWorld(samples, startS, startLaneD);

    this.state = {
      x: world.x,
      y: world.y ?? 0,
      z: world.z,
      heading: world.heading,
      speed: 0,
      steerAngle: 0,
      gear: requirePreDriveRoutine ? 'P' : 'D',
      engineOn: !requirePreDriveRoutine,
      seatbeltOn: !requirePreDriveRoutine,
      parkingBrakeOn: requirePreDriveRoutine,
      headlightsOn: false,
      wipersOn: weather === 'rain' && !requirePreDriveRoutine,
      blinker: 'none',
      s: startS,
      d: startLaneD,
      lateralAccel: 0,
      longitudinalAccel: 0,
      pitch: 0,
      roadPitch: Math.atan(world.grade ?? 0),
      roadGrade: world.grade ?? 0,
      wheelSteerVisual: 0,
    };
  }

  private computeDefaultLeftLaneD(samples: RouteSample[], s: number): number {
    const world = frenetToWorld(samples, s, 0);
    const halfRoad = world.sample.roadWidth / 2;
    if (world.sample.oneway) {
      const lanes = Math.max(1, Math.min(5, world.sample.lanes));
      const laneW = world.sample.roadWidth / lanes;
      return -halfRoad + laneW * 0.5;
    }
    return -Math.max(1.05, Math.min(halfRoad - this.spec.width / 2 - 0.35, halfRoad * 0.52));
  }

  public isPreDriveReady(): boolean {
    return (
      this.state.seatbeltOn &&
      this.state.engineOn &&
      !this.state.parkingBrakeOn &&
      (this.state.gear === 'D' || this.state.gear === 'R')
    );
  }

  public setGear(next: GearPosition, brakeInput: number): boolean {
    // Realistic AT interlock: must be nearly stopped to shift P/R/D
    if (Math.abs(this.state.speed) > 1.8) return false;
    if (this.state.gear === 'P' && next !== 'P' && brakeInput < 0.05 && this.state.engineOn) {
      // Allow UI button click shifting if stationary, still gentle
    }
    this.state.gear = next;
    return true;
  }

  public cycleGear(): void {
    const order: GearPosition[] = ['P', 'R', 'N', 'D'];
    if (Math.abs(this.state.speed) > 1.5) return;
    const idx = order.indexOf(this.state.gear);
    this.state.gear = order[(idx + 1) % order.length];
  }

  public toggleBlinker(side: 'left' | 'right' | 'hazard'): void {
    if (this.state.blinker === side) {
      this.state.blinker = 'none';
      this.blinkerPeakSteer = 0;
    } else {
      this.state.blinker = side;
      this.blinkerPeakSteer = 0;
    }
  }

  public step(dt: number, input: ControlInputState, samples: RouteSample[]): void {
    const clampedDt = Math.min(0.05, Math.max(0.001, dt));
    const prevSpeed = this.state.speed;

    // Sample current slope at vehicle s for realistic hill gravity physics!
    const currentFrenet = worldToFrenet(samples, this.state.x, this.state.z, this.state.s);
    const roadGrade = currentFrenet.sample.grade ?? 0;
    const slopeRad = Math.atan(roadGrade);
    // Longitudinal gravity component along road: uphill (+grade) pulls back, downhill (-grade) pushes forward
    const gravityAccel = -9.81 * Math.sin(slopeRad);

    // 1. Speed-sensitive steering response (easier precision at 50km/h, full lock at low speeds)
    const speedKmh = Math.abs(this.state.speed) * 3.6;
    const speedSteerScale = Math.max(0.42, 1 - speedKmh / 115);
    const targetSteerAngle = input.steer * this.spec.maxSteerAngle * speedSteerScale;
    this.state.steerAngle += (targetSteerAngle - this.state.steerAngle) * Math.min(1, clampedDt * 11);
    this.state.wheelSteerVisual = input.steer * 2.5 * Math.PI * 0.5; // up to ~450 deg visual per side

    // Blinker auto-cancel after completing a turn
    if (this.state.blinker === 'left' || this.state.blinker === 'right') {
      const signed = this.state.blinker === 'right' ? input.steer : -input.steer;
      if (signed > this.blinkerPeakSteer) this.blinkerPeakSteer = signed;
      if (this.blinkerPeakSteer > 0.28 && signed < 0.06 && Math.abs(this.state.speed) > 0.8) {
        this.state.blinker = 'none';
        this.blinkerPeakSteer = 0;
      }
    }

    // 2. Longitudinal acceleration (AT creep + progressive pedal + rain grip + hill gravity)
    const rainGrip = this.weather === 'rain' ? 0.77 : 1.0; // ~1.3x longer braking distance in rain
    let accel = 0;

    if (!this.state.engineOn || this.state.gear === 'P') {
      // Strong holding force in Park or engine off
      const stopDecel = this.state.gear === 'P' ? 9.5 : 1.2;
      if (Math.abs(this.state.speed) < stopDecel * clampedDt) {
        this.state.speed = 0;
      } else {
        this.state.speed -= Math.sign(this.state.speed) * stopDecel * clampedDt;
      }
    } else {
      // Progressive throttle curve for gentle low-speed Japanese street driving
      const throttleCurve = Math.pow(input.throttle, 1.35);
      const brakeCurve = Math.pow(input.brake, 1.2);

      if (this.state.gear === 'D') {
        if (throttleCurve > 0.01) {
          // Taper acceleration naturally at higher speed
          const speedFactor = Math.max(0.25, 1 - Math.max(0, this.state.speed) / MAX_FORWARD_MS);
          accel += throttleCurve * this.spec.maxAccel * speedFactor;
        } else if (brakeCurve < 0.03 && !this.state.parkingBrakeOn && this.state.speed < CREEP_SPEED_D_MS) {
          // Authentic AT creep (~6 km/h on flat; naturally weaker on steep hills!)
          accel += 0.24 + 1.45 * (1 - Math.max(0, this.state.speed) / CREEP_SPEED_D_MS);
        }
      } else if (this.state.gear === 'R') {
        if (throttleCurve > 0.01) {
          accel -= throttleCurve * this.spec.maxAccel * 0.95;
        } else if (brakeCurve < 0.03 && !this.state.parkingBrakeOn && this.state.speed > CREEP_SPEED_R_MS) {
          accel -= 0.45 + 1.4 * (1 - Math.max(0, -this.state.speed) / Math.abs(CREEP_SPEED_R_MS));
        }
      }

      // Apply authentic hill gravity (unless holding foot brake at standstill)
      if (brakeCurve < 0.08 || Math.abs(this.state.speed) > 0.2) {
        accel += gravityAccel;
      }

      // Rolling resistance + aerodynamic drag
      const drag = 0.24 * Math.sign(this.state.speed) + 0.0012 * this.state.speed * Math.abs(this.state.speed);
      accel -= drag;

      // Foot brake + parking brake
      const brakeDecel =
        brakeCurve * this.spec.maxBrake * rainGrip + (this.state.parkingBrakeOn ? 3.8 * rainGrip : 0);

      let nextSpeed = this.state.speed + accel * clampedDt;
      if (brakeDecel > 0.01) {
        if (Math.abs(nextSpeed) <= brakeDecel * clampedDt) {
          nextSpeed = 0;
        } else {
          nextSpeed -= Math.sign(nextSpeed) * brakeDecel * clampedDt;
        }
      }

      // Modern AT Hill-Start Assist prevents dangerous unintended rollback against selected gear
      if (this.state.gear === 'D' && nextSpeed < 0) nextSpeed = 0;
      if (this.state.gear === 'R' && nextSpeed > 0) nextSpeed = 0;
      this.state.speed = Math.max(MAX_REVERSE_MS, Math.min(MAX_FORWARD_MS, nextSpeed));
    }

    // 3. Kinematic Ackermann Bicycle Model (accurately models inner-wheel off-tracking / 内輪差)
    const yawRate = (this.state.speed / this.spec.wheelbase) * Math.tan(this.state.steerAngle);
    this.state.heading = normalizeAngle(this.state.heading + yawRate * clampedDt);

    const { fx, fz } = forwardFromHeading(this.state.heading);
    this.state.x += fx * this.state.speed * clampedDt;
    this.state.z += fz * this.state.speed * clampedDt;

    // 4. Update accelerations and subtle suspension pitch (nose dive on braking)
    this.state.longitudinalAccel = (this.state.speed - prevSpeed) / clampedDt;
    this.state.lateralAccel = this.state.speed * yawRate;
    const targetPitch = Math.max(-0.045, Math.min(0.03, this.state.longitudinalAccel * 0.006));
    this.state.pitch += (targetPitch - this.state.pitch) * Math.min(1, clampedDt * 8);

    // 5. Project back onto route Frenet coordinates (s, d) and sync elevation y + smooth road pitch
    const frenet = worldToFrenet(samples, this.state.x, this.state.z, this.state.s);
    this.state.s = frenet.s;
    this.state.d = frenet.d;
    this.state.y = frenet.sample.y ?? 0;
    this.state.roadGrade = frenet.sample.grade ?? 0;
    const targetRoadPitch = Math.atan(this.state.roadGrade);
    this.state.roadPitch =
      (this.state.roadPitch ?? targetRoadPitch) +
      (targetRoadPitch - (this.state.roadPitch ?? targetRoadPitch)) * Math.min(1, clampedDt * 7);
  }

  /**
   * Soft boundary clamp only if vehicle wanders beyond the drivable roadway + sidewalk margin.
   * At intersections and turns (e.g. wide right turns crossing a multi-lane dual carriageway
   * such as Yokohama Shin-Yokohama Dori / Izumicho), real intersecting roads, opposite
   * carriageways within the junction opening, and the open intersection box are treated as
   * paved roadway rather than a curb collision.
   */
  public constrainToCorridor(
    samples: RouteSample[],
    surroundingRoads?: SurroundingRoadWay[],
    features?: RouteFeature[],
  ): boolean {
    const frenet = worldToFrenet(samples, this.state.x, this.state.z, this.state.s);
    const maxOffset = frenet.sample.roadWidth / 2 + (frenet.sample.hasSidewalk ? 2.4 : 1.4);
    if (Math.abs(frenet.d) <= maxOffset) {
      return false;
    }

    const px = this.state.x;
    const pz = this.state.z;
    const absD = Math.abs(frenet.d);
    const nearJunction = isNearIntersectionOrBend(
      samples,
      frenet.s,
      px,
      pz,
      surroundingRoads,
      features,
    );

    if (absD <= 32) {
      // 1. Physically on a real intersecting / connecting OSM street (non-opposite)
      if (surroundingRoads && isPointOnSurroundingRoad(px, pz, surroundingRoads, false)) {
        return false;
      }

      // 2. Inside an intersection / right-turn zone: crossing the median opening & opposite
      //    carriageway lanes is legal paved asphalt, not a curb contact.
      if (nearJunction) {
        if (surroundingRoads && isPointOnSurroundingRoad(px, pz, surroundingRoads, true)) {
          return false;
        }
        if (absD <= maxOffset + 14.0) {
          return false;
        }
      }
    }

    const clampLimit = nearJunction ? maxOffset + 14.0 : maxOffset;
    const clampedD = Math.sign(frenet.d) * clampLimit;
    const clamped = frenetToWorld(samples, frenet.s, clampedD);
    this.state.x = clamped.x;
    this.state.z = clamped.z;
    this.state.d = clampedD;
    this.state.speed *= 0.45;
    return true;
  }
}

function distPointToSeg2D(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number {
  const vx = bx - ax;
  const vz = bz - az;
  const lenSq = vx * vx + vz * vz;
  if (lenSq < 1e-6) return Math.hypot(px - ax, pz - az);
  const t = Math.max(0, Math.min(1, ((px - ax) * vx + (pz - az) * vz) / lenSq));
  return Math.hypot(px - (ax + vx * t), pz - (az + vz * t));
}

function isPointOnSurroundingRoad(
  px: number,
  pz: number,
  roads: SurroundingRoadWay[],
  includeOpposite: boolean,
): boolean {
  for (let r = 0; r < roads.length; r++) {
    const road = roads[r];
    if (!includeOpposite && road.isOppositeCarriageway) continue;
    if (road.points.length < 2) continue;
    const halfAllow = Math.max(2.6, road.roadWidth * 0.5) + 1.8;
    for (let i = 0; i < road.points.length - 1; i++) {
      const a = road.points[i];
      const b = road.points[i + 1];
      if (distPointToSeg2D(px, pz, a.x, a.z, b.x, b.z) <= halfAllow) {
        return true;
      }
    }
  }
  return false;
}

function isNearIntersectionOrBend(
  samples: RouteSample[],
  s: number,
  px: number,
  pz: number,
  surroundingRoads?: SurroundingRoadWay[],
  features?: RouteFeature[],
): boolean {
  // 1. Near a known signal, turn maneuver, crosswalk, or stop sign
  if (features) {
    for (let i = 0; i < features.length; i++) {
      const f = features[i];
      if (
        f.kind === 'traffic_signal' ||
        f.kind === 'turn_right' ||
        f.kind === 'turn_left' ||
        f.kind === 'crosswalk' ||
        f.kind === 'stop_sign'
      ) {
        if (Math.abs(f.s - s) <= 28 || Math.hypot(f.x - px, f.z - pz) <= 28) {
          return true;
        }
      }
    }
  }

  // 2. Near any non-opposite intersecting OSM road
  if (surroundingRoads) {
    for (let r = 0; r < surroundingRoads.length; r++) {
      const road = surroundingRoads[r];
      if (road.isOppositeCarriageway || road.points.length < 2) continue;
      for (let i = 0; i < road.points.length - 1; i++) {
        const a = road.points[i];
        const b = road.points[i + 1];
        if (distPointToSeg2D(px, pz, a.x, a.z, b.x, b.z) <= road.roadWidth * 0.5 + 16) {
          return true;
        }
      }
    }
  }

  // 3. Sharp heading change (>= 22 deg) along ego route within +/- 24m (unmarked intersection turn)
  if (samples.length >= 3) {
    let minH: number | null = null;
    for (let i = 0; i < samples.length; i++) {
      const smp = samples[i];
      if (Math.abs(smp.s - s) > 24) continue;
      if (minH === null) {
        minH = smp.heading;
      } else if (Math.abs(normalizeAngle(smp.heading - minH)) >= 0.38) {
        return true;
      }
    }
  }

  return false;
}

