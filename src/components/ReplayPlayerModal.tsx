import React, { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { Eye, Pause, Play, RotateCcw, X } from 'lucide-react';
import type { ReplayClip, RouteData, VehicleSpec } from '../types/sim';
import { RoadBuilder } from '../sim/RoadBuilder';

interface ReplayPlayerModalProps {
  clip: ReplayClip;
  route: RouteData;
  spec: VehicleSpec;
  onClose: () => void;
}

/**
 * 3D Dashcam / Overhead Replay Modal for reviewing near-misses and car width clearance
 * (inspired by City Car Driving's replay review feature).
 */
export const ReplayPlayerModal: React.FC<ReplayPlayerModalProps> = ({
  clip,
  route,
  spec,
  onClose,
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [frameIdx, setFrameIdx] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [slowMo, setSlowMo] = useState(true);
  const [viewMode, setViewMode] = useState<'overhead' | 'cockpit'>('overhead');

  const playingRef = useRef(playing);
  playingRef.current = playing;
  const slowMoRef = useRef(slowMo);
  slowMoRef.current = slowMo;
  const viewModeRef = useRef(viewMode);
  viewModeRef.current = viewMode;
  const frameIdxRef = useRef(frameIdx);
  frameIdxRef.current = frameIdx;

  useEffect(() => {
    const host = hostRef.current;
    if (!host || clip.frames.length === 0) return;

    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(host.clientWidth || 660, host.clientHeight || 360);
    host.innerHTML = '';
    host.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x1e293b);
    scene.add(new THREE.HemisphereLight(0xdbeafe, 0x334155, 1.2));
    const dir = new THREE.DirectionalLight(0xffffff, 1.0);
    dir.position.set(30, 60, 30);
    scene.add(dir);

    // Road around clip center
    const f0 = clip.frames[0];
    const nearest = route.samples.reduce((best, s) =>
      Math.hypot(s.x - f0.x, s.z - f0.z) < Math.hypot(best.x - f0.x, best.z - f0.z) ? s : best,
    );
    const road = new RoadBuilder(route, Math.max(0, nearest.s - 90), Math.min(route.totalLengthMeters, nearest.s + 140), false);
    scene.add(road.group);

    // Ground
    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(600, 600),
      new THREE.MeshStandardMaterial({ color: 0x3f4e45, roughness: 0.95 }),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.set(f0.x, -0.05, f0.z);
    scene.add(ground);

    // Player car box (highlighted bright blue-white so width clearance is super obvious)
    const playerGroup = new THREE.Group();
    const pBody = new THREE.Mesh(
      new THREE.BoxGeometry(spec.width, 1.35, spec.length),
      new THREE.MeshStandardMaterial({ color: 0x38bdf8, roughness: 0.35 }),
    );
    pBody.position.y = 0.72;
    playerGroup.add(pBody);
    scene.add(playerGroup);

    const agentMeshes = new Map<string, THREE.Mesh>();
    const camera = new THREE.PerspectiveCamera(
      58,
      (host.clientWidth || 660) / (host.clientHeight || 360),
      0.2,
      300,
    );

    let raf = 0;
    let lastTs = performance.now();
    let accum = 0;

    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      const dt = Math.min(0.05, (now - lastTs) / 1000);
      lastTs = now;

      if (playingRef.current) {
        accum += dt * (slowMoRef.current ? 0.5 : 1.0);
        if (accum >= 0.1) {
          accum -= 0.1;
          const next = (frameIdxRef.current + 1) % clip.frames.length;
          frameIdxRef.current = next;
          setFrameIdx(next);
        }
      }

      const frame = clip.frames[frameIdxRef.current] ?? clip.frames[0];
      const frameSmp = route.samples.reduce((best, s) =>
        Math.hypot(s.x - frame.x, s.z - frame.z) < Math.hypot(best.x - frame.x, best.z - frame.z) ? s : best,
      );
      const fy = frameSmp.y ?? 0;
      ground.position.y = fy - 4.0;

      playerGroup.position.set(frame.x, fy, frame.z);
      playerGroup.rotation.y = -frame.heading;

      // Sync snapshot agents
      const seen = new Set<string>();
      for (const a of frame.agents) {
        seen.add(a.id);
        let mesh = agentMeshes.get(a.id);
        if (!mesh) {
          const isVuln = a.kind === 'cyclist' || a.kind === 'pedestrian' || a.kind === 'student';
          mesh = new THREE.Mesh(
            new THREE.BoxGeometry(a.width, isVuln ? 1.6 : 1.5, a.length),
            new THREE.MeshStandardMaterial({
              color: isVuln ? 0xfbbf24 : a.kind === 'parked_truck' ? 0xf8fafc : new THREE.Color(a.color),
            }),
          );
          agentMeshes.set(a.id, mesh);
          scene.add(mesh);
        }
        mesh.position.set(a.x, fy + 0.78, a.z);
        mesh.rotation.y = -a.heading;
      }
      for (const [id, mesh] of agentMeshes.entries()) {
        if (!seen.has(id)) {
          scene.remove(mesh);
          agentMeshes.delete(id);
        }
      }

      if (viewModeRef.current === 'overhead') {
        camera.position.set(
          frame.x - Math.sin(frame.heading) * 9,
          fy + 14.5,
          frame.z + Math.cos(frame.heading) * 9,
        );
        camera.lookAt(frame.x + Math.sin(frame.heading) * 4, fy + 0.5, frame.z - Math.cos(frame.heading) * 4);
      } else {
        camera.position.set(frame.x, fy + spec.eyeHeight + 0.2, frame.z);
        camera.lookAt(frame.x + Math.sin(frame.heading) * 18, fy + 1.0, frame.z - Math.cos(frame.heading) * 18);
      }

      renderer.render(scene, camera);
    };

    raf = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(raf);
      renderer.dispose();
      host.innerHTML = '';
    };
  }, [clip, route, spec]);

  const currentFrame = clip.frames[frameIdx] ?? clip.frames[0];

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="ドラレコ3Dリプレイ">
      <div className="modal-card" style={{ maxWidth: 780 }}>
        <div className="modal-header">
          <div>
            <h2>ドラレコ3Dリプレイ：{clip.title}</h2>
            <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
              自車は水色、自転車・歩行者は黄色で強調表示されます（車幅と側方間隔の確認用）
            </div>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onClose} aria-label="閉じる">
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          <div className="replay-viewport">
            <div ref={hostRef} style={{ width: '100%', height: '100%' }} />
            {currentFrame && (
              <div
                style={{
                  position: 'absolute',
                  top: 10,
                  left: 10,
                  background: 'rgba(13, 19, 28, 0.85)',
                  color: '#fff',
                  padding: '5px 10px',
                  borderRadius: 6,
                  fontSize: '0.8rem',
                  fontFamily: 'var(--font-mono)',
                }}
              >
                速度 {Math.round(currentFrame.speedKmh)} km/h ／ ウインカー:{' '}
                {currentFrame.blinker === 'left'
                  ? '左'
                  : currentFrame.blinker === 'right'
                    ? '右'
                    : currentFrame.blinker === 'hazard'
                      ? 'ハザード'
                      : 'OFF'}
                {currentFrame.braking ? ' ／ ブレーキ点灯' : ''}
              </div>
            )}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <input
              type="range"
              min={0}
              max={Math.max(0, clip.frames.length - 1)}
              value={frameIdx}
              onChange={(e) => {
                const v = Number(e.target.value);
                frameIdxRef.current = v;
                setFrameIdx(v);
              }}
            />
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => setPlaying((p) => !p)}
                >
                  {playing ? <Pause size={14} /> : <Play size={14} />}
                  {playing ? '一時停止' : '再生'}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => {
                    frameIdxRef.current = 0;
                    setFrameIdx(0);
                    setPlaying(true);
                  }}
                >
                  <RotateCcw size={14} /> 最初から
                </button>
                <button
                  type="button"
                  className={`btn btn-sm ${slowMo ? 'btn-primary' : 'btn-secondary'}`}
                  onClick={() => setSlowMo((s) => !s)}
                >
                  {slowMo ? '0.5x スロー中' : '1.0x 通常速度'}
                </button>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setViewMode((v) => (v === 'overhead' ? 'cockpit' : 'overhead'))}
              >
                <Eye size={14} /> 視点：{viewMode === 'overhead' ? '上空俯瞰（車幅確認）' : '運転席視点'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
