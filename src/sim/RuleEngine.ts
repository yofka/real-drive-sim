import type {
  ControlInputState,
  DrivingIncident,
  IncidentSeverity,
  RouteData,
  ScoreAxis,
  SimulationConfig,
  TrafficAgent,
  VehicleSpec,
  VehicleState,
} from '../types/sim';
import { sampleRouteAtS } from '../services/geoProjection';
import type { ReplayRecorder } from './ReplayRecorder';
import { getSignalColorAtTime } from './TrafficAI';

export interface StopSignStatus {
  featureId: string;
  label: string;
  distanceMeters: number;
  stoppedSeconds: number;
  lookedLeft: boolean;
  lookedRight: boolean;
  satisfied: boolean;
}

export class RuleEngine {
  public score = 100;
  public axisScores: Record<ScoreAxis, number> = {
    safetyCheck: 100,
    signalsStops: 100,
    vulnerableUsers: 100,
    clearance: 100,
    smoothness: 100,
  };
  public incidents: DrivingIncident[] = [];
  public activeStopStatus: StopSignStatus | null = null;

  private route: RouteData;
  private config: SimulationConfig;
  private spec: VehicleSpec;
  private recorder?: ReplayRecorder;
  private onIncident?: (incident: DrivingIncident) => void;

  private incidentSeq = 1;
  private cooldowns = new Map<string, number>();
  private stopProgress = new Map<string, { stoppedSec: number; lookedLeft: boolean; lookedRight: boolean; passed: boolean }>();
  private passedSignals = new Set<string>();
  private evaluatedCrosswalks = new Set<string>();
  private evaluatedTurns = new Set<string>();
  private evaluatedAgents = new Set<string>();
  private evaluatedPickup = new Set<string>();
  private preDriveChecked = false;
  private lastLookLeftTime = -10;
  private lastLookRightTime = -10;

  constructor(
    route: RouteData,
    config: SimulationConfig,
    spec: VehicleSpec,
    recorder?: ReplayRecorder,
    onIncident?: (incident: DrivingIncident) => void,
  ) {
    this.route = route;
    this.config = config;
    this.spec = spec;
    this.recorder = recorder;
    this.onIncident = onIncident;
  }

  private canFire(key: string, simTimeSec: number, cooldownSec: number): boolean {
    const prev = this.cooldowns.get(key);
    if (prev !== undefined && simTimeSec - prev < cooldownSec) return false;
    this.cooldowns.set(key, simTimeSec);
    return true;
  }

  private recordIncident(
    simTimeSec: number,
    vehicle: VehicleState,
    severity: IncidentSeverity,
    axis: ScoreAxis,
    code: string,
    title: string,
    detail: string,
    advice: string,
    scoreDelta: number,
  ): void {
    const smp = sampleRouteAtS(this.route.samples, vehicle.s);
    const id = `inc_${this.incidentSeq++}`;
    let replayClipId: string | undefined;

    if (this.recorder && severity !== 'good') {
      replayClipId = this.recorder.scheduleClipForIncident(id, title, simTimeSec);
    }

    const inc: DrivingIncident = {
      id,
      timestampSec: simTimeSec,
      s: vehicle.s,
      lat: smp.lat,
      lng: smp.lng,
      heading: vehicle.heading,
      speedKmh: Math.round(Math.abs(vehicle.speed) * 3.6),
      severity,
      axis,
      code,
      title,
      detail,
      advice,
      scoreDelta,
      replayClipId,
    };

    this.incidents.push(inc);
    this.score = Math.max(0, Math.min(100, this.score + scoreDelta));
    this.axisScores[axis] = Math.max(0, Math.min(100, this.axisScores[axis] + scoreDelta * 1.6));
    this.onIncident?.(inc);
  }

