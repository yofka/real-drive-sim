import { describe, expect, it } from 'vitest';
import { buildPresetCommuteRoute } from '../../services/presetRoutes';
import { CarNavVoice } from '../CarNavVoice';

describe('CarNavVoice', () => {
  const route = buildPresetCommuteRoute();

  it('announces start and triggers 300m -> 100m -> 35m turn-by-turn Japanese voice callouts once each', () => {
    const spoken: string[] = [];
    const nav = new CarNavVoice(route, 0, route.totalLengthMeters, false, (text) => {
      spoken.push(text);
    });

    nav.announceStart();
    expect(spoken[0]).toContain('ルート案内を開始します');

    // Find first left/right maneuver on preset route
    const firstTurn = route.features.find(
      (f) => f.kind === 'turn_left' || f.kind === 'turn_right' || f.label.includes('右折') || f.label.includes('左折'),
    )!;
    expect(firstTurn).toBeDefined();

    // Approach at 290m, 100m, and 30m
    nav.step(Math.max(0, firstTurn.s - 280));
    nav.step(Math.max(0, firstTurn.s - 260)); // should NOT duplicate 300m callout
    nav.step(Math.max(0, firstTurn.s - 95));
    nav.step(Math.max(0, firstTurn.s - 30));

    expect(spoken.some((s) => s.includes('300メートル先'))).toBe(true);
    expect(spoken.some((s) => s.includes('100メートル先'))).toBe(true);
    expect(spoken.some((s) => s.includes('まもなく'))).toBe(true);
    expect(spoken.filter((s) => s.includes('300メートル先')).length).toBe(1);
  });

  it('supports manual repeatCurrentGuidance and arrival announcements', () => {
    const spoken: string[] = [];
    const nav = new CarNavVoice(route, 0, route.totalLengthMeters, false, (text) => {
      spoken.push(text);
    });

    const repeatText = nav.repeatCurrentGuidance(10);
    expect(repeatText).toContain('メートル先');

    const arrivalFeature = route.features.find((f) => f.kind === 'parking_target')!;
    nav.step(arrivalFeature.s - 140);
    nav.step(arrivalFeature.s - 25);
    expect(spoken.some((s) => s.includes('150メートル先、目的地付近'))).toBe(true);
    expect(spoken.some((s) => s.includes('目的地周辺に到着します'))).toBe(true);
  });
});
