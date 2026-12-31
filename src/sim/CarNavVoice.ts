import type { RouteData, RouteFeature } from '../types/sim';
import type { SpeechService } from './SpeechService';

export type NavDirection = 'straight' | 'left' | 'right' | 'arrive';

export interface NavManeuver {
  id: string;
  s: number;
  direction: NavDirection;
  label: string;
  featureKind?: RouteFeature['kind'];
}

export interface CarNavGuidance {
  nextDirection: NavDirection;
  nextDistanceMeters: number;
  nextLabel: string;
  thenDirection: NavDirection | null;
  thenDistanceMeters: number | null;
  remainingMeters: number;
  remainingMinutes: number;
  lastVoicePrompt: string;
  approachingTurn: boolean;
}

/**
 * Japanese Turn-by-Turn Car Navigation Voice Engine.
 * Speaks realistic Japanese nav distance callouts (300m -> 100m -> 35m -> Arrive)
 * independently from the AI Driving Instructor so users can practice driving by
 * car nav / smartphone nav audio & map alone.
 */
export class CarNavVoice {
  private maneuvers: NavManeuver[];
  private segmentEndS: number;
  private enabled: boolean;
  private announced = new Set<string>();
  private lastVoicePrompt = '';
  private onPrompt?: (text: string) => void;
  private speech?: SpeechService;

  constructor(
    route: RouteData,
    segmentStartS: number,
    segmentEndS: number,
    enabled: boolean,
    onPrompt?: (text: string) => void,
    speech?: SpeechService,
  ) {
    this.segmentEndS = segmentEndS;
    this.enabled = enabled;
    this.onPrompt = onPrompt;
    this.speech = speech;
    this.maneuvers = this.extractManeuvers(route, segmentStartS, segmentEndS);
  }

