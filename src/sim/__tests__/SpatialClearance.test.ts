import { describe, expect, it } from 'vitest';
import {
  VEHICLE_SPECS,
  type RouteSample,
  type TrafficAgent,
  type VehicleState,
} from '../../types/sim';
import { computeSpatialClearance } from '../SpatialClearance';

const SAMPLE_NARROW: RouteSample = {
  s: 100,
  lat: 35.66,
  lng: 139.54,
  x: 0,
  y: 0,
  z: -100,
  heading: 0,
  grade: 0,
  roadWidth: 5.4, // halfRoad = 2.7m
  lanes: 2,
  speedLimit: 30,
  category: 'residential',
  yellowCenterLine: false,
  hasSidewalk: false,
  curvature: 0,
};

function makeVehicle(d: number): VehicleState {
  return {
    x: 0,
    z: 0,
    heading: 0,
    speed: 4,
    steerAngle: 0,
    gear: 'D',
    engineOn: true,
    seatbeltOn: true,
    parkingBrakeOn: false,
    headlightsOn: false,
    wipersOn: false,
    blinker: 'none',
    s: 100,
    d,
    lateralAccel: 0,
    longitudinalAccel: 0,
    pitch: 0,
    wheelSteerVisual: 0,
  };
}

describe('SpatialClearance', () => {
  it('computes accurate left white-line cm distance and centered lane status', () => {
    // Compact car width = 1.70m (half = 0.85m); road halfWidth = 2.70m
    // At d = -1.40m -> left body edge = -2.25m -> 45cm inside left edge (-2.70m)
    const res = computeSpatialClearance(makeVehicle(-1.4), VEHICLE_SPECS.compact, SAMPLE_NARROW, []);
    expect(res.leftEdgeCm).toBe(45);
    expect(res.laneStatus).toBe('centered');
    expect(res.nearestHazard).toBeNull();
  });

  it('computes both body-to-body and door-mirror-to-door-mirror cm clearance for oncoming cars', () => {
    const oncoming: TrafficAgent = {
      id: 'onc_1',
      kind: 'oncoming_car',
      x: 0,
      z: 0,
      heading: Math.PI,
      s: 108,
      d: 1.0, // width 1.70m -> left edge of oncoming at d = +0.15m
      speed: 5,
      targetSpeed: 5,
      width: 1.7,
      length: 4.2,
      height: 1.5,
      color: '#333',
      state: 'yielding',
      hazardLights: false,
      brakeLights: false,
      blinker: 'none',
      waitTimer: 0,
      resolved: false,
      honked: false,
    };
    // Player at d = -1.30m (right edge at -0.45m) -> body gap = 0.15 - (-0.45) = 0.60m = 60cm
    // Door mirrors subtract 18cm + 18cm = 36cm -> mirror gap = 24cm (caution!)
    const res = computeSpatialClearance(
      makeVehicle(-1.3),
      VEHICLE_SPECS.compact,
      SAMPLE_NARROW,
      [oncoming],
    );
    expect(res.nearestHazard).not.toBeNull();
    expect(res.nearestHazard!.label).toBe('対向車');
    expect(res.nearestHazard!.bodyGapCm).toBe(60);
    expect(res.nearestHazard!.mirrorGapCm).toBe(24);
    expect(res.nearestHazard!.severity).toBe('caution');
  });
});
