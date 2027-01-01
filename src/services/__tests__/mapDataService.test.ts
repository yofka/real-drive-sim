import { describe, expect, it } from 'vitest';
import {
  classifyRoadFromTags,
  extractIntersections,
  extractSurroundingRoadWays,
  matchRoutePointToOsmWay,
  projectOsmWaysToLocal,
} from '../mapDataService';
import { geoToLocalXZ, localXZToGeo, resamplePolyline } from '../geoProjection';
import type { RouteFeature } from '../../types/sim';

describe('mapDataService Step 1: OSM way matching, oneway, turn:lanes & surrounding roads', () => {
  const origin = { lat: 35.4754, lng: 139.6227 };

  const ptToGeom = (x: number, z: number) => {
    const g = localXZToGeo(x, z, origin);
    return { lat: g.lat, lon: g.lng };
  };

  it('classifies oneway=yes multi-lane arterials without doubling lanes or drawing a yellow centerline', () => {
    const attrs = classifyRoadFromTags({
      highway: 'primary',
      name: '新横浜通り',
      oneway: 'yes',
      lanes: '3',
      'turn:lanes': 'through|through|right',
      maxspeed: '50',
    });

    expect(attrs.oneway).toBe(true);
    expect(attrs.lanes).toBe(3);
    expect(attrs.yellowCenterLine).toBe(false);
    expect(attrs.roadWidth).toBeGreaterThan(9.5);
    expect(attrs.roadWidth).toBeLessThan(12.5);
    expect(attrs.turnLanes).toEqual(['through', 'through', 'right']);
    expect(attrs.roadName).toBe('新横浜通り');
  });

  it('matches the exact northbound oneway carriageway via segment distance + heading, never a closer side-street centroid or southbound oneway', () => {
    const ways = projectOsmWaysToLocal(
      [
        // Long northbound arterial (x = 0, z = +200 -> -200; centroid at z=0 is far from z=+160!)
        {
          id: 1001,
          tags: { highway: 'primary', name: '新横浜通り(北行)', oneway: 'yes', lanes: '3', 'turn:lanes': 'through|through|right' },
          geometry: [ptToGeom(0, 200), ptToGeom(0, -200)],
        },
        // Parallel southbound opposite carriageway (x = +14, z = -200 -> +200)
        {
          id: 1002,
          tags: { highway: 'primary', name: '新横浜通り(南行)', oneway: 'yes', lanes: '3' },
          geometry: [ptToGeom(14, -200), ptToGeom(14, 200)],
        },
        // Short residential side street whose centroid is much closer to (0, 160) than way 1001's centroid!
        {
          id: 1003,
          tags: { highway: 'residential', lanes: '1' },
          geometry: [ptToGeom(-22, 160), ptToGeom(-6, 160)],
        },
      ],
      origin,
    );

    // Query at (0.3, 160) heading North (heading = 0)
    const matchedNorth = matchRoutePointToOsmWay(0.3, 160, 0, ways);
    expect(matchedNorth?.way.id).toBe(1001);
    expect(matchedNorth?.reverseDirection).toBe(false);

    // Even if queried slightly right of center at (6.5, 160) heading North, southbound oneway (1002) is rejected!
    const matchedStillNorth = matchRoutePointToOsmWay(6.5, 160, 0, ways);
    expect(matchedStillNorth?.way.id).toBe(1001);

    // Query on southbound carriageway (14, 160) heading South (heading = PI) picks southbound 1002!
    const matchedSouth = matchRoutePointToOsmWay(14, 160, Math.PI, ways);
    expect(matchedSouth?.way.id).toBe(1002);
  });

  it('extracts parallel opposite carriageway (isOppositeCarriageway) and angled cross streets while clipping ego overlap', () => {
    const rawRoute = [
      { ...localXZToGeo(0, 80, origin), roadWidth: 10.5, lanes: 3, speedLimit: 50, category: 'arterial' as const, yellowCenterLine: false, hasSidewalk: true, oneway: true },
      { ...localXZToGeo(0, -80, origin), roadWidth: 10.5, lanes: 3, speedLimit: 50, category: 'arterial' as const, yellowCenterLine: false, hasSidewalk: true, oneway: true },
    ];
    const samples = resamplePolyline(rawRoute, origin, 4);
    // Verify origin matches expected local coords
    const check0 = geoToLocalXZ(samples[0], origin);
    expect(Math.hypot(check0.x - 0, check0.z - 80)).toBeLessThan(0.5);

    const ways = projectOsmWaysToLocal(
      [
        // Ego way itself -> should be clipped out completely!
        {
          id: 2001,
          tags: { highway: 'primary', oneway: 'yes', lanes: '3' },
          geometry: [ptToGeom(0, 80), ptToGeom(0, 0), ptToGeom(0, -80)],
        },
        // Parallel opposite carriageway at x = +15m (gap ~ 4.5m median) -> kept with isOppositeCarriageway = true
        {
          id: 2002,
          tags: { highway: 'primary', oneway: 'yes', lanes: '3' },
          geometry: [ptToGeom(15, -80), ptToGeom(15, 0), ptToGeom(15, 80)],
        },
        // Real angled cross street (Izumicho Dori branching ESE at ~+18 deg) -> kept, non-opposite
        {
          id: 2003,
          tags: { highway: 'secondary', name: '泉町通り', lanes: '4' },
          geometry: [ptToGeom(0, 0), ptToGeom(40, 13), ptToGeom(80, 26)],
        },
      ],
      origin,
    );

    const surrounding = extractSurroundingRoadWays(ways, samples, 115);

    // Ego way 2001 is clipped out
    expect(surrounding.some((r) => r.id.startsWith('osm_road_2001_'))).toBe(false);

    // Opposite carriageway 2002 is preserved and flagged as opposite
    const opp = surrounding.find((r) => r.id.startsWith('osm_road_2002_'));
    expect(opp).toBeDefined();
    expect(opp?.isOppositeCarriageway).toBe(true);
    expect(opp?.oneway).toBe(true);
    expect(opp?.lanes).toBe(3);

    // Angled cross street 2003 is preserved as a non-opposite cross street
    const cross = surrounding.find((r) => r.id.startsWith('osm_road_2003_'));
    expect(cross).toBeDefined();
    expect(cross?.isOppositeCarriageway).toBe(false);
    expect(cross?.name).toBe('泉町通り');
  });

  it('clusters Izumicho-like dual-carriageway traffic_signal + turn_right with oblique cross arms, dualExtraRight, and nameplate', () => {
    const rawRoute = [
      { ...localXZToGeo(0, 80, origin), roadWidth: 10.5, lanes: 3, speedLimit: 50, category: 'arterial' as const, yellowCenterLine: false, hasSidewalk: true, oneway: true, turnLanes: ['through', 'through', 'right'] },
      { ...localXZToGeo(0, 0, origin), roadWidth: 10.5, lanes: 3, speedLimit: 50, category: 'arterial' as const, yellowCenterLine: false, hasSidewalk: true, oneway: true, turnLanes: ['through', 'through', 'right'] },
      { ...localXZToGeo(80, 0, origin), roadWidth: 9.2, lanes: 2, speedLimit: 40, category: 'shopping' as const, yellowCenterLine: true, hasSidewalk: true, oneway: false },
    ];
    const samples = resamplePolyline(rawRoute, origin, 4);

    const ways = projectOsmWaysToLocal(
      [
        // Parallel southbound opposite carriageway on Shin-Yokohama Dori
        {
          id: 3001,
          tags: { highway: 'primary', oneway: 'yes', lanes: '3' },
          geometry: [ptToGeom(15, -80), ptToGeom(15, 0), ptToGeom(15, 80)],
        },
        // Straight-ahead continuation north of Izumicho + oblique WNW cross street
        {
          id: 3002,
          tags: { highway: 'primary', oneway: 'yes', lanes: '3' },
          geometry: [ptToGeom(0, 0), ptToGeom(0, -60)],
        },
        {
          id: 3003,
          tags: { highway: 'secondary', lanes: '2' },
          geometry: [ptToGeom(-50, -18), ptToGeom(0, 0), ptToGeom(50, 18)],
        },
      ],
      origin,
    );
    const surrounding = extractSurroundingRoadWays(ways, samples, 115);

    const features: RouteFeature[] = [
      {
        id: 'sig_izumi',
        kind: 'traffic_signal',
        s: 76,
        lat: origin.lat,
        lng: origin.lng,
        x: 0,
        y: 0,
        z: 4,
        heading: 0,
        grade: 0,
        label: '信号交差点',
      },
      {
        id: 'turn_izumi',
        kind: 'turn_right',
        s: 80,
        lat: origin.lat,
        lng: origin.lng,
        x: 0,
        y: 0,
        z: 0,
        heading: 0,
        grade: 0,
        label: '泉町を右折',
      },
    ];

    const intersections = extractIntersections(samples, features, surrounding, [
      { x: 6, z: -2, name: '泉町' },
    ]);

    expect(intersections).toHaveLength(1);
    const ix = intersections[0];
    expect(ix.name).toBe('泉町');
    expect(ix.hasSignal).toBe(true);
    expect(ix.signalFeatureIndex).toBe(0);
    expect(ix.hasRightTurnArrow).toBe(true);
    expect(ix.dualExtraRight).toBeGreaterThan(10);
    // ego_in (South), ego_out (East), straight continuation (North), oblique cross (WNW)
    expect(ix.arms.length).toBeGreaterThanOrEqual(4);
    expect(ix.arms.some((a) => a.role === 'ego_in')).toBe(true);
    expect(ix.arms.some((a) => a.role === 'ego_out')).toBe(true);
    expect(ix.arms.some((a) => a.role === 'cross')).toBe(true);
  });
});
