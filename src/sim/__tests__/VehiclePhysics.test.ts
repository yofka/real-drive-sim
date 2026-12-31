import { describe, expect, it } from 'vitest';
import type { ControlInputState } from '../../types/sim';
import { buildDrillNarrowRoute } from '../../services/presetRoutes';
import { VehiclePhysics } from '../VehiclePhysics';

const NEUTRAL_INPUT: ControlInputState = {
  steer: 0,
  throttle: 0,
  brake: 0,
  lookOffset: 0,
  horn: false,
  source: 'keyboard',
  connectedWheelName: null,
};

describe('VehiclePhysics', () => {
  const route = buildDrillNarrowRoute();

  it('enforces pre-drive routine readiness and exhibits realistic AT creep in D and R', () => {
    const car = new VehiclePhysics('compact', 'clear', route.samples, 0, true);
    expect(car.isPreDriveReady()).toBe(false);

    // Complete pre-drive routine
    car.state.seatbeltOn = true;
    car.state.engineOn = true;
    car.setGear('D', 1);
    car.state.parkingBrakeOn = false;
    expect(car.isPreDriveReady()).toBe(true);

    // Step 2.5s with zero throttle -> AT creep should move car forward ~5-6 km/h
    for (let i = 0; i < 125; i++) {
      car.step(0.02, NEUTRAL_INPUT, route.samples);
    }
    const creepKmh = car.state.speed * 3.6;
    expect(creepKmh).toBeGreaterThan(4.0);
    expect(creepKmh).toBeLessThan(7.0);

    // Stop and shift into R -> reverse creep
    car.state.speed = 0;
    car.setGear('R', 1);
    for (let i = 0; i < 100; i++) {
      car.step(0.02, NEUTRAL_INPUT, route.samples);
    }
    expect(car.state.speed).toBeLessThan(-0.8);
  });

  it('increases braking distance in rain weather by roughly 1.3x', () => {
    const dryCar = new VehiclePhysics('compact', 'clear', route.samples, 20, false);
    const rainCar = new VehiclePhysics('compact', 'rain', route.samples, 20, false);

    dryCar.state.speed = 13.89; // 50 km/h
    rainCar.state.speed = 13.89;

    const brakeInput: ControlInputState = { ...NEUTRAL_INPUT, brake: 0.9 };
    const startDryS = dryCar.state.s;
    const startRainS = rainCar.state.s;

    for (let i = 0; i < 300; i++) {
      if (dryCar.state.speed > 0.01) dryCar.step(0.02, brakeInput, route.samples);
      if (rainCar.state.speed > 0.01) rainCar.step(0.02, brakeInput, route.samples);
    }

    const dryDist = dryCar.state.s - startDryS;
    const rainDist = rainCar.state.s - startRainS;
    expect(rainDist / dryDist).toBeGreaterThan(1.2);
    expect(rainDist / dryDist).toBeLessThan(1.45);
  });

  it('differentiates Kei vs Minivan widths and turning radii', () => {
    const kei = new VehiclePhysics('kei', 'clear', route.samples, 0, false);
    const minivan = new VehiclePhysics('minivan', 'clear', route.samples, 0, false);
    expect(kei.spec.width).toBeLessThan(minivan.spec.width);
    expect(kei.spec.minTurnRadius).toBeLessThan(minivan.spec.minTurnRadius);
  });

  it('applies gravity on steep Yokohama uphill and downhill grades', () => {
    const makeSlopedSamples = (grade: number) =>
      Array.from({ length: 60 }, (_, idx) => {
        const s = idx * 4;
        return {
          s,
          lat: 35.45,
          lng: 139.63,
          x: 0,
          y: s * grade,
          z: -s,
          heading: 0,
          grade,
          roadWidth: 7,
          lanes: 2,
          speedLimit: 40,
          category: 'residential' as const,
          yellowCenterLine: false,
          hasSidewalk: true,
          curvature: 0,
        };
      });

    // -7% downhill: coasting with zero throttle naturally accelerates the car
    const downhillSamples = makeSlopedSamples(-0.07);
    const downCar = new VehiclePhysics('compact', 'clear', downhillSamples, 16, false);
    downCar.state.speed = 6.0; // 21.6 km/h
    for (let i = 0; i < 150; i++) {
      downCar.step(0.02, NEUTRAL_INPUT, downhillSamples);
    }
    expect(downCar.state.speed).toBeGreaterThan(7.0);
    expect(downCar.state.roadGrade).toBeCloseTo(-0.07, 2);
    expect(downCar.state.roadPitch).toBeLessThan(-0.04);

    // +7% uphill: coasting decelerates faster, and AT hill-start assist prevents rollback in D
    const uphillSamples = makeSlopedSamples(0.07);
    const upCar = new VehiclePhysics('compact', 'clear', uphillSamples, 16, false);
    upCar.state.speed = 6.0;
    for (let i = 0; i < 200; i++) {
      upCar.step(0.02, NEUTRAL_INPUT, uphillSamples);
    }
    expect(upCar.state.speed).toBeLessThan(3.5);
    expect(upCar.state.speed).toBeGreaterThanOrEqual(0);
    expect(upCar.state.roadPitch).toBeGreaterThan(0.04);
  });

  it('supports Free Run jump arc, no off-road slowdown, and higher speed', () => {
    const car = new VehiclePhysics('compact', 'clear', route.samples, 20, false, true);
    expect(car.freeRun).toBe(true);
    expect(car.triggerJump()).toBe(true);

    let peakJump = 0;
    for (let i = 0; i < 60; i++) {
      car.step(0.02, { ...NEUTRAL_INPUT, throttle: 1.0 }, route.samples);
      if (car.jumpY > peakJump) peakJump = car.jumpY;
    }
    expect(peakJump).toBeGreaterThan(1.5);
    expect(car.jumpY).toBe(0);
    expect(car.constrainToCorridor(route.samples)).toBe(false);
    expect(car.state.speed).toBeGreaterThan(4.5);
  });
});
