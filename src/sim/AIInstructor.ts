import type {
  CoachingMode,
  DrivingIncident,
  RouteData,
  TrafficAgent,
  VehicleState,
} from '../types/sim';
import type { SpeechService } from './SpeechService';

export interface CoachMessage {
  id: number;
  text: string;
  tone: 'info' | 'warning' | 'good';
  timestamp: number;
}

/**
 * AI Driving Instructor using SpeechService (Irodori TTS Server or browser Web Speech API)
 * with subtitles. Supports proactive 'assist' mode for paper drivers and quiet 'exam' mode.
 */
export class AIInstructor {
  private mode: CoachingMode;
  private voiceEnabled: boolean;
  private voiceRate: number;
  private onMessage: (msg: CoachMessage) => void;
  private speech?: SpeechService;
  private announcedIds = new Set<string>();
  private lastSpokenAt = -10;
  private seq = 1;

  constructor(
    mode: CoachingMode,
    voiceEnabled: boolean,
    voiceRate: number,
    onMessage: (msg: CoachMessage) => void,
    speech?: SpeechService,
  ) {
    this.mode = mode;
    this.voiceEnabled = voiceEnabled;
    this.voiceRate = voiceRate;
    this.onMessage = onMessage;
    this.speech = speech;
  }

  public setVoiceEnabled(enabled: boolean): void {
    this.voiceEnabled = enabled;
    if (!enabled) {
      if (this.speech) {
        this.speech.stopRole('instructor');
      } else if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    }
  }

  public speak(text: string, tone: CoachMessage['tone'] = 'info', force = false): void {
    const now = performance.now() / 1000;
    if (!force && now - this.lastSpokenAt < 4.2) return;
    this.lastSpokenAt = now;

    this.onMessage({
      id: this.seq++,
      text,
      tone,
      timestamp: Date.now(),
    });

    if (!this.voiceEnabled) {
      return;
    }

    if (this.speech) {
      this.speech.speak({
        text,
        role: 'instructor',
        tone,
        rate: this.voiceRate,
        pitch: 1.0,
        volume: 0.9,
        force,
      });
      return;
    }

    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      return;
    }

