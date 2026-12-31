import {
  VEHICLE_SPECS,
  type ControlInputState,
  type GearPosition,
  type RouteSample,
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
  public freeRun: boolean;
  public jumpY = 0;
  private jumpVel = 0;
  private weather: WeatherMode;
  private blinkerPeakSteer = 0;

  constructor(
    vehicleClass: VehicleClassId,
    weather: WeatherMode,
    samples: RouteSample[],
    startS: number,
    requirePreDriveRoutine: boolean,
    freeRun = false,
  ) {
    this.spec = VEHICLE_SPECS[vehicleClass];
    this.weather = weather;
    this.freeRun = freeRun;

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
          const maxFwd = this.freeRun ? 38.0 : MAX_FORWARD_MS;
          const accelBoost = this.freeRun ? 1.55 : 1.0;
          const speedFactor = Math.max(0.25, 1 - Math.max(0, this.state.speed) / maxFwd);
          accel += throttleCurve * this.spec.maxAccel * accelBoost * speedFactor;
        } else if (brakeCurve < 0.03 && !this.state.parkingBrakeOn && this.state.speed < CREEP_SPEED_D_MS) {
          accel += 0.24 + 1.45 * (1 - Math.max(0, this.state.speed) / CREEP_SPEED_D_MS);
        }
      } else if (this.state.gear === 'R') {
        if (throttleCurve > 0.01) {
          accel -= throttleCurve * this.spec.maxAccel * (this.freeRun ? 1.3 : 0.95);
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
      const maxFwd = this.freeRun ? 38.0 : MAX_FORWARD_MS;
      const maxRev = this.freeRun ? -11.0 : MAX_REVERSE_MS;
      this.state.speed = Math.max(maxRev, Math.min(maxFwd, nextSpeed));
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

    // 5. Playful Free Run jump arc (J key)
    if (this.jumpY > 0 || this.jumpVel !== 0) {
      this.jumpY += this.jumpVel * clampedDt;
      this.jumpVel -= 20.0 * clampedDt;
      if (this.jumpY <= 0) {
        this.jumpY = 0;
        this.jumpVel = 0;
      }
    }

    // 6. Project back onto route Frenet coordinates (s, d) and sync elevation y + smooth road pitch
    const frenet = worldToFrenet(samples, this.state.x, this.state.z, this.state.s);
    this.state.s = frenet.s;
    this.state.d = frenet.d;
    this.state.y = (frenet.sample.y ?? 0) + this.jumpY;
    this.state.roadGrade = frenet.sample.grade ?? 0;
    const targetRoadPitch = Math.atan(this.state.roadGrade);
    this.state.roadPitch =
      (this.state.roadPitch ?? targetRoadPitch) +
      (targetRoadPitch - (this.state.roadPitch ?? targetRoadPitch)) * Math.min(1, clampedDt * 7);
  }

  public triggerJump(): boolean {
    if (!this.freeRun || this.jumpY > 0.05) return false;
    this.jumpVel = 9.2;
    return true;
  }

  /**
   * Soft boundary clamp. In Free Run mode, allows wide town exploration across sidewalks & terrain with NO slowdown!
   */
  public constrainToCorridor(samples: RouteSample[]): boolean {
    const frenet = worldToFrenet(samples, this.state.x, this.state.z, this.state.s);
    if (this.freeRun) {
      const maxFreeOffset = 88;
      if (Math.abs(frenet.d) > maxFreeOffset) {
        const clampedD = Math.sign(frenet.d) * maxFreeOffset;
        const clamped = frenetToWorld(samples, frenet.s, clampedD);
        this.state.x = clamped.x;
        this.state.z = clamped.z;
        this.state.d = clampedD;
      }
      return false;
    }

    const maxOffset = frenet.sample.roadWidth / 2 + (frenet.sample.hasSidewalk ? 2.4 : 1.4);
    if (Math.abs(frenet.d) > maxOffset) {
      const clampedD = Math.sign(frenet.d) * maxOffset;
      const clamped = frenetToWorld(samples, frenet.s, clampedD);
      this.state.x = clamped.x;
      this.state.z = clamped.z;
      this.state.d = clampedD;
      this.state.speed *= 0.45;
      return true;
    }
    return false;
  }
}
