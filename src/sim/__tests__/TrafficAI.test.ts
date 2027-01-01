import { describe, expect, it } from 'vitest';
import type { SimulationConfig, TrafficAgent, VehicleState } from '../../types/sim';
import { buildDrillNarrowRoute } from '../../services/presetRoutes';
import { ReplayRecorder } from '../ReplayRecorder';
import {
  TrafficSimulation,
  computeOncomingLaneD,
  computeParkedVehicleD,
  findOppositeCarriagewayAtS,
} from '../TrafficAI';

const TEST_CONFIG: SimulationConfig = {
  vehicleClass: 'compact',
  timeOfDay: 'morning',
  weather: 'clear',
  coachingMode: 'assist',
  trafficDensity: 80,
  pedestrianCyclistDensity: 80,
  hazardFrequency: 80,
  requirePreDriveRoutine: false,
  voiceCoachEnabled: false,
  voiceRate: 1.0,
  autoCameraLookOnSteer: false,
  segmentStartS: 0,
  segmentEndS: 1200,
};

function makePlayer(s: number, d: number, speed: number): VehicleState {
  return {
    x: 0,
    z: 0,
    heading: 0,
    speed,
    steerAngle: 0,
    gear: 'D',
    engineOn: true,
    seatbeltOn: true,
    parkingBrakeOn: false,
    headlightsOn: false,
    wipersOn: false,
    blinker: 'none',
    s,
    d,
    lateralAccel: 0,
    longitudinalAccel: 0,
    pitch: 0,
    wheelSteerVisual: 0,
  };
}