    try {
      if (force) {
        window.speechSynthesis.cancel();
      }
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = 'ja-JP';
      utter.rate = this.voiceRate;
      utter.pitch = 1.0;
      utter.volume = 0.9;
      window.speechSynthesis.speak(utter);
    } catch {
      // Ignore Web Speech API restrictions before user gesture
    }
  }

  public stop(): void {
    if (this.speech) {
      this.speech.stopRole('instructor');
    } else if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
  }

  public announceIncident(inc: DrivingIncident): void {
    if (inc.severity === 'violation') {
      this.speak(`${inc.title}。${inc.advice}`, 'warning', true);
    } else if (inc.severity === 'warning') {
      this.speak(`${inc.title}。${inc.advice}`, 'warning', false);
    } else {
      this.speak(`${inc.title}`, 'good', false);
    }
  }

  public updateProactiveCoaching(route: RouteData, vehicle: VehicleState, agents: TrafficAgent[]): void {
    if (this.mode !== 'assist') return;

    // 1. Look ahead for upcoming road features (55m..105m ahead)
    for (const f of route.features) {
      const dist = f.s - vehicle.s;
      if (dist < 38 || dist > 95) continue;
      const key = `feat_${f.id}`;
      if (this.announcedIds.has(key)) continue;
      this.announcedIds.add(key);

      if (f.kind === 'stop_sign') {
        this.speak('この先、一時停止です。停止線の手前で完全に止まり、左右を確認しましょう。', 'info');
        return;
      }
      if (f.kind === 'crosswalk') {
        this.speak('前方に横断歩道があります。渡ろうとしている歩行者がいないか早めに見ましょう。', 'info');
        return;
      }
      if (f.kind === 'turn_left') {
        this.speak('まもなく左折です。30m手前で左ウインカーを出し、左ミラーで自転車の巻き込みを確認しましょう。', 'info');
        return;
      }
      if (f.kind === 'turn_right') {
        this.speak('まもなく右折です。右ウインカーを出し、対向直進車と横断歩道の歩行者をしっかり待ちましょう。', 'info');
        return;
      }
      if (f.kind === 'narrow_section') {
        this.speak('この先は道幅が狭くなります。対向車が来たら左に寄せてゆっくりすれ違いましょう。', 'info');
        return;
      }
      if (f.kind === 'school_zone') {
        this.speak('通学路・スクールゾーンに入ります。30キロ以下で生徒や自転車の飛び出しに注意しましょう。', 'info');
        return;
      }
      if (f.kind === 'parking_target') {
        this.speak('送迎の停車ポイントが近づいています。左ウインカーを出して左端にゆっくり幅寄せしましょう。', 'info');
        return;
      }
    }

    // 2. Look ahead for dynamic hazards (parked cars + swerving cyclists + waiting pedestrians)
    for (const a of agents) {
      const dist = a.s - vehicle.s;
      if (dist < 22 || dist > 75) continue;

      if ((a.kind === 'parked_truck' || a.kind === 'parked_car') && !this.announcedIds.has(`ag_${a.id}`)) {
        this.announcedIds.add(`ag_${a.id}`);
        this.speak('前方の左側に路上駐車があります。右ウインカーと対向車を確認し、陰からの飛び出しに注意しましょう。', 'info');
        return;
      }
      if (a.kind === 'cyclist' && a.state === 'swerving_around_parked' && !this.announcedIds.has(`sw_${a.id}`)) {
        this.announcedIds.add(`sw_${a.id}`);
        this.speak('前方の自転車が路駐を避けて右に膨らんできます！速度を落として十分な間隔をあけましょう。', 'warning', true);
        return;
      }
      if ((a.kind === 'pedestrian' || a.kind === 'student') && a.state === 'waiting_crosswalk' && !this.announcedIds.has(`xw_${a.id}`)) {
        this.announcedIds.add(`xw_${a.id}`);
        this.speak('横断歩道に歩行者がいます。そのまま渡り切る場合もあるので、手前で減速して見守りましょう。', 'info');
        return;
      }
      if ((a.kind === 'pedestrian' || a.kind === 'student') && a.state === 'hesitating' && !this.announcedIds.has(`hs_${a.id}`)) {
        this.announcedIds.add(`hs_${a.id}`);
        this.speak('前方の歩行者が渡るか迷っています。急に横断を再開することがあるので速度を落としましょう。', 'warning', true);
        return;
      }
      if ((a.kind === 'pedestrian' || a.kind === 'student') && a.state === 'resuming_cross' && !this.announcedIds.has(`rs_${a.id}`)) {
        this.announcedIds.add(`rs_${a.id}`);
        this.speak('歩行者が渡り始めました！手前でしっかり停止して待ちましょう。', 'warning', true);
        return;
      }
      if ((a.kind === 'pedestrian' || a.kind === 'student') && a.state === 'yielded_to_car' && !this.announcedIds.has(`yd_${a.id}`)) {
        this.announcedIds.add(`yd_${a.id}`);
        this.speak('歩行者が遠慮して一歩引きました。周囲を確認してゆっくり通過しましょう。', 'good');
        return;
      }
    }

    // 3. Steep hill proactive coaching (Yokohama uphill crest / downhill braking tips)
    const grade = vehicle.roadGrade ?? 0;
    const gradeBucket = Math.floor(vehicle.s / 240);
    if (grade <= -0.05 && !this.announcedIds.has(`hill_down_${gradeBucket}`)) {
      this.announcedIds.add(`hill_down_${gradeBucket}`);
      this.speak('下り坂に入ります。アクセルを離してもスピードが出やすいので、ブレーキで速度を抑えましょう。', 'info');
    } else if (grade >= 0.055 && !this.announcedIds.has(`hill_up_${gradeBucket}`)) {
      this.announcedIds.add(`hill_up_${gradeBucket}`);
      this.speak('上り坂です。速度が落ちやすいのでアクセルを少し踏み足し、坂の頂上付近の見通しに注意しましょう。', 'info');
    }
  }
}
