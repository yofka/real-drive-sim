import { describe, expect, it } from 'vitest';
import {
  VEHICLE_SPECS,
  type ControlInputState,
  type SimulationConfig,
  type TrafficAgent,
  type VehicleState,
} from '../../types/sim';
import { buildDrillNarrowRoute } from '../../services/presetRoutes';
import { RuleEngine } from '../RuleEngine';

const BASE_CONFIG: SimulationConfig = {
  vehicleClass: 'compact',
  timeOfDay: 'dusk',
  weather: 'clear',
  coachingMode: 'assist',
  trafficDensity: 50,
  pedestrianCyclistDensity: 50,
  hazardFrequency: 50,
  requirePreDriveRoutine: false,
  voiceCoachEnabled: false,
  voiceRate: 1.0,
  autoCameraLookOnSteer: false,
  segmentStartS: 0,
  segmentEndS: 1200,
};

const BASE_INPUT: ControlInputState = {
  steer: 0,
  throttle: 0,
  brake: 0,
  lookOffset: 0,
  horn: false,
  source: 'keyboard',
  connectedWheelName: null,
};

function makeVehicle(overrides: Partial<VehicleState> = {}): VehicleState {
  return {
    x: 0,
    z: 0,
    heading: 0,
    speed: 6,
    steerAngle: 0,
    gear: 'D',
    engineOn: true,
    seatbeltOn: true,
    parkingBrakeOn: false,
    headlightsOn: true,
    wipersOn: false,
    blinker: 'none',
    s: 100,
    d: -1.4,
    lateralAccel: 0,
    longitudinalAccel: 0,
    pitch: 0,
    wheelSteerVisual: 0,
    ...overrides,
  };
}

