import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  CheckCircle2,
  Eye,
  Flag,
  Lightbulb,
  Pause,
  Play,
  Sliders,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type {
  DriveSessionSummary,
  DrivingIncident,
  GearPosition,
  NaviDisplayMode,
  RouteData,
  SimulationConfig,
  WheelCalibration,
} from '../types/sim';
import type { CoachMessage } from '../sim/AIInstructor';
import { SimEngine, type HudSnapshot } from '../sim/SimEngine';
import { CarNaviWidget } from './CarNaviWidget';

interface DrivingViewProps {
  route: RouteData;
  config: SimulationConfig;
  wheelCalibration: WheelCalibration;
  onOpenWheelSettings: () => void;
  onFinish: (summary: DriveSessionSummary) => void;
  onAbortToSetup: () => void;
}

interface ActiveToast {
  id: string;
  incident: DrivingIncident;
}

const MIRROR_SCALE_KEY = 'real_drive_sim_mirror_scale';
const MIRROR_SCALE_MIN = 0.8;
const MIRROR_SCALE_MAX = 2.0;

export const DrivingView: React.FC<DrivingViewProps> = ({
  route,
  config,
  wheelCalibration,
  onOpenWheelSettings,
  onFinish,
  onAbortToSetup,
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const leftMirrorRef = useRef<HTMLDivElement | null>(null);
  const centerMirrorRef = useRef<HTMLDivElement | null>(null);
  const rightMirrorRef = useRef<HTMLDivElement | null>(null);
  const engineRef = useRef<SimEngine | null>(null);
  const naviDockRef = useRef<HTMLDivElement | null>(null);
  const naviHoverRef = useRef(false);

  // Dock the navi screen onto the dashboard center-console mount (updated every frame, no React re-render)
  const handleNaviDock = useCallback(
    (a: { x: number; y: number; scale: number; visible: boolean; cockpit: boolean }) => {
      const el = naviDockRef.current;
      if (!el) return;
      if (!a.cockpit) {
        if (el.dataset.mode !== 'fallback') {
          el.dataset.mode = 'fallback';
          el.style.left = '';
          el.style.top = '';
          el.style.transform = '';
          el.style.opacity = '';
          el.style.pointerEvents = '';
        }
        return;
      }
      el.dataset.mode = 'dash';
      const host = el.parentElement;
      const H = host?.clientHeight ?? window.innerHeight;
      const W = host?.clientWidth ?? window.innerWidth;
      // Hovering the dashboard screen enlarges it temporarily so its buttons are easy to operate
      const scale = naviHoverRef.current && a.visible ? 1 : a.scale;
      const boxW = el.offsetWidth * scale;
      // Keep the screen above the bottom instrument bar and inside the viewport
      const bottomLimit = H - 118;
      const y = Math.min(a.y, bottomLimit);
      const x = Math.max(boxW / 2 + 8, Math.min(W - boxW / 2 - 8, a.x));
      el.style.left = `${x.toFixed(1)}px`;
      el.style.top = `${y.toFixed(1)}px`;
      el.style.transform = `translate(-50%, -100%) scale(${scale.toFixed(3)})`;
      el.style.opacity = a.visible ? '1' : '0';
      el.style.pointerEvents = a.visible ? '' : 'none';
    },
    [],
  );

  const [hud, setHud] = useState<HudSnapshot | null>(null);
  const [coachMsg, setCoachMsg] = useState<CoachMessage | null>(null);
  const [toasts, setToasts] = useState<ActiveToast[]>([]);
  const [voiceOn, setVoiceOn] = useState(config.voiceCoachEnabled);
  const [naviMode, setNaviMode] = useState<NaviDisplayMode>(config.naviDisplayMode ?? 'smartphone');
  const [naviHeadingUp, setNaviHeadingUp] = useState<boolean>(config.naviHeadingUp ?? true);
  const [naviVoiceOn, setNaviVoiceOn] = useState<boolean>(config.naviVoiceEnabled ?? true);

  const [mirrorScale, setMirrorScale] = useState<number>(() => {
    try {
      const v = Number(localStorage.getItem(MIRROR_SCALE_KEY));
      return Number.isFinite(v) && v >= MIRROR_SCALE_MIN && v <= MIRROR_SCALE_MAX ? v : 1;
    } catch {
      return 1;
    }
  });
  const changeMirrorScale = useCallback((delta: number) => {
    setMirrorScale((prev) => {
      const next = Math.round(Math.max(MIRROR_SCALE_MIN, Math.min(MIRROR_SCALE_MAX, prev + delta)) * 10) / 10;
      try {
        localStorage.setItem(MIRROR_SCALE_KEY, String(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);

  const getMirrorRects = useCallback(
    () => ({
      left: leftMirrorRef.current?.getBoundingClientRect() ?? null,
      center: centerMirrorRef.current?.getBoundingClientRect() ?? null,
      right: rightMirrorRef.current?.getBoundingClientRect() ?? null,
    }),
    [],
  );

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const engine = new SimEngine(host, route, config, wheelCalibration, {
      onHudUpdate: (snap) => setHud(snap),
      onIncident: (inc) => {
        setToasts((prev) => [{ id: inc.id, incident: inc }, ...prev].slice(0, 4));
        window.setTimeout(() => {
          setToasts((prev) => prev.filter((t) => t.id !== inc.id));
        }, 5500);
      },
      onCoachMessage: (msg) => setCoachMsg(msg),
      onFinish,
      getMirrorRects,
      onNaviDock: handleNaviDock,
    });
    engineRef.current = engine;

    return () => {
      engine.dispose();
      engineRef.current = null;
    };
  }, [route, config, getMirrorRects, handleNaviDock, onFinish]);

  useEffect(() => {
    engineRef.current?.setWheelCalibration(wheelCalibration);
  }, [wheelCalibration]);

  useEffect(() => {
    engineRef.current?.setVoiceEnabled(voiceOn);
  }, [voiceOn]);

  useEffect(() => {
    engineRef.current?.setNaviVoiceEnabled(naviVoiceOn);
  }, [naviVoiceOn]);

  const speedKmh = hud ? Math.round(Math.abs(hud.vehicle.speed) * 3.6) : 0;
  const isOverSpeed = hud ? speedKmh >= hud.speedLimit + 6 : false;
  const blinkOn = hud ? Math.floor(hud.elapsedSec * 2.4) % 2 === 0 : false;
  const leftLit =
    hud && blinkOn && (hud.vehicle.blinker === 'left' || hud.vehicle.blinker === 'hazard');
  const rightLit =
    hud && blinkOn && (hud.vehicle.blinker === 'right' || hud.vehicle.blinker === 'hazard');

  const showPreDriveOverlay =
    config.requirePreDriveRoutine && hud !== null && !hud.preDriveReady && speedKmh < 3;

  return (
    <div className="driving-screen" style={{ '--mirror-scale': mirrorScale } as React.CSSProperties}>
      {/* Three.js Main Viewport + Scissor-rendered Live Mirrors */}
      <div ref={hostRef} className="sim-canvas-host" />

      {/* Live Rear-View Mirror Frames (transparent interior lets GPU mirror blit show cleanly).
          In the cockpit view the side mirrors are shown on the physical 3D door mirrors instead. */}
      {hud?.viewMode !== 'chase' && (
        <div className="mirrors-strip">
          {hud?.viewMode === 'cockpit' ? (
            <div className="mirror-placeholder" />
          ) : (
            <div
              ref={leftMirrorRef}
              className="mirror-frame side-mirror"
              style={{ background: 'transparent' }}
            >
              <span className="mirror-label">左サイドミラー（巻き込み確認）</span>
            </div>
          )}
          <div
            ref={centerMirrorRef}
            className="mirror-frame center-mirror"
            style={{ background: 'transparent' }}
          >
            <span className="mirror-label">ルームミラー</span>
          </div>
          {hud?.viewMode === 'cockpit' ? (
            <div className="mirror-placeholder" />
          ) : (
            <div
              ref={rightMirrorRef}
              className="mirror-frame side-mirror"
              style={{ background: 'transparent', justifySelf: 'end' }}
            >
              <span className="mirror-label">右サイドミラー（路駐回避確認）</span>
            </div>
          )}
          <div className="mirror-size-controls" aria-label="ミラーサイズ">
            <button
              id="mirror-size-up-btn"
              type="button"
              className="mirror-size-btn"
              onClick={() => changeMirrorScale(0.2)}
              disabled={mirrorScale >= MIRROR_SCALE_MAX}
              title="ミラー映像を拡大"
            >
              ＋
            </button>
            <span className="mirror-size-value">{Math.round(mirrorScale * 100)}%</span>
            <button
              id="mirror-size-down-btn"
              type="button"
              className="mirror-size-btn"
              onClick={() => changeMirrorScale(-0.2)}
              disabled={mirrorScale <= MIRROR_SCALE_MIN}
              title="ミラー映像を縮小"
            >
              －
            </button>
          </div>
        </div>
      )}

      {/* Cockpit viewpoint controls: zoom (Shift+"-" / Shift+"+") & left door mirror glance (M) */}
      {hud?.viewMode === 'cockpit' && (
        <div className="cockpit-view-controls">
          <button
            id="cockpit-zoom-in-btn"
            type="button"
            className="switch-btn"
            onClick={() => engineRef.current?.handleAction('zoomIn')}
            disabled={(hud?.cockpitZoom ?? 0) <= 0}
            title='視点を近づける（Shift + "-"）'
          >
            視点 近く
          </button>
          <span className="cockpit-zoom-meter" title="視点の引き具合">
            {Array.from({ length: 5 }, (_, i) => (
              <i key={i} className={(hud?.cockpitZoom ?? 0) >= (i + 1) * 0.2 - 0.01 ? 'on' : ''} />
            ))}
          </span>
          <button
            id="cockpit-zoom-out-btn"
            type="button"
            className="switch-btn"
            onClick={() => engineRef.current?.handleAction('zoomOut')}
            disabled={(hud?.cockpitZoom ?? 0) >= 1}
            title='視点を引く（Shift + "+"）最大で左サイドミラーも視界に入ります'
          >
            視点 引く
          </button>
          <button
            id="glance-left-mirror-btn"
            type="button"
            className={`switch-btn ${hud?.mirrorGlanceLeft ? 'active' : ''}`}
            onClick={() => engineRef.current?.toggleMirrorGlanceLeft()}
            title="左サイドミラーを見る／戻す (M)"
          >
            {hud?.mirrorGlanceLeft ? '前を見る(M)' : '左ミラーを見る(M)'}
          </button>
        </div>
      )}

      {/* AI Instructor Subtitle Banner */}
      {coachMsg && (
        <div className="instructor-banner" role="status" aria-live="polite">
          <span className="instructor-badge">AI教官</span>
          <p className="instructor-text">{coachMsg.text}</p>
        </div>
      )}

      {/* Live Dashboard Car Navi / Smartphone Navi (Heading-Up / North-Up + Turn-by-Turn Voice) */}
      {hud && (
        <div
          ref={naviDockRef}
          className="navi-dock"
          data-mode="fallback"
          onMouseEnter={() => {
            naviHoverRef.current = true;
          }}
          onMouseLeave={() => {
            naviHoverRef.current = false;
          }}
        >
        <CarNaviWidget
          route={route}
          vehicle={hud.vehicle}
          guidance={hud.navGuidance}
          mode={naviMode}
          headingUp={naviHeadingUp}
          voiceEnabled={naviVoiceOn}
          onChangeMode={setNaviMode}
          onToggleHeadingUp={() => setNaviHeadingUp((v) => !v)}
          onToggleVoice={() => setNaviVoiceOn((v) => !v)}
          onRepeatVoice={() => engineRef.current?.repeatNaviGuidance()}
        />
        </div>
      )}

      {/* Top-Right Score & Session Controls */}
      <div className="hud-top-right-controls">
        <div className="score-pill">
          <div>
            <div style={{ fontSize: '0.7rem', color: 'var(--text-on-dark-muted)' }}>安全スコア</div>
            <div
              className="score-number"
              style={{
                color:
                  (hud?.score ?? 100) >= 85
                    ? '#4ade80'
                    : (hud?.score ?? 100) >= 65
                      ? '#fbbf24'
                      : '#f87171',
              }}
            >
              {hud?.score ?? 100}
            </div>
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              type="button"
              className="btn btn-dark btn-sm"
              onClick={() => setVoiceOn((v) => !v)}
              title="AI音声ガイド切替"
            >
              {voiceOn ? <Volume2 size={15} /> : <VolumeX size={15} />}
            </button>
            <button
              type="button"
              className="btn btn-dark btn-sm"
              onClick={() => engineRef.current?.setPaused(!(hud?.paused ?? false))}
              title="一時停止"
            >
              {hud?.paused ? <Play size={15} /> : <Pause size={15} />}
            </button>
            <button
              type="button"
              className="btn btn-dark btn-sm"
              onClick={onOpenWheelSettings}
              title="ハンコン設定"
            >
              <Sliders size={15} />
            </button>
            <button
              id="finish-drive-btn"
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => engineRef.current?.finishSession(false)}
            >
              <Flag size={14} /> 終了・診断
            </button>
          </div>
        </div>
      </div>

      {/* Real-Time Violation / Warning / Praise Toasts (City Car Driving style) */}
      <div className="toast-stack">
        {toasts.map(({ id, incident }) => (
          <div key={id} className={`rule-toast ${incident.severity}`}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 700, fontSize: '0.84rem' }}>
              <span>{incident.title}</span>
              <span style={{ fontFamily: 'var(--font-mono)' }}>
                {incident.scoreDelta > 0 ? `+${incident.scoreDelta}` : incident.scoreDelta}点
              </span>
            </div>
            <div style={{ fontSize: '0.76rem', opacity: 0.94 }}>{incident.detail}</div>
          </div>
        ))}
      </div>

      {/* Stop Sign Live Check Assist */}
      {hud?.stopStatus && (
        <div
          style={{
            position: 'absolute',
            left: '50%',
            bottom: 160,
            transform: 'translateX(-50%)',
            background: 'rgba(15, 23, 34, 0.92)',
            border: '2px solid #ef4444',
            borderRadius: 12,
            padding: '10px 16px',
            color: '#fff',
            zIndex: 20,
            display: 'flex',
            alignItems: 'center',
            gap: 14,
            fontSize: '0.84rem',
          }}
        >
          <strong style={{ color: '#fca5a5' }}>止まれ（{Math.round(hud.stopStatus.distanceMeters)}m）</strong>
          <span>
            完全停止: {hud.stopStatus.stoppedSeconds.toFixed(1)} / 1.2秒{' '}
            {hud.stopStatus.satisfied ? '✓' : ''}
          </span>
          <span style={{ color: hud.stopStatus.lookedLeft ? '#4ade80' : '#94a3b8' }}>
            左確認(Z) {hud.stopStatus.lookedLeft ? '✓' : '未'}
          </span>
          <span style={{ color: hud.stopStatus.lookedRight ? '#4ade80' : '#94a3b8' }}>
            右確認(C) {hud.stopStatus.lookedRight ? '✓' : '未'}
          </span>
        </div>
      )}

      {/* Pre-Drive Routine Checklist Card (City Car Driving inspired) */}
      {showPreDriveOverlay && hud && (
        <div className="predrive-card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong style={{ fontSize: '0.94rem' }}>発進前チェック（クリックまたはキーで操作）</strong>
            <button
              type="button"
              className="btn btn-dark btn-sm"
              onClick={() => {
                if (!hud.vehicle.seatbeltOn) engineRef.current?.handleAction('seatbelt');
                if (!hud.vehicle.engineOn) engineRef.current?.handleAction('engine');
                engineRef.current?.setGear('D');
                if (hud.vehicle.parkingBrakeOn) engineRef.current?.handleAction('parkingBrake');
                if (hud.needsLights && !hud.vehicle.headlightsOn) engineRef.current?.handleAction('headlights');
                if (hud.needsWipers && !hud.vehicle.wipersOn) engineRef.current?.handleAction('wipers');
              }}
            >
              すべて完了にする
            </button>
          </div>
          <div className="predrive-list">
            <button
              type="button"
              className={`predrive-step ${hud.vehicle.seatbeltOn ? 'done' : ''}`}
              onClick={() => engineRef.current?.handleAction('seatbelt')}
            >
              <span>1. シートベルト (B)</span>
              {hud.vehicle.seatbeltOn ? <CheckCircle2 size={16} color="#4ade80" /> : <span>未装着</span>}
            </button>
            <button
              type="button"
              className={`predrive-step ${hud.vehicle.engineOn ? 'done' : ''}`}
              onClick={() => engineRef.current?.handleAction('engine')}
            >
              <span>2. エンジン始動 (I)</span>
              {hud.vehicle.engineOn ? <CheckCircle2 size={16} color="#4ade80" /> : <span>OFF</span>}
            </button>
            <button
              type="button"
              className={`predrive-step ${hud.vehicle.gear === 'D' ? 'done' : ''}`}
              onClick={() => engineRef.current?.setGear('D')}
            >
              <span>3. ATシフト → D (G)</span>
              {hud.vehicle.gear === 'D' ? <CheckCircle2 size={16} color="#4ade80" /> : <span>現在 {hud.vehicle.gear}</span>}
            </button>
            <button
              type="button"
              className={`predrive-step ${!hud.vehicle.parkingBrakeOn ? 'done' : ''}`}
              onClick={() => engineRef.current?.handleAction('parkingBrake')}
            >
              <span>4. サイドB解除 (P)</span>
              {!hud.vehicle.parkingBrakeOn ? <CheckCircle2 size={16} color="#4ade80" /> : <span>作動中</span>}
            </button>
          </div>
        </div>
      )}

      {/* Look Left/Right Visual Badge */}
      {hud && Math.abs(hud.input.lookOffset) > 0.3 && (
        <div className="look-indicator">
          <Eye size={14} style={{ marginRight: 6, verticalAlign: 'middle' }} />
          {hud.input.lookOffset < 0 ? '左方向・死角を目視確認中' : '右方向・対向車を目視確認中'}
        </div>
      )}

      {/* Pause Overlay */}
      {hud?.paused && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ maxWidth: 420 }}>
            <div className="modal-header">
              <h2>一時停止中</h2>
            </div>
            <div className="modal-body" style={{ fontSize: '0.86rem' }}>
              <div>操作ガイド（キーボード／ハンコン共通）：</div>
              <ul style={{ margin: '4px 0', paddingLeft: 18 }}>
                <li>アクセル / ブレーキ：ペダル または W / S（Space）</li>
                <li>ハンドル：ハンコン または A / D</li>
                <li>左・右ウインカー：パドルシフト または Q / E（ハザード H）</li>
                <li>左右目視確認：十字キー または Z / C</li>
                <li>シフト切替：G ／ 視点切替：V ／ ライト：L ／ ワイパー：R</li>
              </ul>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn btn-secondary" onClick={onAbortToSetup}>
                ルート設定へ戻る
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => engineRef.current?.setPaused(false)}
              >
                運転を再開
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Vehicle Width & Centimeter Clearance HUD Bar (visible when 車体透過(T) is ON) */}
      {hud?.transparentGuide && !showPreDriveOverlay && (
        <div className="spatial-clearance-bar" role="status" aria-label="車両感覚 cm ガイド">
          {/* 1. Lane Center Alignment Gauge */}
          <div className="lane-gauge-wrap">
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.7rem' }}>
              <span>車線中央バランス</span>
              <strong
                style={{
                  fontFamily: 'var(--font-mono)',
                  color:
                    hud.spatialClearance.laneStatus === 'centered'
                      ? '#4ade80'
                      : hud.spatialClearance.laneStatus === 'edge_warning'
                        ? '#f87171'
                        : '#fbbf24',
                }}
              >
                {Math.abs(hud.spatialClearance.laneCenterOffsetCm) <= 10
                  ? '中央 ◎'
                  : hud.spatialClearance.laneCenterOffsetCm < 0
                    ? `左へ ${Math.abs(hud.spatialClearance.laneCenterOffsetCm)}cm`
                    : `右へ ${hud.spatialClearance.laneCenterOffsetCm}cm`}
              </strong>
            </div>
            <div className="lane-gauge-track">
              <div className="lane-gauge-center" />
              <div
                className="lane-gauge-car"
                style={{
                  left: `${Math.max(
                    8,
                    Math.min(92, 50 + (hud.spatialClearance.laneCenterOffsetCm / 85) * 42),
                  )}%`,
                }}
              />
            </div>
          </div>

          {/* 2. Left road edge cm readout */}
          <span
            className={`clearance-chip ${
              hud.spatialClearance.leftEdgeCm < 15
                ? 'danger'
                : hud.spatialClearance.leftEdgeCm <= 65
                  ? 'safe'
                  : 'caution'
            }`}
          >
            左白線 {hud.spatialClearance.leftEdgeCm} cm
          </span>

          {/* 3. Real-time Passing Vehicle / Obstacle Body & Door-Mirror cm Readout */}
          {hud.spatialClearance.nearestHazard ? (
            <span className={`clearance-chip ${hud.spatialClearance.nearestHazard.severity}`}>
              {hud.spatialClearance.nearestHazard.side === 'left' ? '← 左' : '右 →'}{' '}
              {hud.spatialClearance.nearestHazard.label}：ボディ{' '}
              {Math.max(0, hud.spatialClearance.nearestHazard.bodyGapCm)}cm ／ ミラー{' '}
              {hud.spatialClearance.nearestHazard.mirrorGapCm <= 0
                ? '接触注意!'
                : `${hud.spatialClearance.nearestHazard.mirrorGapCm}cm`}
            </span>
          ) : (
            <span className="clearance-chip">
              水色＝ボディ・前輪 ／ 橙＝ドアミラー外端(+18cm)
            </span>
          )}
        </div>
      )}

      {/* Bottom Instrument Cluster */}
      <div className="hud-bottom-bar">
        {/* Left: In-car switches */}
        <div className="vehicle-switches">
          <button
            id="toggle-spatial-guide-btn"
            type="button"
            className={`switch-btn ${hud?.transparentGuide ? 'active' : ''}`}
            onClick={() => engineRef.current?.toggleSpatialGuide()}
            title="車体を半透明にして前輪タイヤ・バンパー・ドアミラー幅とcm距離を表示 (T)"
          >
            <Eye size={13} /> 車体透過(T)
          </button>
          <button
            type="button"
            className={`switch-btn ${hud?.vehicle.seatbeltOn ? 'active' : 'warn'}`}
            onClick={() => engineRef.current?.handleAction('seatbelt')}
          >
            ベルト(B)
          </button>
          <button
            type="button"
            className={`switch-btn ${hud?.vehicle.engineOn ? 'active' : 'warn'}`}
            onClick={() => engineRef.current?.handleAction('engine')}
          >
            エンジン(I)
          </button>
          <button
            type="button"
            className={`switch-btn ${hud?.vehicle.parkingBrakeOn ? 'warn' : 'active'}`}
            onClick={() => engineRef.current?.handleAction('parkingBrake')}
          >
            サイドB(P)
          </button>
          <button
            type="button"
            className={`switch-btn ${hud?.vehicle.headlightsOn ? 'active' : hud?.needsLights ? 'warn' : ''}`}
            onClick={() => engineRef.current?.handleAction('headlights')}
          >
            <Lightbulb size={13} /> ライト(L)
          </button>
          <button
            type="button"
            className={`switch-btn ${hud?.vehicle.wipersOn ? 'active' : hud?.needsWipers ? 'warn' : ''}`}
            onClick={() => engineRef.current?.handleAction('wipers')}
          >
            ワイパー(R)
          </button>
          <button
            type="button"
            className={`switch-btn ${hud?.vehicle.blinker === 'hazard' ? 'warn' : ''}`}
            onClick={() => engineRef.current?.handleAction('hazard')}
          >
            ハザード(H)
          </button>
          <button
            type="button"
            className="switch-btn"
            onClick={() => engineRef.current?.handleAction('cameraToggle')}
          >
            <Camera size={13} /> 視点(V):{' '}
            {hud?.viewMode === 'cockpit' ? '運転席' : hud?.viewMode === 'hood' ? 'ボンネット' : '俯瞰'}
          </button>
        </div>

        {/* Center: Speedometer, Speed Limit Sign, Blinkers, AT Shift */}
        <div className="instrument-cluster">
          <div className="speed-sign-badge" title="現在の制限速度">
            {hud?.speedLimit ?? 40}
          </div>

          <button
            type="button"
            className={`blinker-lamp ${leftLit ? 'lit' : ''}`}
            style={{ border: 'none' }}
            onClick={() => engineRef.current?.handleAction('leftBlinker')}
            title="左ウインカー (Q / ,)"
          >
            <ArrowLeft size={18} />
          </button>

          <div className="speed-readout" style={{ flexDirection: 'column', alignItems: 'center', gap: 2 }}>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 4 }}>
              <span className={`speed-val ${isOverSpeed ? 'overspeed' : ''}`}>{speedKmh}</span>
              <span className="speed-unit">km/h</span>
            </div>
            {(() => {
              const gradePct = (hud?.vehicle.roadGrade ?? 0) * 100;
              const isUp = gradePct >= 1.5;
              const isDown = gradePct <= -1.5;
              return (
                <span
                  style={{
                    fontSize: '0.68rem',
                    fontFamily: 'var(--font-mono)',
                    fontWeight: 700,
                    color: isDown ? '#fbbf24' : isUp ? '#38bdf8' : 'var(--text-on-dark-muted)',
                  }}
                  title="現在の道路勾配（上り/下り）"
                >
                  {isUp
                    ? `↗ 上り ${gradePct.toFixed(1)}%`
                    : isDown
                      ? `↘ 下り ${Math.abs(gradePct).toFixed(1)}%`
                      : '→ 平坦 0%'}
                </span>
              );
            })()}
          </div>

          <button
            type="button"
            className={`blinker-lamp ${rightLit ? 'lit' : ''}`}
            style={{ border: 'none' }}
            onClick={() => engineRef.current?.handleAction('rightBlinker')}
            title="右ウインカー (E / .)"
          >
            <ArrowRight size={18} />
          </button>

          <div className="gear-rack" aria-label="ATシフトレバー（1:P 2:R 3:N 4:D）">
            {(['P', 'R', 'N', 'D'] as GearPosition[]).map((g, idx) => (
              <button
                key={g}
                type="button"
                className={`gear-btn ${hud?.vehicle.gear === g ? 'active' : ''}`}
                onClick={() => engineRef.current?.setGear(g)}
                title={`シフト ${g}（キー: ${idx + 1}）`}
              >
                {g}
              </button>
            ))}
          </div>
        </div>

        {/* Right: Trackpad Precision Steering Slider + Pedal Telemetry */}
        <div className="pedal-telemetry">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 148 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                fontSize: '0.7rem',
                color: 'var(--text-on-dark-muted)',
              }}
            >
              <span>
                精密操舵{' '}
                <strong style={{ color: '#e2e8f0', fontFamily: 'var(--font-mono)' }}>
                  {Math.abs(hud?.input.steer ?? 0) < 0.02
                    ? '直進'
                    : (hud?.input.steer ?? 0) < 0
                      ? `左${Math.round(Math.abs(hud?.input.steer ?? 0) * 100)}%`
                      : `右${Math.round((hud?.input.steer ?? 0) * 100)}%`}
                </strong>
              </span>
              <button
                type="button"
                className="switch-btn"
                style={{ padding: '2px 6px', fontSize: '0.66rem' }}
                onClick={() => engineRef.current?.centerTrackpadSteer()}
                title="ステアリングを中央へ戻す (X)"
              >
                中央(X)
              </button>
            </div>
            <input
              type="range"
              aria-label="トラックパッド精密ステアリング"
              min={-1}
              max={1}
              step={0.01}
              value={hud?.input.steer ?? 0}
              onPointerDown={(e) =>
                engineRef.current?.setTrackpadSteer(parseFloat(e.currentTarget.value), true)
              }
              onChange={(e) => engineRef.current?.setTrackpadSteer(parseFloat(e.target.value), true)}
              onPointerUp={(e) =>
                engineRef.current?.setTrackpadSteer(parseFloat(e.currentTarget.value), false)
              }
              style={{ width: 148, accentColor: '#38bdf8' }}
            />
            <div style={{ fontSize: '0.64rem', color: 'var(--text-on-dark-muted)', lineHeight: 1.2 }}>
              2本指左右スワイプ / ドラッグ / Shift+AD微調整 / 1-4ギア
            </div>
          </div>
          <div className="pedal-bar-wrap">
            <div className="pedal-bar-track">
              <div
                className="pedal-bar-fill brake"
                style={{ height: `${Math.round((hud?.input.brake ?? 0) * 100)}%` }}
              />
            </div>
            <span>ブレーキ</span>
          </div>
          <div className="pedal-bar-wrap">
            <div className="pedal-bar-track">
              <div
                className="pedal-bar-fill throttle"
                style={{ height: `${Math.round((hud?.input.throttle ?? 0) * 100)}%` }}
              />
            </div>
            <span>アクセル</span>
          </div>
        </div>
      </div>
    </div>
  );
};
