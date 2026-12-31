import type { RouteSample, TrafficAgent, VehicleSpec, VehicleState } from '../types/sim';

export const OWN_MIRROR_PROTRUSION_M = 0.18; // 18 cm per side for Japanese passenger cars
export const OTHER_CAR_MIRROR_PROTRUSION_M = 0.18;

export interface NearbyClearanceInfo {
  agentId: string;
  label: string;
  side: 'left' | 'right';
  bodyGapCm: number;
  mirrorGapCm: number;
  severity: 'safe' | 'caution' | 'danger';
}

export interface SpatialClearanceTelemetry {
  leftEdgeCm: number; // distance from left body edge to left asphalt white line
  rightCenterLineCm: number; // distance from right body edge to road center line (d=0)
  laneCenterOffsetCm: number; // 0 = centered in left lane, negative = too far left, positive = too far right
  laneStatus: 'centered' | 'slightly_left' | 'slightly_right' | 'edge_warning';
  nearestHazard: NearbyClearanceInfo | null;
}

/**
 * Computes real-time vehicle spatial awareness metrics in centimeters:
 * - Position relative to left lane center & left road edge
 * - Exact body-to-body AND door-mirror-to-door-mirror lateral clearance to nearby oncoming cars,
 *   parked vehicles, cyclists, and pedestrians.
 */
export function computeSpatialClearance(
  vehicle: VehicleState,
  spec: VehicleSpec,
  sample: RouteSample,
  agents: TrafficAgent[],
): SpatialClearanceTelemetry {
  const halfRoad = sample.roadWidth / 2;
  const halfCar = spec.width / 2;

  // Left body edge is at (vehicle.d - halfCar); road left edge is at (-halfRoad)
  const leftEdgeM = vehicle.d - halfCar - -halfRoad;
  const leftEdgeCm = Math.round(leftEdgeM * 100);

  // Right body edge is at (vehicle.d + halfCar); center line is at d = 0
  const rightCenterLineM = 0 - (vehicle.d + halfCar);
  const rightCenterLineCm = Math.round(rightCenterLineM * 100);

  // Ideal center of Japan left lane
  const idealLaneD = -Math.max(1.05, Math.min(halfRoad - halfCar - 0.35, halfRoad * 0.52));
  const laneCenterOffsetCm = Math.round((vehicle.d - idealLaneD) * 100);

  let laneStatus: SpatialClearanceTelemetry['laneStatus'] = 'centered';
  if (leftEdgeCm < 15 || rightCenterLineCm < -15) {
    laneStatus = 'edge_warning';
  } else if (laneCenterOffsetCm <= -22) {
    laneStatus = 'slightly_left';
  } else if (laneCenterOffsetCm >= 22) {
    laneStatus = 'slightly_right';
  }

  // Find closest laterally relevant hazard within +-18m longitudinally
  let nearestHazard: NearbyClearanceInfo | null = null;
  let bestScore = Infinity;

  for (const a of agents) {
    const ds = Math.abs(a.s - vehicle.s);
    const longClear = ds - (spec.length / 2 + a.length / 2);
    if (longClear > 16) continue;

    const lateralCenterDiff = a.d - vehicle.d;
    const bodyGapM = Math.abs(lateralCenterDiff) - (halfCar + a.width / 2);
    if (bodyGapM > 2.6) continue;

    const otherHasMirrors =
      a.kind === 'oncoming_car' ||
      a.kind === 'parked_car' ||
      a.kind === 'parked_truck' ||
      a.kind === 'lead_car' ||
      a.kind === 'rear_car';
    const mirrorPenalty =
      OWN_MIRROR_PROTRUSION_M + (otherHasMirrors ? OTHER_CAR_MIRROR_PROTRUSION_M : 0);
    const mirrorGapM = bodyGapM - mirrorPenalty;

    const priorityScore = Math.max(0, longClear) * 0.15 + Math.max(-0.5, mirrorGapM);
    if (priorityScore < bestScore) {
      bestScore = priorityScore;
      const bodyGapCm = Math.round(bodyGapM * 100);
      const mirrorGapCm = Math.round(mirrorGapM * 100);
      const label =
        a.kind === 'oncoming_car'
          ? '対向車'
          : a.kind === 'parked_truck'
            ? '路駐トラック'
            : a.kind === 'parked_car'
              ? '路駐車両'
              : a.kind === 'cyclist'
                ? '自転車'
                : a.kind === 'lead_car'
                  ? '前走車'
                  : a.kind === 'rear_car'
                    ? '後続・並走車'
                    : '歩行者';

      const isVulnerable = a.kind === 'cyclist' || a.kind === 'pedestrian' || a.kind === 'student';
      const severity: NearbyClearanceInfo['severity'] = isVulnerable
        ? bodyGapCm < 85
          ? 'danger'
          : bodyGapCm < 140
            ? 'caution'
            : 'safe'
        : mirrorGapCm < 18
          ? 'danger'
          : mirrorGapCm < 45
            ? 'caution'
            : 'safe';

      nearestHazard = {
        agentId: a.id,
        label,
        side: lateralCenterDiff >= 0 ? 'right' : 'left',
        bodyGapCm,
        mirrorGapCm,
        severity,
      };
    }
  }

  return {
    leftEdgeCm,
    rightCenterLineCm,
    laneCenterOffsetCm,
    laneStatus,
    nearestHazard,
  };
}