describe('RuleEngine (Japanese Road Traffic Act)', () => {
  const route = buildDrillNarrowRoute();

  it('detects stop-sign violation when blowing past, and rewards full stop + left/right look', () => {
    const stopFeature = route.features.find((f) => f.kind === 'stop_sign')!;
    expect(stopFeature).toBeDefined();

    // Case 1: Blow past without stopping
    const engineFail = new RuleEngine(route, BASE_CONFIG, VEHICLE_SPECS.compact);
    engineFail.step(0.1, 1.0, makeVehicle({ s: stopFeature.s - 5, speed: 7 }), BASE_INPUT, [], false);
    engineFail.step(0.1, 2.0, makeVehicle({ s: stopFeature.s + 4, speed: 7 }), BASE_INPUT, [], false);
    expect(engineFail.incidents.some((i) => i.code === 'STOP_SIGN_RUN')).toBe(true);

    // Case 2: Full stop for 1.5s + left/right look check
    const engineGood = new RuleEngine(route, BASE_CONFIG, VEHICLE_SPECS.compact);
    for (let t = 0; t < 16; t++) {
      const look = t === 4 ? -1 : t === 9 ? 1 : 0;
      engineGood.step(
        0.1,
        1 + t * 0.1,
        makeVehicle({ s: stopFeature.s - 3, speed: 0 }),
        { ...BASE_INPUT, lookOffset: look },
        [],
        false,
      );
    }
    engineGood.step(0.1, 3.0, makeVehicle({ s: stopFeature.s + 4, speed: 4 }), BASE_INPUT, [], false);
    expect(engineGood.incidents.some((i) => i.code === 'STOP_PERFECT')).toBe(true);
  });

  it('enforces fair Japanese speed tolerances (+3km/h ok, +12km/h violation) and dusk headlight check', () => {
    const engine = new RuleEngine(route, BASE_CONFIG, VEHICLE_SPECS.compact);
    // Dusk with headlights OFF triggers gentle warning on launch
    engine.step(0.1, 1.0, makeVehicle({ s: 50, speed: 33 / 3.6, headlightsOn: false }), BASE_INPUT, [], false);
    expect(engine.incidents.some((i) => i.code === 'NO_HEADLIGHTS')).toBe(true);
    // +3km/h over 30km/h limit should NOT trigger speed violation (fair vs City Car Driving)
    expect(engine.incidents.some((i) => i.code === 'SPEED_EXCESS')).toBe(false);

    // +12km/h over 30km/h limit triggers SPEED_EXCESS
    engine.step(0.1, 2.0, makeVehicle({ s: 70, speed: 42 / 3.6, headlightsOn: true }), BASE_INPUT, [], false);
    expect(engine.incidents.some((i) => i.code === 'SPEED_EXCESS')).toBe(true);
  });

  it('detects crosswalk pedestrian priority violation (Art. 38) and cyclist close-pass', () => {
    const engine = new RuleEngine(route, BASE_CONFIG, VEHICLE_SPECS.compact);
    const waitingPed: TrafficAgent = {
      id: 'ped_1',
      kind: 'pedestrian',
      x: 0,
      z: 0,
      heading: 0,
      s: 200,
      d: -3.2,
      speed: 0,
      targetSpeed: 1.3,
      width: 0.55,
      length: 0.55,
      height: 1.65,
      color: '#333',
      state: 'waiting_crosswalk',
      hazardLights: false,
      brakeLights: false,
      blinker: 'none',
      waitTimer: 0,
      resolved: false,
      honked: false,
    };

    engine.step(0.1, 2.0, makeVehicle({ s: 205, speed: 8 }), BASE_INPUT, [waitingPed], false);
    expect(engine.incidents.some((i) => i.code === 'CROSSWALK_VIOLATION')).toBe(true);

    const cyclist: TrafficAgent = {
      ...waitingPed,
      id: 'cyc_1',
      kind: 'cyclist',
      s: 260,
      d: -2.0,
      width: 0.65,
      length: 1.75,
      state: 'cruising',
    };
    // Vehicle width 1.70m -> centers 1.7m apart => lateral gap = 1.7 - (0.85 + 0.325) = 0.525m (< 0.85m!)
    engine.step(0.1, 5.0, makeVehicle({ s: 260.5, d: -0.3, speed: 28 / 3.6 }), BASE_INPUT, [cyclist], false);
    expect(engine.incidents.some((i) => i.code === 'CLOSE_PASS_VULNERABLE')).toBe(true);
  });

  it('does not trigger YELLOW_LINE_CROSS when driving in right-turn lane (d > 0) on a oneway=true carriageway', () => {
    const onewayRoute = {
      ...route,
      samples: route.samples.map((s) => ({
        ...s,
        oneway: true,
        lanes: 3,
        roadWidth: 10.5,
        yellowCenterLine: true, // even if mistakenly set, oneway=true must guard against false violation
      })),
    };
    const engine = new RuleEngine(onewayRoute, BASE_CONFIG, VEHICLE_SPECS.compact);
    engine.step(0.1, 1.0, makeVehicle({ s: 120, d: 3.2, speed: 8.0 }), BASE_INPUT, [], false);
    engine.step(0.1, 2.0, makeVehicle({ s: 130, d: 3.5, speed: 8.0 }), BASE_INPUT, [], false);
    expect(engine.incidents.some((i) => i.code === 'YELLOW_LINE_CROSS')).toBe(false);
  });

  it('does not unfairly deduct collision points when a faster rear AI car hits a stopped or turning player from behind', () => {
    const engine = new RuleEngine(route, BASE_CONFIG, VEHICLE_SPECS.compact);
    const rearCar: TrafficAgent = {
      id: 'rear_fast',
      kind: 'rear_car',
      x: 0,
      z: 0,
      heading: 0,
      s: 116.5,
      d: -1.4,
      speed: 8.0,
      targetSpeed: 10.0,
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
    };

    engine.step(
      0.1,
      2.0,
      makeVehicle({ s: 120, d: -1.4, speed: 0.5, blinker: 'right' }),
      BASE_INPUT,
      [rearCar],
      false,
    );
    expect(engine.incidents.some((i) => i.code === 'COLLISION_OR_NEARMISS')).toBe(false);
    expect(engine.score).toBe(100);
  });
});