  private extractManeuvers(route: RouteData, startS: number, endS: number): NavManeuver[] {
    const list: NavManeuver[] = [];

    for (const f of route.features) {
      if (f.s < startS + 15 || f.s > endS - 10) continue;
      if (f.kind === 'turn_left' || f.kind === 'turn_right') {
        list.push({
          id: f.id,
          s: f.s,
          direction: f.kind === 'turn_left' ? 'left' : 'right',
          label: f.label,
          featureKind: f.kind,
        });
      } else if (f.kind === 'stop_sign' && (f.label.includes('右折') || f.label.includes('左折'))) {
        list.push({
          id: f.id,
          s: f.s,
          direction: f.label.includes('左折') ? 'left' : 'right',
          label: f.label,
          featureKind: f.kind,
        });
      } else if (f.kind === 'traffic_signal' && (f.label.includes('右折') || f.label.includes('左折'))) {
        list.push({
          id: f.id,
          s: f.s,
          direction: f.label.includes('左折') ? 'left' : 'right',
          label: f.label,
          featureKind: f.kind,
        });
      } else if (f.kind === 'parking_target') {
        list.push({
          id: f.id,
          s: f.s,
          direction: 'arrive',
          label: f.label,
          featureKind: f.kind,
        });
      }
    }

    // Ensure destination arrival maneuver exists at segment end
    if (!list.some((m) => m.direction === 'arrive')) {
      list.push({
        id: 'nav_destination',
        s: endS,
        direction: 'arrive',
        label: route.endLabel || '目的地',
      });
    }

    list.sort((a, b) => a.s - b.s);
    return list;
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled && this.speech) {
      this.speech.stopRole('navi');
    }
  }

  public announceStart(): void {
    const prompt = 'ルート案内を開始します。実際の交通規制に従って走行してください。';
    this.emit(prompt);
  }

  private directionWord(dir: NavDirection): string {
    if (dir === 'left') return '左方向';
    if (dir === 'right') return '右方向';
    if (dir === 'arrive') return '目的地付近';
    return '道なり';
  }

  private emit(text: string): void {
    this.lastVoicePrompt = text;
    this.onPrompt?.(text);

    if (!this.enabled) {
      return;
    }

    if (this.speech) {
      this.speech.speak({
        text,
        role: 'navi',
        rate: 1.04,
        pitch: 1.12,
        volume: 0.95,
        force: false,
      });
      return;
    }

    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      return;
    }

    try {
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = 'ja-JP';
      utter.rate = 1.04;
      utter.pitch = 1.12; // Slightly crisper pitch to distinguish Car Navi from AI Coach
      utter.volume = 0.95;
      window.speechSynthesis.speak(utter);
    } catch {
      // Ignore Web Speech errors before user gesture
    }
  }

  public repeatCurrentGuidance(currentS: number): string {
    const g = this.computeGuidance(currentS);
    let text: string;
    if (g.nextDirection === 'arrive') {
      text = `およそ${Math.max(10, Math.round(g.nextDistanceMeters / 10) * 10)}メートル先、目的地付近です。`;
    } else if (g.nextDistanceMeters > 350) {
      text = `およそ${Math.round(g.nextDistanceMeters / 50) * 50}メートル先、${this.directionWord(g.nextDirection)}です。しばらく道なりにお進みください。`;
    } else {
      text = `およそ${Math.max(10, Math.round(g.nextDistanceMeters / 10) * 10)}メートル先、${this.directionWord(g.nextDirection)}です。`;
    }
    this.emit(text);
    return text;
  }

  public computeGuidance(currentS: number): CarNavGuidance {
    const remainingMeters = Math.max(0, Math.round(this.segmentEndS - currentS));
    const remainingMinutes = Math.max(1, Math.ceil((remainingMeters / 1000 / 22) * 60));

    const upcomingIdx = this.maneuvers.findIndex((m) => m.s > currentS + 5);
    if (upcomingIdx < 0) {
      return {
        nextDirection: 'arrive',
        nextDistanceMeters: remainingMeters,
        nextLabel: '目的地付近',
        thenDirection: null,
        thenDistanceMeters: null,
        remainingMeters,
        remainingMinutes,
        lastVoicePrompt: this.lastVoicePrompt,
        approachingTurn: remainingMeters < 100,
      };
    }

    const next = this.maneuvers[upcomingIdx];
    const then = this.maneuvers[upcomingIdx + 1] ?? null;
    const dist = Math.max(0, Math.round(next.s - currentS));
    const thenDist = then ? Math.round(then.s - next.s) : null;

    return {
      nextDirection: next.direction,
      nextDistanceMeters: dist,
      nextLabel: next.label,
      thenDirection: then && thenDist !== null && thenDist < 350 ? then.direction : null,
      thenDistanceMeters: thenDist,
      remainingMeters,
      remainingMinutes,
      lastVoicePrompt: this.lastVoicePrompt,
      approachingTurn: dist <= 120,
    };
  }

  public step(currentS: number): CarNavGuidance {
    const guidance = this.computeGuidance(currentS);
    const upcomingIdx = this.maneuvers.findIndex((m) => m.s > currentS + 5);
    if (upcomingIdx < 0) return guidance;

    const next = this.maneuvers[upcomingIdx];
    const then = this.maneuvers[upcomingIdx + 1] ?? null;
    const dist = next.s - currentS;

    if (next.direction === 'left' || next.direction === 'right') {
      const dirWord = this.directionWord(next.direction);

      // 300m stage
      if (dist <= 310 && dist > 160 && !this.announced.has(`${next.id}_300`)) {
        this.announced.add(`${next.id}_300`);
        const thenSuffix =
          then && then.s - next.s < 260 && then.direction !== 'arrive'
            ? `その先、${this.directionWord(then.direction)}です。`
            : '';
        this.emit(`およそ300メートル先、${dirWord}です。${thenSuffix}`);
      }

      // 100m stage
      if (dist <= 115 && dist > 50 && !this.announced.has(`${next.id}_100`)) {
        this.announced.add(`${next.id}_100`);
        const laneHint =
          next.direction === 'left'
            ? '左ウインカーと巻き込み確認の準備をしてください。'
            : '右ウインカーを出し、対向車に注意してください。';
        this.emit(`およそ100メートル先、${dirWord}です。${laneHint}`);
      }

      // 35m imminent stage
      if (dist <= 42 && dist > 8 && !this.announced.has(`${next.id}_now`)) {
        this.announced.add(`${next.id}_now`);
        this.emit(`まもなく、${dirWord}です。`);
      }
    } else if (next.direction === 'arrive') {
      if (dist <= 160 && dist > 55 && !this.announced.has(`${next.id}_150`)) {
        this.announced.add(`${next.id}_150`);
        this.emit('およそ150メートル先、目的地付近です。左側に安全な停車場所を確認しましょう。');
      }
      if (dist <= 35 && dist > 5 && !this.announced.has(`${next.id}_arrive`)) {
        this.announced.add(`${next.id}_arrive`);
        this.emit('まもなく、目的地周辺に到着します。ルート案内を終了します。');
      }
    }

    return { ...guidance, lastVoicePrompt: this.lastVoicePrompt };
  }
}