  public step(
    dt: number,
    simTimeSec: number,
    vehicle: VehicleState,
    input: ControlInputState,
    agents: TrafficAgent[],
    hitBoundary: boolean,
  ): void {
    const speedKmh = Math.abs(vehicle.speed) * 3.6;
    const sample = sampleRouteAtS(this.route.samples, vehicle.s);
    const halfRoad = sample.roadWidth / 2;

    if (input.lookOffset < -0.3) this.lastLookLeftTime = simTimeSec;
    if (input.lookOffset > 0.3) this.lastLookRightTime = simTimeSec;

    // 1. Pre-drive routine checks (City Car Driving inspired)
    if (!this.preDriveChecked && speedKmh > 6) {
      this.preDriveChecked = true;
      if (!vehicle.seatbeltOn) {
        this.recordIncident(
          simTimeSec,
          vehicle,
          'violation',
          'safetyCheck',
          'NO_SEATBELT',
          'シートベルト未着用で発進',
          '発進前にシートベルト（Bキー / スイッチ）を着用してください。',
          '乗車後は「シートベルト → エンジン → Dレンジ → サイドブレーキ解除」の順を習慣づけましょう。',
          -6,
        );
      }
      if (vehicle.parkingBrakeOn) {
        this.recordIncident(
          simTimeSec,
          vehicle,
          'warning',
          'safetyCheck',
          'PARKING_BRAKE_ON',
          'サイドブレーキ解除忘れ',
          'パーキングブレーキを引いたまま発進しています（Pキーで解除）。',
          '発進前にメーター内のブレーキ警告灯が消えているか確認しましょう。',
          -3,
        );
      }
      const needsLights =
        this.config.timeOfDay === 'dusk' ||
        this.config.timeOfDay === 'night' ||
        this.config.weather === 'rain';
      if (needsLights && !vehicle.headlightsOn) {
        this.recordIncident(
          simTimeSec,
          vehicle,
          'warning',
          'safetyCheck',
          'NO_HEADLIGHTS',
          'ヘッドライト未点灯',
          '夕暮れ・夜間・雨天時は早めにヘッドライト（Lキー）を点灯しましょう。',
          '薄暗い時間帯は歩行者や対向車から自車を見つけてもらうため早めの点灯が重要です。',
          -4,
        );
      }
      if (this.config.weather === 'rain' && !vehicle.wipersOn) {
        this.recordIncident(
          simTimeSec,
          vehicle,
          'warning',
          'safetyCheck',
          'NO_WIPERS',
          '雨天時のワイパー未使用',
          '雨天時はワイパー（Rキー）を動かして視界を確保しましょう。',
          '発進前に視界がクリアか確認してから動き出すのが安全です。',
          -2,
        );
      }
    }

    // 2. Fair Japanese speed limit check (+5km/h gentle warning, +10km/h deduction)
    const overSpeed = speedKmh - sample.speedLimit;
    if (overSpeed >= 10 && this.canFire('overspeed_high', simTimeSec, 9)) {
      this.recordIncident(
        simTimeSec,
        vehicle,
        'violation',
        'smoothness',
        'SPEED_EXCESS',
        `制限速度超過（${Math.round(speedKmh)} / ${sample.speedLimit} km/h）`,
        `制限速度を ${Math.round(overSpeed)} km/h 超えています。`,
        '特に住宅街や通学路では30km/h以下を守ると、飛び出し時に確実に止まれます。',
        -6,
      );
    } else if (overSpeed >= 5.5 && overSpeed < 10 && this.canFire('overspeed_mild', simTimeSec, 14)) {
      this.recordIncident(
        simTimeSec,
        vehicle,
        'warning',
        'smoothness',
        'SPEED_WARN',
        `やや速度超過（${Math.round(speedKmh)} km/h）`,
        `ここは制限 ${sample.speedLimit} km/h 区間です。少しアクセルを緩めましょう。`,
        'スピードメーターを数秒おきに確認する習慣をつけると安定します。',
        -1,
      );
    }

    // 3. Smoothness checks: hard braking, harsh steering, curb contact
    if (vehicle.longitudinalAccel < -5.6 && speedKmh > 6 && this.canFire('hard_brake', simTimeSec, 5)) {
      this.recordIncident(
        simTimeSec,
        vehicle,
        'warning',
        'smoothness',
        'HARD_BRAKE',
        '急ブレーキ検知',
        '強い減速が発生しました。同乗者が不安になるブレーキです。',
        '前方の信号や路駐を早めに見て、数回に分ける「ポンピング／じわっとブレーキ」を意識しましょう。',
        -3,
      );
    }

    if (Math.abs(vehicle.lateralAccel) > 4.4 && this.canFire('harsh_steer', simTimeSec, 6)) {
      this.recordIncident(
        simTimeSec,
        vehicle,
        'warning',
        'smoothness',
        'HARSH_STEER',
        '急ハンドル検知',
        '速度が出た状態で急にハンドルを切っています。',
        'カーブや回避の前は十分に減速してから、滑らかにハンドルを切りましょう。',
        -3,
      );
    }

    if (hitBoundary && this.canFire('curb_hit', simTimeSec, 4)) {
      this.recordIncident(
        simTimeSec,
        vehicle,
        'violation',
        'clearance',
        'CURB_CONTACT',
        '路肩・縁石へ接触',
        '左端または右端の道路外へはみ出しました。',
        'ボンネットの左端目安と左サイドミラーを使って、車幅感覚を掴みましょう。',
        -7,
      );
    }

    // 4. Yellow center line check (permitted ONLY when safely avoiding a parked obstacle or swerving cyclist)
    const nearbyObstacle = agents.some(
      (a) =>
        (a.kind === 'parked_car' || a.kind === 'parked_truck' || a.kind === 'cyclist') &&
        Math.abs(a.s - vehicle.s) < 26,
    );
    if (
      !sample.oneway &&
      sample.yellowCenterLine &&
      vehicle.d > 0.35 &&
      !nearbyObstacle &&
      speedKmh > 8 &&
      this.canFire('yellow_line', simTimeSec, 8)
    ) {
      this.recordIncident(
        simTimeSec,
        vehicle,
        'violation',
        'clearance',
        'YELLOW_LINE_CROSS',
        '黄実線（はみ出し禁止）の逸脱',
        '障害物がない場所で黄色の中央線を対向車線側へはみ出しています。',
        '視線を遠くの車線中央に置くと、自然と車線内を安定して走れます。',
        -6,
      );
    }

    // 5. Evaluate road features: stop signs, traffic signals, crosswalks, turns, pickup target
    this.activeStopStatus = null;
    for (let i = 0; i < this.route.features.length; i++) {
      const f = this.route.features[i];
      const dist = f.s - vehicle.s;

      // 5a. Stop sign (止まれ)
      if (f.kind === 'stop_sign') {
        let prog = this.stopProgress.get(f.id);
        if (!prog) {
          prog = { stoppedSec: 0, lookedLeft: false, lookedRight: false, passed: false };
          this.stopProgress.set(f.id, prog);
        }
        if (!prog.passed && dist > -2 && dist < 18) {
          if (dist < 10 && speedKmh < 0.8) {
            prog.stoppedSec += dt;
          }
          if (simTimeSec - this.lastLookLeftTime < 3.5) prog.lookedLeft = true;
          if (simTimeSec - this.lastLookRightTime < 3.5) prog.lookedRight = true;

          this.activeStopStatus = {
            featureId: f.id,
            label: f.label,
            distanceMeters: Math.max(0, dist),
            stoppedSeconds: prog.stoppedSec,
            lookedLeft: prog.lookedLeft,
            lookedRight: prog.lookedRight,
            satisfied: prog.stoppedSec >= 1.2,
          };
        }
        if (!prog.passed && dist < -2.5) {
          prog.passed = true;
          if (prog.stoppedSec < 1.0) {
            this.recordIncident(
              simTimeSec,
              vehicle,
              'violation',
              'signalsStops',
              'STOP_SIGN_RUN',
              '一時停止違反（止まれ）',
              `「${f.label}」で停止線手前の完全停止（1.5秒）ができていませんでした。`,
              'タイヤが完全に止まって「1・2」と数え、Z/Cキー（ボタン）で左右確認してから発進しましょう。',
              -12,
            );
          } else if (!prog.lookedLeft || !prog.lookedRight) {
            this.recordIncident(
              simTimeSec,
              vehicle,
              'warning',
              'safetyCheck',
              'STOP_NO_LOOK',
              '一時停止後の左右確認不足',
              '完全停止はできましたが、左右の目視確認（Z/Cキー・確認ボタン）が不足していました。',
              '停止したら必ず左・右の順で安全確認をしてからゆっくり発進しましょう。',
              -3,
            );
          } else {
            this.recordIncident(
              simTimeSec,
              vehicle,
              'good',
              'signalsStops',
              'STOP_PERFECT',
              '完璧な一時停止＆左右確認！',
              `「${f.label}」でしっかり停止し、左右確認も完璧でした。`,
              'この落ち着きがあれば実際の住宅街でも安心です。',
              +2,
            );
          }
        }
      }

      // 5b. Traffic signal (赤信号進入)
      if (f.kind === 'traffic_signal' && !this.passedSignals.has(f.id)) {
        if (dist < -1.5 && dist > -12) {
          this.passedSignals.add(f.id);
          const color = getSignalColorAtTime(i, simTimeSec);
          if (color === 'red') {
            this.recordIncident(
              simTimeSec,
              vehicle,
              'violation',
              'signalsStops',
              'RED_LIGHT',
              '赤信号無視',
              `「${f.label}」を赤信号で通過しました。`,
              '遠くの信号が青の時間が長いときは「そろそろ黄色に変わるかも」と身構えておきましょう。',
              -15,
            );
          }
        }
      }

      // 5c. Turn blinker check (left / right turn)
      if ((f.kind === 'turn_left' || f.kind === 'turn_right') && !this.evaluatedTurns.has(f.id)) {
        if (dist < -4 && dist > -18) {
          this.evaluatedTurns.add(f.id);
          const expected = f.kind === 'turn_left' ? 'left' : 'right';
          if (vehicle.blinker !== expected) {
            this.recordIncident(
              simTimeSec,
              vehicle,
              'warning',
              'safetyCheck',
              'TURN_NO_BLINKER',
              `${expected === 'left' ? '左折' : '右折'}ウインカー忘れ`,
              `「${f.label}」の手前30mでウインカーが出ていませんでした。`,
              '交差点の30m手前（電柱約1本分前）でウインカーを出し、後続車や自転車に知らせましょう。',
              -4,
            );
          }
        }
      }

      // 5d. Pickup curb pull-over target
      if (f.kind === 'parking_target' && !this.evaluatedPickup.has(f.id)) {
        if (Math.abs(dist) < 16 && speedKmh < 0.8) {
          const distFromLeftEdge = halfRoad + vehicle.d - this.spec.width / 2;
          if (distFromLeftEdge <= 0.85 && (vehicle.gear === 'P' || vehicle.blinker === 'hazard' || vehicle.blinker === 'left')) {
            this.evaluatedPickup.add(f.id);
            this.recordIncident(
              simTimeSec,
              vehicle,
              'good',
              'clearance',
              'PICKUP_SUCCESS',
              '安全な左幅寄せ停車に成功！',
              `左端から約 ${Math.max(5, Math.round(distFromLeftEdge * 100))} cm の位置に丁寧に停車できました。`,
              '高校送迎の停車もこの要領でハザード＋左寄せができればバッチリです。',
              +4,
            );
          }
        }
      }
    }

    // 6. Evaluate interaction with AI traffic agents (pedestrians, cyclists, parked cars, oncoming, lead)
    for (const agent of agents) {
      const ds = agent.s - vehicle.s;
      const latGap = Math.abs(agent.d - vehicle.d) - (this.spec.width / 2 + agent.width / 2);
      const longGap = Math.abs(ds) - (this.spec.length / 2 + agent.length / 2);

      // 6a. Direct collision or extreme near-miss
      if (longGap < 0.15 && latGap < 0.12 && this.canFire(`hit_${agent.id}`, simTimeSec, 5)) {
        // Never unfairly blame the player when a faster AI vehicle hits a stopped/slowing/turning player from behind
        const isRearEndedByAi =
          (agent.kind === 'rear_car' || agent.kind === 'lead_car') &&
          ds < -1.0 &&
          agent.speed > Math.max(0, vehicle.speed) + 0.4 &&
          (speedKmh < 18 || vehicle.blinker !== 'none');
        if (isRearEndedByAi) {
          continue;
        }
        const label =
          agent.kind === 'cyclist'
            ? '自転車'
            : agent.kind === 'pedestrian' || agent.kind === 'student'
              ? '歩行者'
              : agent.kind === 'parked_truck' || agent.kind === 'parked_car'
                ? '路上駐車車両'
                : '他車両';
        this.recordIncident(
          simTimeSec,
          vehicle,
          'violation',
          agent.kind === 'cyclist' || agent.kind === 'pedestrian' || agent.kind === 'student'
            ? 'vulnerableUsers'
            : 'clearance',
          'COLLISION_OR_NEARMISS',
          `${label}との接触・極端な接近`,
          `${label}との距離が危険水準まで近づきました（速度 ${Math.round(speedKmh)} km/h）。`,
          '危険を感じたら迷わずブレーキで減速・停止するのが公道での鉄則です。',
          -15,
        );
        continue;
      }

      // 6b. Crosswalk & active-crossing pedestrian priority (道交法38条)
      // Note: if pedestrian politely retreated (`retreating` / `yielded_to_car`), do not falsely penalize!
      if (
        (agent.kind === 'pedestrian' || agent.kind === 'student') &&
        (agent.state === 'waiting_crosswalk' ||
          agent.state === 'crossing' ||
          agent.state === 'hesitating' ||
          agent.state === 'resuming_cross') &&
        !this.evaluatedCrosswalks.has(agent.id)
      ) {
        if (ds > 2 && ds < 16 && speedKmh < 2.5) {
          this.evaluatedCrosswalks.add(agent.id);
          this.recordIncident(
            simTimeSec,
            vehicle,
            'good',
            'vulnerableUsers',
            'CROSSWALK_YIELD_GOOD',
            '横断歩道で歩行者に譲れました！',
            '渡ろうとしている（または迷っている）歩行者の手前でしっかり停止できました。',
            '日本の道交法38条の模範的な対応です。',
            +3,
          );
        } else if (ds < -2.5 && ds > -14 && speedKmh > 6) {
          this.evaluatedCrosswalks.add(agent.id);
          this.recordIncident(
            simTimeSec,
            vehicle,
            'violation',
            'vulnerableUsers',
            'CROSSWALK_VIOLATION',
            '横断歩道 歩行者妨害（道交法38条）',
            '横断しようとしている歩行者がいるのに一時停止せず通過しました。',
            '歩行者が渡るか迷っているときも、急に横断を再開することがあるため必ず手前で止まりましょう。',
            -12,
          );
        }
      }

      // 6c. Lateral clearance passing cyclist or shoulder pedestrian (same roadway only, not across a median)
      if (
        !agent.onSeparatedOpposite &&
        (agent.kind === 'cyclist' || agent.kind === 'pedestrian' || agent.kind === 'student') &&
        Math.abs(ds) < 2.2 &&
        !this.evaluatedAgents.has(`pass_${agent.id}`)
      ) {
        this.evaluatedAgents.add(`pass_${agent.id}`);
        if (latGap < 0.85 && speedKmh > 14) {
          this.recordIncident(
            simTimeSec,
            vehicle,
            'violation',
            'vulnerableUsers',
            'CLOSE_PASS_VULNERABLE',
            `${agent.kind === 'cyclist' ? '自転車' : '歩行者'}への側方間隔不足`,
            `横の間隔が ${Math.max(0.1, latGap).toFixed(1)} m しかない状態で ${Math.round(speedKmh)} km/h で通過しました。`,
            '自転車・歩行者の横を通るときは「1.5m以上あける」か「徐行（10km/h以下）」を守りましょう。',
            -8,
          );
        } else if (latGap < 1.35 && speedKmh > 25) {
          this.recordIncident(
            simTimeSec,
            vehicle,
            'warning',
            'vulnerableUsers',
            'FAST_PASS_VULNERABLE',
            `${agent.kind === 'cyclist' ? '自転車' : '歩行者'}の横をやや速く通過`,
            `間隔 ${latGap.toFixed(1)} m・速度 ${Math.round(speedKmh)} km/h でした。ふらつきに備えもう少し減速を。`,
            '自転車は路駐や段差を避けて急に右へ膨らむことがあります。',
            -3,
          );
        } else if (latGap >= 1.2 || speedKmh <= 15) {
          this.recordIncident(
            simTimeSec,
            vehicle,
            'good',
            'vulnerableUsers',
            'SAFE_PASS_VULNERABLE',
            `安全な間隔で${agent.kind === 'cyclist' ? '自転車' : '歩行者'}を通過`,
            '十分な側方間隔・安全な速度で配慮して通過できました。',
            'この丁寧な距離感が安全運転の要です。',
            +1,
          );
        }
      }

      // 6d. Parked vehicle avoidance check (blinker & safe clearance)
      if (
        (agent.kind === 'parked_car' || agent.kind === 'parked_truck') &&
        ds < -2 &&
        ds > -10 &&
        !this.evaluatedAgents.has(`parked_${agent.id}`)
      ) {
        this.evaluatedAgents.add(`parked_${agent.id}`);
        if (vehicle.blinker === 'none' && vehicle.d > -halfRoad * 0.35) {
          this.recordIncident(
            simTimeSec,
            vehicle,
            'warning',
            'safetyCheck',
            'PARKED_NO_BLINKER',
            '路駐回避時のウインカー忘れ',
            '路上駐車車両を避けて右へ寄る際、右ウインカーが出ていませんでした。',
            '路駐を避けるときは「右ミラー確認 → 右ウインカー → 対向車確認 → 通過」をセットにしましょう。',
            -3,
          );
        } else {
          this.recordIncident(
            simTimeSec,
            vehicle,
            'good',
            'clearance',
            'PARKED_PASS_GOOD',
            '路上駐車車両を安全に回避',
            '安全に路上駐車車両を通過できました。',
            '車の陰からの飛び出しへの警戒もこのまま継続しましょう。',
            +1,
          );
        }
      }

      // 6e. Narrow-street oncoming honk warning
      if (agent.kind === 'oncoming_car' && agent.honked && !this.evaluatedAgents.has(`honk_${agent.id}`)) {
        this.evaluatedAgents.add(`honk_${agent.id}`);
        this.recordIncident(
          simTimeSec,
          vehicle,
          'warning',
          'clearance',
          'NARROW_NO_YIELD',
          '狭い道でのすれ違い譲り合い不足',
          '対向車が急停車しました。幅の狭い道では早めに左へ寄せて減速・停止しましょう。',
          'すれ違いが不安なときは、無理に進まず自分が完全に止まって相手に通過してもらうのが一番安全です。',
          -5,
        );
      }

      // 6f. Following distance to lead car (< 1.4s headway at > 25 km/h)
      if (
        agent.kind === 'lead_car' &&
        ds > 0 &&
        ds < 30 &&
        speedKmh > 25 &&
        Math.abs(agent.d - vehicle.d) < 1.5
      ) {
        const headwaySec = longGap / Math.max(1, vehicle.speed);
        if (headwaySec < 1.4 && this.canFire('tailgate', simTimeSec, 9)) {
          this.recordIncident(
            simTimeSec,
            vehicle,
            'warning',
            'clearance',
            'CLOSE_FOLLOWING',
            '車間距離が近すぎます',
            `前走車との車間時間が約 ${headwaySec.toFixed(1)} 秒です。急ブレーキ時に間に合いません。`,
            '前の車が通過した電柱を「01・02」と2秒数えてから通過する距離を保ちましょう。',
            -4,
          );
        }
      }
    }
  }

