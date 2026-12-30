import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Compass,
  Flag,
  Map as MapIcon,
  Minimize2,
  Monitor,
  RotateCw,
  Smartphone,
  Volume2,
  VolumeX,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { NaviDisplayMode, RouteData, VehicleState } from '../types/sim';
import type { CarNavGuidance, NavDirection } from '../sim/CarNavVoice';
import { localXZToGeo } from '../services/geoProjection';

interface CarNaviWidgetProps {
  route: RouteData;
  vehicle: VehicleState;
  guidance: CarNavGuidance;
  mode: NaviDisplayMode;
  orientation?: 'landscape' | 'portrait';
  headingUp: boolean;
  voiceEnabled: boolean;
  onChangeMode: (mode: NaviDisplayMode) => void;
  onToggleOrientation?: () => void;
  onToggleHeadingUp: () => void;
  onToggleVoice: () => void;
  onRepeatVoice: () => void;
  onDragStart?: (e: React.PointerEvent<HTMLElement>) => void;
  onResizeStart?: (e: React.PointerEvent<HTMLElement>) => void;
  onResetLayout?: () => void;
}

const tileCache = new Map<string, HTMLImageElement | 'error'>();

function latLngToWorldTile(lat: number, lng: number, zoom: number): { x: number; y: number } {
  const n = Math.pow(2, zoom);
  const x = ((lng + 180) / 360) * n;
  const latRad = (lat * Math.PI) / 180;
  const y =
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
  return { x, y };
}

