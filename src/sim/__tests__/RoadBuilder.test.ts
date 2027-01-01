import { describe, expect, it } from 'vitest';
import {
  RoadBuilder,
  computeIntersectionCrosswalks,
  computeIntersectionPlazaGeometry,
  computeIntersectionPlazaPolygon,
} from '../RoadBuilder';
import type { IntersectionCluster, RouteData } from '../../types/sim';

describe('RoadBuilder Step 2: filleted plazas, full-arm crosswalks, and Japanese diagonal multi-signals', () => {
  const izumichoCluster: IntersectionCluster = {
    id: 'ix_izumicho',
    s: 80,
    x: 0,
    y: 0,
    z: 0,
    approachHeading: 0,
    grade: 0,
    name: '泉町',
    hasSignal: true,
    hasCrosswalk: true,
    hasRightTurnArrow: true,
    signalFeatureIndex: 0,
    dualExtraRight: 14.5,
    plazaRadius: 14,
    arms: [
      { heading: -Math.PI * 0.42, roadWidth: 7.5, lanes: 2, oneway: false, role: 'cross' },
      { heading: 0, roadWidth: 10.5, lanes: 3, oneway: true, role: 'cross' },
      { heading: Math.PI * 0.52, roadWidth: 9.2, lanes: 2, oneway: false, role: 'ego_out' },
      { heading: Math.PI, roadWidth: 10.5, lanes: 3, oneway: true, role: 'ego_in' },
    ],
  };

  it('builds a clean closed filleted plaza polygon with finite bounded vertices and convex corner aprons', () => {
    const geom = computeIntersectionPlazaGeometry(izumichoCluster);
    const poly = computeIntersectionPlazaPolygon(izumichoCluster);

    expect(poly.length).toBeGreaterThanOrEqual(16);
    expect(geom.corners.length).toBe(4);
    for (const p of poly) {
      expect(Number.isFinite(p.x)).toBe(true);
      expect(Number.isFinite(p.z)).toBe(true);
      expect(Math.hypot(p.x, p.z)).toBeLessThan(38);
    }

    // Dual-carriageway right expansion pushes the plaza positively into +X
    const maxX = Math.max(...poly.map((p) => p.x));
    expect(maxX).toBeGreaterThan(18);
  });

  it('handles 3-way T-junctions cleanly without NaN or parallel-line blowups', () => {
    const tJunction: IntersectionCluster = {
      id: 'ix_t',
      s: 120,
      x: 0,
      y: 0,
      z: 0,
      approachHeading: 0,
      grade: 0.04,
      hasSignal: false,
      hasCrosswalk: true,
      hasRightTurnArrow: false,
      plazaRadius: 9,
      arms: [
        { heading: 0, roadWidth: 7.2, lanes: 2, oneway: false, role: 'ego_out' },
        { heading: Math.PI / 2, roadWidth: 6.4, lanes: 2, oneway: false, role: 'cross' },
        { heading: Math.PI, roadWidth: 7.2, lanes: 2, oneway: false, role: 'ego_in' },
      ],
    };

    const geom = computeIntersectionPlazaGeometry(tJunction);
    expect(geom.polygon.length).toBeGreaterThanOrEqual(10);
    // 3-way T-junction has 2 convex corners on the East side and 1 straight West curb
    expect(geom.corners.length).toBe(2);
    for (const p of geom.polygon) {
      expect(Number.isFinite(p.x)).toBe(true);
      expect(Number.isFinite(p.z)).toBe(true);
      expect(Math.hypot(p.x, p.z)).toBeLessThan(30);
    }
  });

  it('places crosswalks outside the corner fillets on every radiating arm with approaching stop lines', () => {
    const geom = computeIntersectionPlazaGeometry(izumichoCluster);
    const crosswalks = computeIntersectionCrosswalks(izumichoCluster);

    expect(crosswalks).toHaveLength(izumichoCluster.arms.length);
    for (let i = 0; i < crosswalks.length; i++) {
      const cw = crosswalks[i];
      const m = geom.armMetrics[i];
      const dist = Math.hypot(cw.x, cw.z);
      expect(dist).toBeGreaterThan(m.reach);
      expect(cw.width).toBeGreaterThan(m.arm.roadWidth * 0.85);
      // Ego approach & two-way cross arms receive stop lines outside their crosswalks
      if (m.arm.role === 'ego_in' || !m.arm.oneway) {
        expect(cw.stopLine).toBeDefined();
        const stopDist = Math.hypot(cw.stopLine!.x, cw.stopLine!.z);
        expect(stopDist).toBeGreaterThan(dist);
      }
    }
  });

  it('renders far-side main + auxiliary + right-arrow + pedestrian + inverse-phase cross signals and synchronizes phases', () => {
    const samples = Array.from({ length: 45 }, (_, i) => ({
      s: i * 4,
      lat: 35.4754,
      lng: 139.6227,
      x: 0,
      y: 0,
      z: 80 - i * 4,
      heading: 0,
      curvature: 0,
      grade: 0,
      roadWidth: 10.5,
      lanes: 3,
      speedLimit: 50,
      category: 'arterial' as const,
      yellowCenterLine: false,
      hasSidewalk: true,
      oneway: true,
    }));

    const route: RouteData = {
      id: 'test_izumi',
      name: 'Test Izumicho',
      source: 'osm',
      origin: { lat: 35.4754, lng: 139.6227 },
      startLabel: 'Start',
      endLabel: 'End',
      totalLengthMeters: 176,
      estimatedMinutes: 2,
      samples,
      features: [
        {
          id: 'sig_0',
          kind: 'traffic_signal',
          s: 80,
          lat: 35.4754,
          lng: 139.6227,
          x: 0,
          y: 0,
          z: 0,
          heading: 0,
          grade: 0,
          junctionName: '泉町',
          label: '泉町（信号交差点）',
        },
      ],
      buildings: [],
      intersections: [izumichoCluster],
      chapters: [
        { id: 'c0', title: 'All', subtitle: '', startS: 0, endS: 176, estimatedMinutes: 2 },
      ],
    };

    const rb = new RoadBuilder(route, 0, 176, false);

    const egoHeads = rb.signals.filter((s) => s.role === 'ego');
    const crossHeads = rb.signals.filter((s) => s.role === 'cross');
    const pedHeads = rb.signals.filter((s) => s.role === 'pedestrian');
    const pedCrossHeads = rb.signals.filter((s) => s.role === 'pedestrian_cross');

    // Wide arterial gets both far-left main and far-right auxiliary ego signal heads with right-turn arrows
    expect(egoHeads.length).toBe(2);
    expect(egoHeads.every((h) => Boolean(h.rightArrowBulb))).toBe(true);
    // Cross street gets perpendicular vehicular signals
    expect(crossHeads.length).toBeGreaterThanOrEqual(1);
    // Pedestrian signals for both axes
    expect(pedHeads.length).toBeGreaterThanOrEqual(1);
    expect(pedCrossHeads.length).toBeGreaterThanOrEqual(1);

    // Phase 1: Ego GREEN -> cross-street RED, ego pedestrian GREEN, cross pedestrian RED
    rb.updateSignalLights(() => 'green');
    expect(egoHeads[0].greenBulb.emissiveIntensity).toBeGreaterThan(1.0);
    expect(egoHeads[0].redBulb.emissiveIntensity).toBeLessThan(0.2);
    expect(egoHeads[0].rightArrowBulb!.emissiveIntensity).toBeGreaterThan(1.0);
    expect(crossHeads[0].greenBulb.emissiveIntensity).toBeLessThan(0.2);
    expect(crossHeads[0].redBulb.emissiveIntensity).toBeGreaterThan(1.0);
    expect(pedHeads[0].greenBulb.emissiveIntensity).toBeGreaterThan(1.0);
    expect(pedCrossHeads[0].redBulb.emissiveIntensity).toBeGreaterThan(1.0);

    // Phase 2: Ego RED -> cross-street flips GREEN, ego pedestrian RED, cross pedestrian GREEN
    rb.updateSignalLights(() => 'red');
    expect(egoHeads[0].greenBulb.emissiveIntensity).toBeLessThan(0.2);
    expect(egoHeads[0].redBulb.emissiveIntensity).toBeGreaterThan(1.0);
    expect(egoHeads[0].rightArrowBulb!.emissiveIntensity).toBeLessThan(0.2);
    expect(crossHeads[0].greenBulb.emissiveIntensity).toBeGreaterThan(1.0);
    expect(crossHeads[0].redBulb.emissiveIntensity).toBeLessThan(0.2);
    expect(pedHeads[0].redBulb.emissiveIntensity).toBeGreaterThan(1.0);
    expect(pedCrossHeads[0].greenBulb.emissiveIntensity).toBeGreaterThan(1.0);
  });
});