  public buildCoachSummary(): string {
    const violations = this.incidents.filter((i) => i.severity === 'violation');
    const warnings = this.incidents.filter((i) => i.severity === 'warning');
    const goods = this.incidents.filter((i) => i.severity === 'good');

    if (this.score >= 90 && violations.length === 0) {
      return `素晴らしい安全運転でした（総合 ${this.score} 点）！一時停止や歩行者・自転車への配慮が丁寧で、落ち着いたペースを保てています。次は交通量や危険イベント率を少し上げて、朝の通学ラッシュ想定にも挑戦してみましょう。`;
    }
    if (this.score >= 75) {
      return `安定した走行ができています（総合 ${this.score} 点・良い対応 ${goods.length} 件）。一方で注意点が ${violations.length + warnings.length} 件ありました。下の危険マップから該当箇所の「200m手前から再挑戦」を使うと、苦手ポイントだけを短時間で克服できます。`;
    }
    return `お疲れさまでした（総合 ${this.score} 点）。ペーパードライバーの方が最初に戸惑いやすいポイント（${violations[0]?.title ?? warnings[0]?.title ?? '速度と車幅管理'}）が見つかりました。失敗はシミュレーターの中で経験しておくのが一番の近道です。リプレイで車幅とタイミングを確認して、該当箇所からやり直してみましょう！`;
  }
}