function getOrLoadTile(provider: 'gsi' | 'osm', z: number, x: number, y: number): HTMLImageElement | null {
  const key = `${provider}/${z}/${x}/${y}`;
  const cached = tileCache.get(key);
  if (cached === 'error') return null;
  if (cached) return cached.complete && cached.naturalWidth > 0 ? cached : null;

  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onerror = () => {
    tileCache.set(key, 'error');
  };
  img.src =
    provider === 'gsi'
      ? `https://cyberjapandata.gsi.go.jp/xyz/std/${z}/${x}/${y}.png`
      : `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
  tileCache.set(key, img);
  return null;
}

function DirectionIcon({ dir, size = 24 }: { dir: NavDirection; size?: number }) {
  if (dir === 'left') return <ArrowLeft size={size} strokeWidth={2.8} />;
  if (dir === 'right') return <ArrowRight size={size} strokeWidth={2.8} />;
  if (dir === 'arrive') return <Flag size={size - 2} strokeWidth={2.4} />;
  return <ArrowUp size={size} strokeWidth={2.8} />;
}

/**
 * Live Car Navigation / Smartphone Navigation Widget.
 * Renders real rotating GSI / OSM map tiles on a smooth Canvas with:
 * - Heading-Up (driving direction up) or North-Up mode
 * - Google Maps / Yahoo! Car Navi style blue guidance line + feature pins
 * - Approach auto-zoom within 120m of turns
 * - Turn-by-turn banner, voice repeat button, ETA & remaining distance
 */
export const CarNaviWidget: React.FC<CarNaviWidgetProps> = ({
  route,
  vehicle,
  guidance,
  mode,
  orientation = 'landscape',
  headingUp,
  voiceEnabled,
  onChangeMode,
  onToggleOrientation,
  onToggleHeadingUp,
  onToggleVoice,
  onRepeatVoice,
  onDragStart,
  onResizeStart,
  onResetLayout,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [baseZoom, setBaseZoom] = useState<number>(16);
  const [mapProvider, setMapProvider] = useState<'gsi' | 'osm'>('gsi');
  const [resizeTick, setResizeTick] = useState(0);

  // Auto-zoom in by +1 when approaching a turn (just like real Japanese car navs!)
  const effectiveZoom = Math.min(18, guidance.approachingTurn ? baseZoom + 1 : baseZoom);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setResizeTick((t) => t + 1));
    ro.observe(canvas);
    return () => ro.disconnect();
  }, [mode, orientation]);

  useEffect(() => {
    if (mode === 'off') return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = canvas.clientWidth || (mode === 'smartphone' ? 236 : 330);
    const height = canvas.clientHeight || (mode === 'smartphone' ? 245 : 175);
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }

    ctx.save();
    ctx.scale(dpr, dpr);

    // Clean warm Japanese map base background while tiles load
    ctx.fillStyle = '#e7edf3';
    ctx.fillRect(0, 0, width, height);

    const carGeo = localXZToGeo(vehicle.x, vehicle.z, route.origin);
    const carTile = latLngToWorldTile(carGeo.lat, carGeo.lng, effectiveZoom);
    const tileSize = 256;

    // Anchor car slightly lower than center in Heading-Up so more road ahead is visible
    const anchorX = width * 0.5;
    const anchorY = headingUp ? height * 0.68 : height * 0.52;

    ctx.save();
    ctx.translate(anchorX, anchorY);
    if (headingUp) {
      // vehicle.heading: 0 = North, +PI/2 = East -> rotate map by -heading so forward points straight UP
      ctx.rotate(-vehicle.heading);
    }

    // 1. Draw 3x3 real Slippy Map tiles (GSI or OpenStreetMap)
    const centerTx = Math.floor(carTile.x);
    const centerTy = Math.floor(carTile.y);
    const fracX = (carTile.x - centerTx) * tileSize;
    const fracY = (carTile.y - centerTy) * tileSize;

    for (let dx = -2; dx <= 2; dx++) {
      for (let dy = -2; dy <= 2; dy++) {
        const tx = centerTx + dx;
        const ty = centerTy + dy;
        const drawX = dx * tileSize - fracX;
        const drawY = dy * tileSize - fracY;
        const img = getOrLoadTile(mapProvider, effectiveZoom, tx, ty);
        if (img) {
          ctx.drawImage(img, drawX, drawY, tileSize, tileSize);
        } else {
          // Subtle clean grid fallback while offline or loading
          ctx.strokeStyle = 'rgba(148, 163, 184, 0.28)';
          ctx.lineWidth = 1;
          ctx.strokeRect(drawX, drawY, tileSize, tileSize);
        }
      }
    }

    // Helper: geo -> rotated map pixel offset relative to car
    const geoToPx = (lat: number, lng: number) => {
      const t = latLngToWorldTile(lat, lng, effectiveZoom);
      return {
        x: (t.x - carTile.x) * tileSize,
        y: (t.y - carTile.y) * tileSize,
      };
    };

    // 2. Draw route polyline (passed part muted gray, upcoming part vivid Google Maps blue)
    const drawRouteSlice = (
      fromPredicate: (s: number) => boolean,
      strokeColor: string,
      outlineColor: string,
      lineWidth: number,
    ) => {
      const pts = route.samples
        .filter((smp, idx) => fromPredicate(smp.s) && (idx % 2 === 0 || idx === route.samples.length - 1))
        .map((smp) => geoToPx(smp.lat, smp.lng));
      if (pts.length < 2) return;

      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';

      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
      ctx.strokeStyle = outlineColor;
      ctx.lineWidth = lineWidth + 3;
      ctx.stroke();

      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = lineWidth;
      ctx.stroke();
    };

    drawRouteSlice((s) => s <= vehicle.s + 6, '#94a3b8', 'rgba(255,255,255,0.8)', 5);
    drawRouteSlice((s) => s >= vehicle.s - 6, '#1a73e8', '#ffffff', 7);

    // 3. Draw upcoming feature badges (signals, stop signs, turns, arrival)
    for (const f of route.features) {
      if (f.s < vehicle.s - 30 || f.s > vehicle.s + 900) continue;
      const p = geoToPx(f.lat, f.lng);
      if (Math.hypot(p.x, p.y) > Math.max(width, height) * 0.9) continue;

      if (f.kind === 'stop_sign') {
        // Red inverted triangle
        ctx.beginPath();
        ctx.moveTo(p.x - 6, p.y - 5);
        ctx.lineTo(p.x + 6, p.y - 5);
        ctx.lineTo(p.x, p.y + 6);
        ctx.closePath();
        ctx.fillStyle = '#dc2626';
        ctx.fill();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.5;
        ctx.stroke();
      } else if (f.kind === 'traffic_signal') {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 5, 0, Math.PI * 2);
        ctx.fillStyle = '#0e5bb5';
        ctx.fill();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.5;
        ctx.stroke();
      } else if (f.kind === 'parking_target') {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 7, 0, Math.PI * 2);
        ctx.fillStyle = '#16a34a';
        ctx.fill();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2;
        ctx.stroke();
      }
    }

    ctx.restore();

    // 4. Draw Car Navigation Arrow Icon at anchor
    ctx.save();
    ctx.translate(anchorX, anchorY);
    if (!headingUp) {
      ctx.rotate(vehicle.heading);
    }

    // Soft blue GPS halo
    ctx.beginPath();
    ctx.arc(0, 0, 15, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(26, 115, 232, 0.22)';
    ctx.fill();

    // White-bordered navigation chevron
    ctx.beginPath();
    ctx.moveTo(0, -11);
    ctx.lineTo(9, 9);
    ctx.lineTo(0, 4);
    ctx.lineTo(-9, 9);
    ctx.closePath();
    ctx.fillStyle = '#1a73e8';
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2.2;
    ctx.stroke();
    ctx.restore();

    // 5. Compass North indicator pill (top-right inside map canvas)
    ctx.save();
    ctx.translate(width - 22, 22);
    ctx.beginPath();
    ctx.arc(0, 0, 13, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
    ctx.fill();
    ctx.strokeStyle = '#cbd5e1';
    ctx.lineWidth = 1;
    ctx.stroke();
    if (headingUp) ctx.rotate(-vehicle.heading);
    ctx.beginPath();
    ctx.moveTo(0, -8);
    ctx.lineTo(4, 1);
    ctx.lineTo(-4, 1);
    ctx.closePath();
    ctx.fillStyle = '#dc2626';
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(0, 8);
    ctx.lineTo(4, 1);
    ctx.lineTo(-4, 1);
    ctx.closePath();
    ctx.fillStyle = '#64748b';
    ctx.fill();
    ctx.restore();

    ctx.restore();
  }, [route, vehicle, effectiveZoom, headingUp, mode, orientation, mapProvider, resizeTick]);

  if (mode === 'off') {
    return (
      <div className="carnavi-collapsed">
        <button
          id="open-carnavi-btn"
          type="button"
          className="btn btn-dark btn-sm"
          onClick={() => onChangeMode('carnavi')}
        >
          <Smartphone size={15} /> カーナビを表示
        </button>
      </div>
    );
  }

  // Compute realistic ETA clock text
  const etaDate = new Date(Date.now() + guidance.remainingMinutes * 60_000);
  const etaClock = `${String(etaDate.getHours()).padStart(2, '0')}:${String(
    etaDate.getMinutes(),
  ).padStart(2, '0')}`;

  const distText =
    guidance.nextDistanceMeters >= 1000
      ? `${(guidance.nextDistanceMeters / 1000).toFixed(1)} km`
      : `${Math.max(10, Math.round(guidance.nextDistanceMeters / 10) * 10)} m`;

  const modeClass =
    mode === 'smartphone'
      ? orientation === 'portrait'
        ? 'mode-smartphone mode-portrait'
        : 'mode-smartphone mode-landscape'
      : 'mode-carnavi';

  return (
    <aside
      className={`carnavi-unit ${modeClass}`}
      aria-label="車載カーナビ・スマホナビ"
    >
      {/* Top Turn-by-Turn Green/Blue Guidance Banner (drag to reposition) */}
      <div
        className={`carnavi-banner ${guidance.approachingTurn ? 'imminent' : ''}`}
        onPointerDown={onDragStart}
        onDoubleClick={onResetLayout}
        style={onDragStart ? { cursor: 'grab', touchAction: 'none' } : undefined}
        title={onDragStart ? 'ドラッグで位置を移動 / ダブルクリックで初期位置に戻す' : undefined}
      >
        <div className="carnavi-turn-arrow">
          <DirectionIcon dir={guidance.nextDirection} size={22} />
        </div>
        <div className="carnavi-turn-meta">
          <div className="carnavi-turn-dist-row">
            <span className="carnavi-turn-dist">{distText}</span>
            <span className="carnavi-turn-action">
              {guidance.nextDirection === 'left'
                ? '先 左折'
                : guidance.nextDirection === 'right'
                  ? '先 右折'
                  : guidance.nextDirection === 'arrive'
                    ? '先 目的地'
                    : '道なり'}
            </span>
          </div>
          <div className="carnavi-turn-label">{guidance.nextLabel}</div>
        </div>
        <button
          type="button"
          className="carnavi-icon-btn"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => onChangeMode('off')}
          title="ナビを折りたたむ"
          aria-label="ナビを折りたたむ"
        >
          <Minimize2 size={14} />
        </button>
      </div>

      {/* Secondary "Then turn..." strip like Google Maps / Yahoo! Car Navi */}
      {guidance.thenDirection && (
        <div className="carnavi-then-strip">
          <span>その先</span>
          <DirectionIcon dir={guidance.thenDirection} size={14} />
          <span>
            {guidance.thenDirection === 'left'
              ? '左折'
              : guidance.thenDirection === 'right'
                ? '右折'
                : '目的地'}
          </span>
        </div>
      )}

      {/* Live Rotating Map Canvas */}
      <div className="carnavi-map-wrap">
        <canvas ref={canvasRef} className="carnavi-map-canvas" />

        {/* On-map quick zoom & map source buttons */}
        <div className="carnavi-map-controls">
          <button
            type="button"
            className="carnavi-map-btn"
            onClick={() => setBaseZoom((z) => Math.min(18, z + 1))}
            title="地図を拡大"
          >
            <ZoomIn size={13} />
          </button>
          <button
            type="button"
            className="carnavi-map-btn"
            onClick={() => setBaseZoom((z) => Math.max(14, z - 1))}
            title="地図を縮小"
          >
            <ZoomOut size={13} />
          </button>
          <button
            type="button"
            className="carnavi-map-btn"
            onClick={onToggleHeadingUp}
            title={headingUp ? '現在: 進行方向上（クリックで北上）' : '現在: 北上（クリックで進行方向上）'}
          >
            <Compass size={13} />
          </button>
          <button
            type="button"
            className="carnavi-map-btn"
            onClick={() => setMapProvider((p) => (p === 'gsi' ? 'osm' : 'gsi'))}
            title={`地図切替（現在: ${mapProvider === 'gsi' ? '国土地理院' : 'OSM'}）`}
          >
            <MapIcon size={13} />
          </button>
        </div>

        {/* Last Voice Prompt Caption Pill */}
        {guidance.lastVoicePrompt && (
          <div className="carnavi-voice-caption">
            <Volume2 size={12} style={{ flexShrink: 0 }} />
            <span>{guidance.lastVoicePrompt}</span>
          </div>
        )}
      </div>

      {/* Bottom ETA + Mode & Voice Bar */}
      <div className="carnavi-footer">
        <div className="carnavi-eta">
          <strong>{guidance.remainingMinutes}分</strong>
          <span>
            {(guidance.remainingMeters / 1000).toFixed(1)} km ・ 到着 {etaClock}
          </span>
        </div>
        <div className="carnavi-footer-btns">
          <button
            type="button"
            className="carnavi-mini-btn"
            onClick={onRepeatVoice}
            title="現在のナビ音声をもう一度聞く"
          >
            <RotateCw size={12} /> 再案内
          </button>
          <button
            type="button"
            className={`carnavi-mini-btn ${voiceEnabled ? 'active' : ''}`}
            onClick={onToggleVoice}
            title="カーナビ音声案内のON/OFF"
          >
            {voiceEnabled ? <Volume2 size={12} /> : <VolumeX size={12} />}
            ナビ声
          </button>
          {mode === 'smartphone' && onToggleOrientation && (
            <button
              type="button"
              className="carnavi-mini-btn"
              onClick={onToggleOrientation}
              title="スマホの縦置き / 横置きを切替"
            >
              <Smartphone size={12} />
              {orientation === 'portrait' ? '横置き' : '縦置き'}
            </button>
          )}
          <button
            type="button"
            className="carnavi-mini-btn"
            onClick={() => onChangeMode(mode === 'smartphone' ? 'carnavi' : 'smartphone')}
            title="スマホ / 車載ナビを切替"
          >
            {mode === 'smartphone' ? <Monitor size={12} /> : <Smartphone size={12} />}
            {mode === 'smartphone' ? '車載ナビ' : 'スマホ'}
          </button>
        </div>
      </div>

      {/* Bottom-right resize grip */}
      {onResizeStart && (
        <div
          className="carnavi-resize-handle"
          onPointerDown={onResizeStart}
          onDoubleClick={onResetLayout}
          title="ドラッグでサイズ変更 / ダブルクリックで初期サイズに戻す"
          aria-label="ナビサイズ変更ハンドル"
        />
      )}
    </aside>
  );
};