describe('TrafficAI & ReplayRecorder', () => {
  const route = buildDrillNarrowRoute();

  it('causes cyclists to swerve right into the carriageway when approaching a parked truck', () => {
    const traffic = new TrafficSimulation(route, TEST_CONFIG);
    const parkedTruck: TrafficAgent = {
      id: 'test_truck',
      kind: 'parked_truck',
      x: 0,
      z: 0,
      heading: 0,
      s: 150,
      d: -1.45,
      speed: 0,
      targetSpeed: 0,
      width: 1.95,
      length: 5.2,
      height: 2.6,
      color: '#fff',
      state: 'parked',
      hazardLights: true,
      brakeLights: false,
      blinker: 'none',
      waitTimer: 0,
      resolved: false,
      honked: false,
    };
    const cyclist: TrafficAgent = {
      id: 'test_cyc',
      kind: 'cyclist',
      x: 0,
      z: 0,
      heading: 0,
      s: 138,
      d: -1.9,
      speed: 4.0,
      targetSpeed: 4.0,
      width: 0.65,
      length: 1.75,
      height: 1.6,
      color: '#2563eb',
      state: 'cruising',
      hazardLights: false,
      brakeLights: false,
      blinker: 'none',
      waitTimer: 0,
      resolved: false,
      honked: false,
    };
    traffic.agents = [parkedTruck, cyclist];

    const initialD = cyclist.d;
    for (let i = 0; i < 40; i++) {
      traffic.step(0.05, i * 0.05, makePlayer(110, -1.3, 6));
    }
    expect(cyclist.state).toBe('swerving_around_parked');
    expect(cyclist.d).toBeGreaterThan(initialD + 0.8);
  });

  it('handles cooperative oncoming yielding on narrow roads', () => {
    const traffic = new TrafficSimulation(route, TEST_CONFIG);
    const oncoming: TrafficAgent = {
      id: 'test_oncoming',
      kind: 'oncoming_car',
      x: 0,
      z: 0,
      heading: Math.PI,
      s: 160,
      d: 1.25,
      speed: 8.0,
      targetSpeed: 8.0,
      width: 1.72,
      length: 4.3,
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
    traffic.agents = [oncoming];

    // Player pulls left and slows under 16km/h on narrow 5.0m street -> oncoming yields smoothly
    traffic.step(0.05, 1.0, makePlayer(135, -1.65, 2.5));
    expect(oncoming.state).toBe('yielding');
    expect(oncoming.honked).toBe(false);
  });

  it('captures dashcam replay clips around incidents via ReplayRecorder', () => {
    const recorder = new ReplayRecorder();
    const player = makePlayer(100, -1.4, 8);
    for (let t = 0; t <= 12; t += 0.1) {
      recorder.recordFrame(Number(t.toFixed(2)), { ...player, s: 100 + t * 8, x: t * 8 }, [], t > 5);
      if (Math.abs(t - 5.0) < 0.05) {
        recorder.scheduleClipForIncident('inc_1', '一時停止違反', 5.0);
      }
    }
    const clips = recorder.flushAll();
    expect(clips['clip_inc_1']).toBeDefined();
    expect(clips['clip_inc_1'].frames.length).toBeGreaterThan(50);
  });

  it('models assertive crossing, hesitation-to-retreat, and hesitation-to-resume pedestrian behaviors', () => {
    const makePed = (id: string, intent: TrafficAgent['pedIntent']): TrafficAgent => ({
      id,
      kind: 'pedestrian',
      x: 0,
      z: 0,
      heading: 0,
      s: 150,
      d: -3.05,
      homeD: -3.05,
      speed: 0,
      targetSpeed: 1.45,
      width: 0.55,
      length: 0.55,
      height: 1.65,
      color: '#333',
      state: 'waiting_crosswalk',
      pedIntent: intent,
      crossDirection: 1,
      hazardLights: false,
      brakeLights: false,
      blinker: 'none',
      waitTimer: 0,
      resolved: false,
      honked: false,
    });

    // 1. assertive_cross crosses ALL the way across the road without stopping for moving car
    const traffic1 = new TrafficSimulation(route, TEST_CONFIG);
    const pAssert = makePed('ped_assert', 'assertive_cross');
    traffic1.agents = [pAssert];
    for (let i = 0; i < 120; i++) {
      traffic1.step(0.05, i * 0.05, makePlayer(130, -1.2, 5.5));
    }
    expect(pAssert.d).toBeGreaterThan(2.5);
    expect(pAssert.resolved).toBe(true);

    // 2. hesitate_yield steps out, sees car, hesitates, then retreats back to curb
    const traffic2 = new TrafficSimulation(route, TEST_CONFIG);
    const pYield = makePed('ped_yield', 'hesitate_yield');
    traffic2.agents = [pYield];
    let sawHesitating = false;
    for (let i = 0; i < 100; i++) {
      traffic2.step(0.05, i * 0.05, makePlayer(132, -1.2, 7.0));
      if (pYield.state === 'hesitating') sawHesitating = true;
    }
    expect(sawHesitating).toBe(true);
    expect(pYield.state).toBe('yielded_to_car');
    expect(pYield.d).toBeCloseTo(-3.05, 1);

    // 3. hesitate_then_go hesitates, then resumes crossing briskly when car slows
    const traffic3 = new TrafficSimulation(route, TEST_CONFIG);
    const pResume = makePed('ped_resume', 'hesitate_then_go');
    traffic3.agents = [pResume];
    let sawResuming = false;
    for (let i = 0; i < 140; i++) {
      traffic3.step(0.05, i * 0.05, makePlayer(132, -1.2, 2.5));
      if (pResume.state === 'resuming_cross') sawResuming = true;
    }
    expect(sawResuming).toBe(true);
    expect(pResume.d).toBeGreaterThan(2.5);
  });

  it('yields oncoming cars smoothly when player overtakes a parked vehicle or swings toward center', () => {
    const traffic = new TrafficSimulation(route, TEST_CONFIG);
    const parked: TrafficAgent = {
      id: 'parked_test',
      kind: 'parked_car',
      x: 0,
      z: 0,
      heading: 0,
      s: 150,
      d: -2.4,
      speed: 0,
      targetSpeed: 0,
      width: 1.62,
      length: 4.15,
      height: 1.52,
      color: '#fff',
      state: 'parked',
      hazardLights: true,
      brakeLights: false,
      blinker: 'none',
      waitTimer: 0,
      resolved: false,
      honked: false,
    };
    const oncoming: TrafficAgent = {
      id: 'onc_overtake',
      kind: 'oncoming_car',
      x: 0,
      z: 0,
      heading: Math.PI,
      s: 185,
      d: 1.4,
      speed: 8.5,
      targetSpeed: 8.5,
      width: 1.7,
      length: 4.2,
      height: 1.5,
      color: '#334155',
      state: 'cruising',
      hazardLights: false,
      brakeLights: false,
      blinker: 'none',
      waitTimer: 0,
      resolved: false,
      honked: false,
    };
    traffic.agents = [parked, oncoming];

    let sawBrakeLights = false;
    for (let i = 0; i < 20; i++) {
      traffic.step(0.05, i * 0.05, makePlayer(142, -0.5, 6.0));
      if (oncoming.brakeLights) sawBrakeLights = true;
    }
    expect(oncoming.state).toBe('yielding');
    expect(oncoming.speed).toBeLessThan(5.0);
    expect(sawBrakeLights).toBe(true);
  });

  it('causes oncoming cars to swerve around parked vehicles on the opposite side', () => {
    const traffic = new TrafficSimulation(route, TEST_CONFIG);
    const parkedRight: TrafficAgent = {
      id: 'parked_right',
      kind: 'parked_car',
      x: 0,
      z: 0,
      heading: Math.PI,
      s: 165,
      d: 2.2,
      speed: 0,
      targetSpeed: 0,
      width: 1.62,
      length: 4.15,
      height: 1.52,
      color: '#ccc',
      state: 'parked',
      hazardLights: true,
      brakeLights: false,
      blinker: 'none',
      waitTimer: 0,
      resolved: false,
      honked: false,
    };
    const oncoming: TrafficAgent = {
      id: 'onc_dodge',
      kind: 'oncoming_car',
      x: 0,
      z: 0,
      heading: Math.PI,
      s: 185,
      d: 1.8,
      speed: 8.5,
      targetSpeed: 8.5,
      width: 1.7,
      length: 4.2,
      height: 1.5,
      color: '#334155',
      state: 'cruising',
      hazardLights: false,
      brakeLights: false,
      blinker: 'none',
      waitTimer: 0,
      resolved: false,
      honked: false,
    };
    traffic.agents = [parkedRight, oncoming];

    for (let i = 0; i < 20; i++) {
      traffic.step(0.05, i * 0.05, makePlayer(90, -1.5, 6.0));
    }
    // Oncoming car shifts leftward toward centerline to avoid parkedRight
    expect(oncoming.d).toBeLessThan(1.0);
    expect(oncoming.state).toBe('yielding');
  });

  it('supports pedestrians crossing from the opposite (right) lane side', () => {
    const traffic = new TrafficSimulation(route, TEST_CONFIG);
    const pedRight: TrafficAgent = {
      id: 'ped_opp',
      kind: 'pedestrian',
      x: 0,
      z: 0,
      heading: -Math.PI / 2,
      s: 150,
      d: 3.1,
      homeD: 3.1,
      speed: 0,
      targetSpeed: 1.45,
      width: 0.55,
      length: 0.55,
      height: 1.68,
      color: '#333',
      state: 'waiting_crosswalk',
      pedIntent: 'assertive_cross',
      crossDirection: -1,
      hazardLights: false,
      brakeLights: false,
      blinker: 'none',
      waitTimer: 0,
      resolved: false,
      honked: false,
    };
    traffic.agents = [pedRight];

    for (let i = 0; i < 120; i++) {
      traffic.step(0.05, i * 0.05, makePlayer(130, -1.2, 5.5));
    }
    expect(pedRight.d).toBeLessThan(-2.5);
    expect(pedRight.resolved).toBe(true);
  });

  it('guarantees at least one left-side intersection bicycle dart-out event per drive', () => {
    const traffic = new TrafficSimulation(route, TEST_CONFIG);
    // Access scheduled slots through step() progression near the segment start -> mid -> end
    let sawDartCyclist = false;
    let dartMovedRight = false;
    for (let s = 20; s < route.totalLengthMeters - 20; s += 18) {
      traffic.step(0.05, s * 0.05, makePlayer(s, -1.3, 8.0));
      const dart = traffic.agents.find((a) => a.id === 'slot_dart_cyc_guaranteed');
      if (dart) {
        sawDartCyclist = true;
        const startD = dart.d;
        for (let k = 0; k < 25; k++) {
          traffic.step(0.05, s * 0.05 + k * 0.05, makePlayer(dart.s - 18, -1.3, 8.0));
        }
        if (dart.d > startD + 1.0) dartMovedRight = true;
        break;
      }
    }
    expect(sawDartCyclist).toBe(true);
    expect(dartMovedRight).toBe(true);
  });

  it('keeps same-direction rear cars at a safe following gap behind the player', () => {
    const traffic = new TrafficSimulation(route, TEST_CONFIG);
    const rear: TrafficAgent = {
      id: 'rear_test',
      kind: 'rear_car',
      x: 0,
      z: 0,
      heading: 0,
      s: 120,
      d: -1.4,
      homeD: -1.4,
      speed: 10.0,
      targetSpeed: 10.0,
      width: 1.7,
      length: 4.2,
      height: 1.5,
      color: '#64748b',
      state: 'cruising',
      hazardLights: false,
      brakeLights: false,
      blinker: 'none',
      waitTimer: 0,
      resolved: false,
      honked: false,
    };
    traffic.agents = [rear];

    // Player is cruising slowly at 2.0 m/s just 10m ahead in the same lane
    for (let i = 0; i < 20; i++) {
      traffic.step(0.05, i * 0.05, makePlayer(130, -1.4, 2.0));
    }
    expect(rear.state).toBe('yielding');
    expect(rear.speed).toBeLessThan(6.0);
  });

  it('suppresses oncoming cars and spreads same-direction cars across all lanes on oneway=true carriageways', () => {
    const onewayRoute = {
      ...route,
      samples: route.samples.map((s) => ({
        ...s,
        oneway: true,
        lanes: 3,
        roadWidth: 10.5,
        yellowCenterLine: false,
      })),
    };
    const traffic = new TrafficSimulation(onewayRoute, {
      ...TEST_CONFIG,
      trafficDensity: 100,
    });

    // Pre-seed an oncoming car to verify it is immediately cleared on oneway sections
    traffic.agents.push({
      id: 'legacy_oncoming',
      kind: 'oncoming_car',
      x: 0,
      z: 0,
      heading: Math.PI,
      s: 220,
      d: 2.0,
      speed: 10,
      targetSpeed: 10,
      width: 1.75,
      length: 4.3,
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

    const observedSameDirD: number[] = [];
    for (let i = 0; i < 300; i++) {
      const t = i * 0.05;
      traffic.step(0.05, t, makePlayer(100 + i * 0.6, -3.5, 12.0));
      expect(traffic.agents.some((a) => a.kind === 'oncoming_car')).toBe(false);
      for (const a of traffic.agents) {
        if (a.kind === 'lead_car' || a.kind === 'rear_car') {
          observedSameDirD.push(a.d);
        }
      }
    }

    // Should have spawned same-direction vehicles using the right side (d > 0) of the 3-lane oneway carriageway
    expect(observedSameDirD.length).toBeGreaterThan(0);
    expect(observedSameDirD.some((d) => d > 0.5)).toBe(true);
  });

  it('places oncoming cars & cyclists on the separated opposite carriageway across the median—never on ego oneway lanes', () => {
    const samples = Array.from({ length: 120 }, (_, idx) => {
      const s = idx * 5;
      return {
        s,
        lat: 35.475 + idx * 0.000045,
        lng: 139.622,
        x: 0,
        y: 0,
        z: -s,
        heading: 0,
        grade: 0,
        roadWidth: 10.5,
        lanes: 3,
        oneway: true,
        speedLimit: 50,
        category: 'arterial' as const,
        yellowCenterLine: false,
        hasSidewalk: true,
        curvature: 0,
      };
    });

    const dualRoute = {
      ...route,
      totalLengthMeters: 595,
      samples,
      features: [],
      surroundingRoads: [
        {
          id: 'opp_shin_yokohama',
          points: [
            { x: 14.5, y: 0, z: 10 },
            { x: 14.5, y: 0, z: -610 },
          ],
          roadWidth: 10.5,
          lanes: 3,
          oneway: true,
          category: 'arterial' as const,
          yellowCenterLine: false,
          hasSidewalk: true,
          isOppositeCarriageway: true,
        },
      ],
    };

    const oppInfo = findOppositeCarriagewayAtS(dualRoute.samples, dualRoute.surroundingRoads, 150);
    expect(oppInfo).not.toBeNull();
    expect(oppInfo!.centerD).toBeCloseTo(14.5, 1);
    expect(oppInfo!.lanes).toBe(3);

    const traffic = new TrafficSimulation(dualRoute, {
      ...TEST_CONFIG,
      trafficDensity: 100,
      pedestrianCyclistDensity: 100,
      hazardFrequency: 80,
      segmentStartS: 0,
      segmentEndS: 595,
    });

    let sawSeparatedOncomingCar = false;
    const halfRoad = 5.25;
    for (let i = 0; i < 320; i++) {
      const t = i * 0.05;
      traffic.step(0.05, t, makePlayer(50 + i * 0.8, -3.5, 12.0));
      for (const a of traffic.agents) {
        if (a.kind === 'oncoming_car') {
          // Oncoming cars MUST be across the central median inside the opposite carriageway [9.25, 19.75]
          expect(a.onSeparatedOpposite).toBe(true);
          expect(a.d).toBeGreaterThan(halfRoad + 2.5);
          expect(a.d).toBeLessThan(20.0);
          sawSeparatedOncomingCar = true;
        }
        if (a.kind === 'cyclist' && (a.crossDirection ?? 1) < 0) {
          // Opposite-direction cyclists MUST ride on the outer curb of the opposite carriageway (~19.1m), NEVER our median!
          expect(a.onSeparatedOpposite).toBe(true);
          expect(a.d).toBeGreaterThan(halfRoad + 6.0);
        }
        if (a.kind === 'parked_car' || a.kind === 'parked_truck') {
          // Parked vehicles on oneway=true MUST sit on the left curb (d < -3m), NEVER backwards along the central median!
          expect(a.d).toBeLessThan(-3.0);
        }
      }
    }

    expect(sawSeparatedOncomingCar).toBe(true);
  });

  it('aligns oncoming lanes and curb-tucked parked cars accurately on undivided 4-lane 2-way roads', () => {
    const fourLaneSample = {
      ...route.samples[0],
      oneway: false,
      lanes: 4,
      roadWidth: 13.0, // halfRoad = 6.5m -> two 3.25m lanes per direction
    };
    expect(computeOncomingLaneD(fourLaneSample, null, 0)).toBeCloseTo(4.875, 2); // outer oncoming lane center
    expect(computeOncomingLaneD(fourLaneSample, null, 1)).toBeCloseTo(1.625, 2); // inner oncoming lane center
    // Left parked car (width 1.62m) tucks cleanly at left curb (~-5.47m), not middle lane!
    expect(computeParkedVehicleD(6.5, 1.62, -1)).toBeCloseTo(-5.47, 1);
  });
});


