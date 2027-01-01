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

const NAVI_LAYOUT_KEY = 'real_drive_sim_navi_layout_v1';
interface NaviLayout {
  x: number;
  y: number;
  w: number;
  h: number;
}

function loadNaviLayout(): NaviLayout | null {
  try {
    const raw = localStorage.getItem(NAVI_LAYOUT_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as Partial<NaviLayout>;
    if (
      typeof p.x === 'number' &&
      typeof p.y === 'number' &&
      typeof p.w === 'number' &&
      typeof p.h === 'number' &&
      Number.isFinite(p.x + p.y + p.w + p.h)
    ) {
      return { x: p.x, y: p.y, w: p.w, h: p.h };
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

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
  const wheelClusterRef = useRef<HTMLDivElement | null>(null);
  const naviVisibleRef = useRef(true);
  const naviModeCockpitRef = useRef(true);

  const naviLayoutRef = useRef<NaviLayout | null>(loadNaviLayout());

  const dragStateRef = useRef<
    | { kind: 'move'; startX: number; startY: number; origX: number; origY: number; origW: number; origH: number }
    | { kind: 'resize'; startX: number; startY: number; origX: number; origY: number; origW: number; origH: number }
    | null
  >(null);

  const [showHelp, setShowHelp] = useState(false);

  const saveNaviLayout = useCallback((layout: NaviLayout | null) => {
    naviLayoutRef.current = layout;
    try {
      if (layout) localStorage.setItem(NAVI_LAYOUT_KEY, JSON.stringify(layout));
      else localStorage.removeItem(NAVI_LAYOUT_KEY);
    } catch {
      // ignore storage errors
    }
  }, []);

  // Compute default cockpit navi rect matching the area left of the steering wheel,
  // with only the top edge slightly overlapping the windshield.
  const getDefaultCockpitNavi = useCallback(
    (W: number, H: number, isPortrait: boolean): NaviLayout => {
      if (isPortrait) {
        const w = Math.round(Math.max(200, Math.min(250, W * 0.19)));
        const h = Math.round(Math.max(260, Math.min(340, H * 0.44)));
        return { x: Math.round(W * 0.21), y: Math.round(H - 102 - h), w, h };
      }
      // Large landscape car navi positioned at bottom-left above switches, matching reference screenshot
      const w = Math.round(Math.max(290, Math.min(440, W * 0.275)));
      const h = Math.round(Math.max(198, Math.min(285, H * 0.275)));
      const x = Math.round(Math.max(16, W * 0.022));
      const y = Math.round(Math.max(24, H - Math.round(Math.max(108, H * 0.138)) - h));
      return { x, y, w, h };
    },
    [],
  );

  // Style-key caches to avoid redundant DOM writes & layout reflows every animation frame
  const lastNaviStyleKeyRef = useRef('');
  const lastWheelStyleKeyRef = useRef('');
  const lastMirrorRectsRef = useRef<{ ts: number; rects: { left: DOMRect | null; center: DOMRect | null; right: DOMRect | null } }>({
    ts: 0,
    rects: { left: null, center: null, right: null },
  });

  // Position the dashboard navi (fixed readable size left of wheel in cockpit, top-left in hood/chase)
  const applyNaviDockStyle = useCallback(
    (isCockpit: boolean, visible: boolean) => {
      const el = naviDockRef.current;
      if (!el) return;
      if (!isCockpit) {
        if (el.dataset.mode !== 'fallback') {
          el.dataset.mode = 'fallback';
          el.style.left = '';
          el.style.top = '';
          el.style.width = '';
          el.style.height = '';
          el.style.transform = '';
          el.style.opacity = '';
          el.style.pointerEvents = '';
          lastNaviStyleKeyRef.current = 'fallback';
        }
        return;
      }
      const host = el.parentElement;
      const W = host?.clientWidth ?? window.innerWidth;
      const H = host?.clientHeight ?? window.innerHeight;
      const saved = naviLayoutRef.current;
      const isPortrait = el.dataset.portrait === '1';
      const rect = saved ?? getDefaultCockpitNavi(W, H, isPortrait);
      const clampedW = Math.round(Math.max(190, Math.min(W - 40, rect.w)));
      const clampedH = Math.round(Math.max(165, Math.min(H - 110, rect.h)));
      const clampedX = Math.round(Math.max(8, Math.min(W - clampedW - 8, rect.x)));
      const clampedY = Math.round(Math.max(8, Math.min(H - clampedH - 8, rect.y)));
      const key = `d|${clampedX}|${clampedY}|${clampedW}|${clampedH}|${visible ? 1 : 0}`;
      if (lastNaviStyleKeyRef.current === key) return;
      lastNaviStyleKeyRef.current = key;

      el.dataset.mode = 'dash';
      el.style.left = `${clampedX}px`;
      el.style.top = `${clampedY}px`;
      el.style.width = `${clampedW}px`;
      el.style.height = `${clampedH}px`;
      el.style.transform = 'none';
      el.style.opacity = visible ? '1' : '0';
      el.style.pointerEvents = visible ? '' : 'none';
    },
    [getDefaultCockpitNavi],
  );

  const handleNaviDock = useCallback(
    (a: { x: number; y: number; scale: number; visible: boolean; cockpit: boolean }) => {
      naviModeCockpitRef.current = a.cockpit;
      naviVisibleRef.current = a.visible;
      applyNaviDockStyle(a.cockpit, a.visible);
    },
    [applyNaviDockStyle],
  );

  // Position the speed limit, speedometer & shift readout directly above the 3D steering wheel in cockpit view
  const handleWheelAnchor = useCallback(
    (a: { x: number; y: number; scale: number; visible: boolean; cockpit: boolean }) => {
      const el = wheelClusterRef.current;
      if (!el || !a.cockpit) return;
      const host = el.parentElement;
      const W = host?.clientWidth ?? window.innerWidth;
      const H = host?.clientHeight ?? window.innerHeight;
      const x = Math.round(Math.max(170, Math.min(W - 170, a.x)));
      const y = Math.round(Math.max(90, Math.min(H - 120, a.y - 8)));
      const s = a.scale.toFixed(2);
      const key = `${x}|${y}|${s}|${a.visible ? 1 : 0}`;
      if (lastWheelStyleKeyRef.current === key) return;
      lastWheelStyleKeyRef.current = key;

      el.style.left = `${x}px`;
      el.style.top = `${y}px`;
      el.style.transform = `translate(-50%, -100%) scale(${s})`;
      el.style.opacity = a.visible ? '1' : '0';
      el.style.pointerEvents = a.visible ? '' : 'none';
    },
    [],
  );

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const d = dragStateRef.current;
      if (!d) return;
      const host = naviDockRef.current?.parentElement;
      const W = host?.clientWidth ?? window.innerWidth;
      const H = host?.clientHeight ?? window.innerHeight;
      const dx = e.clientX - d.startX;
      const dy = e.clientY - d.startY;
      if (d.kind === 'move') {
        const next: NaviLayout = {
          x: Math.max(8, Math.min(W - d.origW - 8, d.origX + dx)),
          y: Math.max(8, Math.min(H - d.origH - 8, d.origY + dy)),
          w: d.origW,
          h: d.origH,
        };
        naviLayoutRef.current = next;
        applyNaviDockStyle(true, naviVisibleRef.current);
      } else {
        const nextW = Math.max(190, Math.min(W - d.origX - 8, d.origW + dx));
        const nextH = Math.max(165, Math.min(H - d.origY - 8, d.origH + dy));
        const next: NaviLayout = { x: d.origX, y: d.origY, w: nextW, h: nextH };
        naviLayoutRef.current = next;
        applyNaviDockStyle(true, naviVisibleRef.current);
      }
    };
    const onUp = () => {
      if (!dragStateRef.current) return;
      dragStateRef.current = null;
      if (naviLayoutRef.current) saveNaviLayout({ ...naviLayoutRef.current });
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [applyNaviDockStyle, saveNaviLayout]);

  useEffect(() => {
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowHelp(false);
    };
    window.addEventListener('keydown', onEsc);
    return () => window.removeEventListener('keydown', onEsc);
  }, []);

  const startNaviDrag = useCallback(
    (kind: 'move' | 'resize') => (e: React.PointerEvent<HTMLElement>) => {
      if (!naviModeCockpitRef.current) return;
      const el = naviDockRef.current;
      const host = el?.parentElement;
      if (!el || !host) return;
      e.preventDefault();
      e.stopPropagation();
      const er = el.getBoundingClientRect();
      const hr = host.getBoundingClientRect();
      dragStateRef.current = {
        kind,
        startX: e.clientX,
        startY: e.clientY,
        origX: er.left - hr.left,
        origY: er.top - hr.top,
        origW: er.width,
        origH: er.height,
      };
    },
    [],
  );

  const [hud, setHud] = useState<HudSnapshot | null>(null);
  const [coachMsg, setCoachMsg] = useState<CoachMessage | null>(null);
  const [toasts, setToasts] = useState<ActiveToast[]>([]);
  const [voiceOn, setVoiceOn] = useState(config.voiceCoachEnabled);
  const [naviMode, setNaviMode] = useState<NaviDisplayMode>(config.naviDisplayMode ?? 'carnavi');
  const [naviOrientation, setNaviOrientation] = useState<'landscape' | 'portrait'>('landscape');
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
    lastMirrorRectsRef.current.ts = 0;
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

  const getMirrorRects = useCallback(() => {
    const now = performance.now();
    if (now - lastMirrorRectsRef.current.ts < 250) {
      return lastMirrorRectsRef.current.rects;
    }
    const rects = {
      left: leftMirrorRef.current?.getBoundingClientRect() ?? null,
      center: centerMirrorRef.current?.getBoundingClientRect() ?? null,
      right: rightMirrorRef.current?.getBoundingClientRect() ?? null,
    };
    lastMirrorRectsRef.current = { ts: now, rects };
    return rects;
  }, []);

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
      onWheelAnchor: handleWheelAnchor,
      onToggleHelp: () => setShowHelp((v) => !v),
    });
    engineRef.current = engine;

    return () => {
      engine.dispose();
      engineRef.current = null;
    };
  }, [route, config, getMirrorRects, handleNaviDock, handleWheelAnchor, onFinish]);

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
          In the cockpit view the side mirrors are shown on the physical 3D door mirrors instead;
          hood & chase (俯瞰) views display all 3 mirrors along the top edge. */}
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
          <button
            id="peek-signal-btn"
            type="button"
            className={`switch-btn ${hud?.peekSignal ? 'active' : ''}`}
            onClick={() => engineRef.current?.togglePeekSignal()}
            title="ルームミラーの下・横から信号を見る／戻す (/)"
          >
            {hud?.peekSignal ? '視点を戻す(/)' : '信号を見る(/)'}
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

      {/* Live Dashboard Car Navi / Smartphone Navi (draggable & resizable left of steering wheel in cockpit) */}
      {hud && (
        <div
          ref={naviDockRef}
          className="navi-dock"
          data-mode="fallback"
          data-portrait={naviMode === 'smartphone' && naviOrientation === 'portrait' ? '1' : '0'}
        >
          <CarNaviWidget
            route={route}
            vehicle={hud.vehicle}
            guidance={hud.navGuidance}
            mode={naviMode}
            orientation={naviOrientation}
            headingUp={naviHeadingUp}
            voiceEnabled={naviVoiceOn}
            onChangeMode={setNaviMode}
            onToggleOrientation={() => {
              setNaviOrientation((o) => {
                const next = o === 'landscape' ? 'portrait' : 'landscape';
                // Reset custom box so orientation switch immediately adopts ideal proportions
                saveNaviLayout(null);
                return next;
              });
            }}
            onToggleHeadingUp={() => setNaviHeadingUp((v) => !v)}
            onToggleVoice={() => setNaviVoiceOn((v) => !v)}
            onRepeatVoice={() => engineRef.current?.repeatNaviGuidance()}
            onDragStart={startNaviDrag('move')}
            onResizeStart={startNaviDrag('resize')}
            onResetLayout={() => saveNaviLayout(null)}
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

        {/* PLATEAU 3D City Model, GSI Terrain & Scene Integrity Status Pill */}
        {(hud?.plateauStatus?.enabled ||
          hud?.terrainStatus?.hasDem ||
          hud?.terrainStatus?.hasOrtho ||
          (typeof window !== 'undefined' &&
            new URLSearchParams(window.location.search).get('audit') === '1') ||
          (hud?.sceneAudit && !hud.sceneAudit.passed)) && (
          <div
            className="plateau-status-pill"
            style={{
              padding: '5px 9px',
              borderRadius: 10,
              background: 'rgba(15, 23, 34, 0.78)',
              border: '1px solid rgba(148, 163, 184, 0.24)',
              color: '#e2e8f0',
              fontSize: '0.68rem',
              lineHeight: 1.35,
              display: 'flex',
              flexDirection: 'column',
              gap: 3,
              backdropFilter: 'blur(6px)',
            }}
          >
            {hud?.plateauStatus?.enabled && (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span>
                  {hud.plateauStatus.state === 'active'
                    ? hud.plateauStatus.usingOsmFallback
                      ? `PLATEAU 詳細読込中 (OSM補完中・${hud.plateauStatus.activeBuildingTiles}タイル)`
                      : `PLATEAU 3D表示中 (${hud.plateauStatus.activeBuildingTiles + hud.plateauStatus.activeExtraTiles}タイル${
                          hud.plateauStatus.sanitizedBuildingCount > 0
                            ? `・路上除去${hud.plateauStatus.sanitizedBuildingCount}棟`
                            : ''
                        })`
                    : hud.plateauStatus.state === 'loading'
                      ? 'PLATEAU 3D読込中…'
                      : `OSM高精細フォールバック${
                          hud.plateauStatus.unavailableReason
                            ? ` (${hud.plateauStatus.unavailableReason})`
                            : ''
                        }`}
                </span>
                {hud.plateauStatus.state === 'active' && (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                    <button
                      type="button"
                      className="switch-btn"
                      style={{ padding: '1px 5px', fontSize: '0.64rem' }}
                      onClick={() => engineRef.current?.adjustPlateauHeightOffset(0.5)}
                      title="PLATEAU建物の高さを +0.5m 調整"
                    >
                      ▲
                    </button>
                    <button
                      type="button"
                      className="switch-btn"
                      style={{ padding: '1px 5px', fontSize: '0.64rem' }}
                      onClick={() => engineRef.current?.adjustPlateauHeightOffset(-0.5)}
                      title="PLATEAU建物の高さを -0.5m 調整"
                    >
                      ▼
                    </button>
                  </span>
                )}
                {hud.plateauStatus.state === 'unavailable' && (
                  <button
                    type="button"
                    className="switch-btn"
                    style={{ padding: '1px 6px', fontSize: '0.64rem' }}
                    onClick={() => engineRef.current?.retryPlateau()}
                    title="PLATEAU 3D都市モデルの読込を再試行"
                  >
                    再読込
                  </button>
                )}
              </div>
            )}
            {hud?.sceneAudit &&
              ((typeof window !== 'undefined' &&
                new URLSearchParams(window.location.search).get('audit') === '1') ||
                !hud.sceneAudit.passed) && (
                <div
                  data-testid="scene-audit-badge"
                  data-audit-json={JSON.stringify(hud.sceneAudit)}
                  style={{
                    color: hud.sceneAudit.passed ? '#4ade80' : '#fbbf24',
                    fontSize: '0.64rem',
                    fontFamily: 'var(--font-mono)',
                  }}
                >
                  {hud.sceneAudit.passed
                    ? `3D整合性OK (地形被さり0 / 車道侵入0 / 宙浮き0/${hud.sceneAudit.checkedBuildingCount})`
                    : `3D検知: ${hud.sceneAudit.warnings.join(' / ')}`}
                </div>
              )}
            <div style={{ color: '#94a3b8', fontSize: '0.62rem' }}>
              {[
                hud?.plateauStatus?.state === 'active' ? '3D都市モデル: Project PLATEAU (国土交通省)' : null,
                hud?.terrainStatus?.hasDem || hud?.terrainStatus?.hasOrtho ? '地形・空中写真: 国土地理院' : null,
              ]
                .filter(Boolean)
                .join(' / ')}
            </div>
          </div>
        )}

        {/* Real-Time Violation / Warning / Praise Toasts (stacked below status pill so they never overlap) */}
        {toasts.length > 0 && (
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
        )}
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

      {/* Pre-Drive Routine Checklist Card (centered below AI instructor banner in cockpit view) */}
      {showPreDriveOverlay && hud && (
        <div className={`predrive-card ${hud.viewMode === 'cockpit' ? 'centered' : ''}`}>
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

      {/* Cockpit View: Speedometer & Shift mounted INSIDE the 3D steering wheel */}
      {hud?.viewMode === 'cockpit' && (
        <div ref={wheelClusterRef} className="instrument-cluster wheel-cluster">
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
            <ArrowLeft size={16} />
          </button>

          <div className="speed-readout" style={{ flexDirection: 'column', alignItems: 'center', gap: 1 }}>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 3 }}>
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
                    fontSize: '0.64rem',
                    fontFamily: 'var(--font-mono)',
                    fontWeight: 700,
                    color: isDown ? '#fbbf24' : isUp ? '#38bdf8' : 'var(--text-on-dark-muted)',
                  }}
                  title="現在の道路勾配（上り/下り）"
                >
                  {isUp
                    ? `↗ ${gradePct.toFixed(1)}%`
                    : isDown
                      ? `↘ ${Math.abs(gradePct).toFixed(1)}%`
                      : '→ 0%'}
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
            <ArrowRight size={16} />
          </button>

          <div className="gear-rack wheel-gear-rack" aria-label="ATシフトレバー（1:P 2:R 3:N 4:D）">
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
      )}

      {/* Cockpit View: Blinker / Light / Accel Key Hints between steering wheel & right side mirror */}
      {hud?.viewMode === 'cockpit' && (
        <div className="cockpit-key-hints" aria-label="キー操作案内">
          <div><kbd>Q</kbd>/<kbd>,</kbd> 左 <kbd>E</kbd>/<kbd>.</kbd> 右ウインカー <kbd>O</kbd> 消灯</div>
          <div><kbd>H</kbd> ハザード　<kbd>L</kbd> ライト　<kbd>R</kbd> ワイパー</div>
          <div><kbd>\</kbd> 強アクセル　<kbd>]</kbd> べた踏み</div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 2, gap: 6 }}>
            <span><kbd>Z</kbd>/<kbd>C</kbd> 目視　<kbd>M</kbd> 左ミラー　<kbd>/</kbd> 信号</span>
            <button
              id="open-shortcut-help-btn"
              type="button"
              className="key-help-trigger"
              onClick={() => setShowHelp(true)}
              title="ショートカット一覧 (?)"
            >
              <kbd>?</kbd> 一覧
            </button>
          </div>
        </div>
      )}

      {/* Shortcut List Modal (? key) */}
      {showHelp && (
        <div className="modal-backdrop" onClick={() => setShowHelp(false)}>
          <div
            className="modal-card"
            style={{ maxWidth: 560 }}
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-label="キーボード・ショートカット一覧"
          >
            <div className="modal-header">
              <h2>キーボード・トラックパッド ショートカット一覧</h2>
            </div>
            <div className="modal-body" style={{ fontSize: '0.84rem', display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
              <div>
                <strong>走行・アクセル・ブレーキ</strong>
                <ul className="shortcut-list">
                  <li><kbd>W</kbd> / <kbd>↑</kbd>：アクセル（通常）</li>
                  <li><kbd>\</kbd>（上キー奥）：強アクセル（坂道用）</li>
                  <li><kbd>]</kbd>：べた踏みアクセル（全開）</li>
                  <li><kbd>S</kbd> / <kbd>↓</kbd> / <kbd>Space</kbd>：ブレーキ</li>
                  <li><kbd>Shift</kbd>＋<kbd>W</kbd>：微速クリープ補助</li>
                  <li><kbd>A</kbd> / <kbd>D</kbd> / <kbd>←</kbd> / <kbd>→</kbd>：ハンドル</li>
                  <li><kbd>Shift</kbd>＋左右：精密微調整操舵</li>
                  <li>2本指左右スワイプ：右で右／左で左操舵</li>
                  <li><kbd>X</kbd>：ハンドルを中央に戻す</li>
                </ul>
              </div>
              <div>
                <strong>ウインカー・灯火・シフト・確認</strong>
                <ul className="shortcut-list">
                  <li><kbd>Q</kbd> / <kbd>,</kbd>：左ウインカー</li>
                  <li><kbd>E</kbd> / <kbd>.</kbd>：右ウインカー</li>
                  <li><kbd>O</kbd>：ウインカー消灯</li>
                  <li><kbd>H</kbd>：ハザード</li>
                  <li><kbd>L</kbd>：ライト　<kbd>R</kbd>：ワイパー</li>
                  <li><kbd>1</kbd> P　<kbd>2</kbd> R　<kbd>3</kbd> N　<kbd>4</kbd> D　<kbd>G</kbd> 切替</li>
                  <li><kbd>B</kbd> ベルト　<kbd>I</kbd> エンジン　<kbd>P</kbd> サイドB</li>
                  <li><kbd>Z</kbd> / <kbd>C</kbd>：左・右目視確認　<kbd>F</kbd> クラクション</li>
                </ul>
                <strong style={{ display: 'block', marginTop: 8 }}>視点・ガイド</strong>
                <ul className="shortcut-list">
                  <li><kbd>V</kbd>：視点切替（運転席/ボンネット/俯瞰）</li>
                  <li><kbd>Shift</kbd>+<kbd>-</kbd>：視点 近く　<kbd>Shift</kbd>+<kbd>+</kbd>：視点 引く</li>
                  <li><kbd>M</kbd>：左サイドミラーを見る／戻す</li>
                  <li><kbd>/</kbd>：ルームミラー横から信号を見る／戻す</li>
                  <li><kbd>T</kbd>：車体透過・cm車両感覚ガイド</li>
                  <li><kbd>?</kbd>：この一覧を表示／閉じる（<kbd>Esc</kbd>）</li>
                </ul>
              </div>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn btn-primary" onClick={() => setShowHelp(false)}>
                閉じる
              </button>
            </div>
          </div>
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
          <button
            type="button"
            className="switch-btn"
            onClick={() => setShowHelp(true)}
            title="キーボードショートカット一覧 (?)"
          >
            ? キー
          </button>
        </div>

        {/* Center: Speedometer, Speed Limit Sign, Blinkers, AT Shift (hidden here in cockpit view because it lives inside the steering wheel!) */}
        {hud?.viewMode !== 'cockpit' ? (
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
        ) : (
          <div style={{ flex: 1 }} />
        )}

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
