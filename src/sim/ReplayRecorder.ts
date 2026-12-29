import type {
  ReplayClip,
  ReplayFrame,
  TrafficAgent,
  VehicleState,
} from '../types/sim';

interface PendingClip {
  id: string;
  incidentId: string;
  title: string;
  focusTimeSec: number;
  captureUntilSec: number;
}

/**
 * Lightweight 10Hz dashcam ring-buffer recorder that captures +-10 seconds
 * around every violation or near-miss for 3D debrief replay.
 */
export class ReplayRecorder {
  private buffer: ReplayFrame[] = [];
  private maxBufferDurationSec = 25;
  private sampleIntervalSec = 0.1;
  private lastSampleTime = -1;
  private pendingClips: PendingClip[] = [];
  private finalizedClips: Record<string, ReplayClip> = {};

  public recordFrame(t: number, vehicle: VehicleState, agents: TrafficAgent[], braking: boolean): void {
    if (this.lastSampleTime >= 0 && t - this.lastSampleTime < this.sampleIntervalSec) {
      return;
    }
    this.lastSampleTime = t;

    const nearbyAgents = agents
      .filter((a) => Math.hypot(a.x - vehicle.x, a.z - vehicle.z) < 75)
      .map((a) => ({
        id: a.id,
        kind: a.kind,
        x: a.x,
        z: a.z,
        heading: a.heading,
        width: a.width,
        length: a.length,
        color: a.color,
        hazardLights: a.hazardLights,
      }));

    this.buffer.push({
      t,
      x: vehicle.x,
      z: vehicle.z,
      heading: vehicle.heading,
      speedKmh: Math.abs(vehicle.speed) * 3.6,
      steer: vehicle.steerAngle,
      blinker: vehicle.blinker,
      braking,
      agents: nearbyAgents,
    });

    const cutoff = t - this.maxBufferDurationSec;
    while (this.buffer.length > 0 && this.buffer[0].t < cutoff) {
      this.buffer.shift();
    }

    // Finalize any pending clips whose post-event window has elapsed
    for (let i = this.pendingClips.length - 1; i >= 0; i--) {
      const pending = this.pendingClips[i];
      if (t >= pending.captureUntilSec) {
        this.finalizeClip(pending);
        this.pendingClips.splice(i, 1);
      }
    }
  }

  public scheduleClipForIncident(incidentId: string, title: string, focusTimeSec: number): string {
    const clipId = `clip_${incidentId}`;
    this.pendingClips.push({
      id: clipId,
      incidentId,
      title,
      focusTimeSec,
      captureUntilSec: focusTimeSec + 5.0,
    });
    return clipId;
  }

  private finalizeClip(pending: PendingClip): void {
    const startT = pending.focusTimeSec - 7.0;
    const endT = pending.captureUntilSec;
    const frames = this.buffer.filter((f) => f.t >= startT && f.t <= endT);
    if (frames.length > 0) {
      this.finalizedClips[pending.id] = {
        id: pending.id,
        incidentId: pending.incidentId,
        title: pending.title,
        focusTimeSec: pending.focusTimeSec,
        frames: frames.map((f) => ({ ...f, agents: f.agents.map((a) => ({ ...a })) })),
      };
    }
  }

  public flushAll(): Record<string, ReplayClip> {
    for (const pending of this.pendingClips) {
      this.finalizeClip(pending);
    }
    this.pendingClips = [];
    return { ...this.finalizedClips };
  }
}
