import React, { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import {
  ArrowLeft,
  ExternalLink,
  Film,
  MapPin,
  RotateCcw,
} from 'lucide-react';
import {
  VEHICLE_SPECS,
  type DriveSessionSummary,
  type ReplayClip,
  type ScoreAxis,
} from '../types/sim';
import { buildStreetViewUrl } from '../services/mapDataService';
import { ReplayPlayerModal } from './ReplayPlayerModal';

interface DebriefReportProps {
  summary: DriveSessionSummary;
  onRetryFromS: (startS: number) => void;
  onRetrySameSegment: () => void;
  onBackToSetup: () => void;
}

const AXIS_LABELS: Record<ScoreAxis, string> = {
  safetyCheck: '安全確認・ウインカー・発進手順',
  signalsStops: '信号厳守・一時停止（止まれ）',
  vulnerableUsers: '歩行者・自転車・横断歩道への配慮',
  clearance: '車幅感覚・側方間隔・車間距離',
  smoothness: '速度管理・滑らかな加減速',
};

export const DebriefReport: React.FC<DebriefReportProps> = ({
  summary,
  onRetryFromS,
  onRetrySameSegment,
  onBackToSetup,
}) => {
  const mapHostRef = useRef<HTMLDivElement | null>(null);
  const [activeClip, setActiveClip] = useState<ReplayClip | null>(null);

  useEffect(() => {
    const host = mapHostRef.current;
    if (!host) return;
    const map = L.map(host, {
      center: [summary.route.origin.lat, summary.route.origin.lng],
      zoom: 14,
    });
    L.tileLayer('https://cyberjapandata.gsi.go.jp/xyz/std/{z}/{x}/{y}.png', {
      maxZoom: 18,
      attribution: '地図データ: 国土地理院',
    }).addTo(map);

    const segCoords: [number, number][] = summary.route.samples
      .filter((s) => s.s >= summary.config.segmentStartS && s.s <= summary.config.segmentEndS)
      .filter((_, idx, arr) => idx % 2 === 0 || idx === arr.length - 1)
      .map((s) => [s.lat, s.lng]);

    if (segCoords.length >= 2) {
      const line = L.polyline(segCoords, { color: '#0e5bb5', weight: 6, opacity: 0.85 }).addTo(map);
      map.fitBounds(line.getBounds(), { padding: [32, 32], maxZoom: 16 });
    }

    for (const inc of summary.incidents) {
      const fill =
        inc.severity === 'violation'
          ? '#dc2626'
          : inc.severity === 'warning'
            ? '#d97706'
            : '#16834a';
      L.circleMarker([inc.lat, inc.lng], {
        radius: 8,
        color: '#ffffff',
        weight: 2,
        fillColor: fill,
        fillOpacity: 0.95,
      })
        .bindPopup(`<strong>${inc.title}</strong><br/>${inc.detail}`)
        .addTo(map);
    }

    return () => {
      map.remove();
    };
  }, [summary]);

  const scoreTier =
    summary.totalScore >= 85 ? '' : summary.totalScore >= 65 ? 'mid' : 'low';
  const durationMin = Math.floor(summary.durationSec / 60);
  const durationSecRem = Math.round(summary.durationSec % 60);

  return (
    <div className="debrief-layout">
      <div className="debrief-hero">
        <div className={`score-circle ${scoreTier}`}>
          <span className="score-circle-num">{summary.totalScore}</span>
          <span style={{ fontSize: '0.75rem', fontWeight: 700 }}>/ 100点</span>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <h2 style={{ margin: 0, fontSize: '1.2rem' }}>AI教官 運転診断レポート</h2>
            <span className="stat-chip">
              走行距離 {(summary.distanceMeters / 1000).toFixed(2)} km
            </span>
            <span className="stat-chip">
              走行時間 {durationMin}分{durationSecRem}秒
            </span>
            <span className="stat-chip">
              {VEHICLE_SPECS[summary.config.vehicleClass].name}
            </span>
          </div>
          <p style={{ margin: 0, fontSize: '0.92rem', color: 'var(--text-secondary)' }}>
            {summary.coachSummary}
          </p>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <button type="button" className="btn btn-primary" onClick={onRetrySameSegment}>
            <RotateCcw size={16} /> 同じ区間をもう一度練習
          </button>
          <button type="button" className="btn btn-secondary" onClick={onBackToSetup}>
            <ArrowLeft size={16} /> ルート・環境設定へ戻る
          </button>
        </div>
      </div>

      <div className="debrief-grid">
        {/* Left: 5-Axis Evaluation + Incident Map */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
          <div className="panel-card">
            <h3 style={{ margin: 0, fontSize: '0.98rem' }}>5項目 安全運転スキル診断</h3>
            {(Object.keys(AXIS_LABELS) as ScoreAxis[]).map((axis) => {
              const val = summary.axisScores[axis];
              return (
                <div key={axis} className="axis-bar-row">
                  <div className="axis-bar-head">
                    <span>{AXIS_LABELS[axis]}</span>
                    <span style={{ fontFamily: 'var(--font-mono)' }}>{val}点</span>
                  </div>
                  <div className="axis-bar-track">
                    <div
                      className="axis-bar-fill"
                      style={{
                        width: `${val}%`,
                        background:
                          val >= 85
                            ? 'var(--signal-green)'
                            : val >= 65
                              ? 'var(--signal-amber)'
                              : 'var(--signal-red)',
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </div>

          <div className="panel-card">
            <h3 style={{ margin: 0, fontSize: '0.98rem', display: 'flex', alignItems: 'center', gap: 6 }}>
              <MapPin size={17} color="#0e5bb5" /> 危険箇所・ヒヤリハットマップ
            </h3>
            <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
              赤＝違反・危険 ／ 黄＝注意・ヒヤリハット ／ 緑＝模範的な安全運転
            </div>
            <div
              ref={mapHostRef}
              style={{ width: '100%', height: 290, borderRadius: 10, overflow: 'hidden' }}
            />
          </div>
        </div>

        {/* Right: Incident List with 200m-before Retry + 3D Dashcam Replay + Street View */}
        <div className="panel-card">
          <h3 style={{ margin: 0, fontSize: '0.98rem' }}>
            走行イベント一覧（{summary.incidents.length}件）— 苦手箇所をピンポイント反復練習
          </h3>
          {summary.incidents.length === 0 ? (
            <div style={{ padding: 20, textAlign: 'center', color: 'var(--text-secondary)' }}>
              違反やヒヤリハットは記録されませんでした。落ち着いて安全に運転できています！
            </div>
          ) : (
            <div className="incident-list">
              {summary.incidents.map((inc) => {
                const clip = inc.replayClipId ? summary.replayClips[inc.replayClipId] : undefined;
                const retryS = Math.max(0, Math.round(inc.s - 200));
                return (
                  <div key={inc.id} className={`incident-card ${inc.severity}`}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                      <strong style={{ fontSize: '0.9rem' }}>{inc.title}</strong>
                      <span
                        style={{
                          fontFamily: 'var(--font-mono)',
                          fontSize: '0.82rem',
                          fontWeight: 700,
                          color:
                            inc.severity === 'violation'
                              ? 'var(--signal-red)'
                              : inc.severity === 'warning'
                                ? 'var(--signal-amber)'
                                : 'var(--signal-green)',
                        }}
                      >
                        {inc.scoreDelta > 0 ? `+${inc.scoreDelta}` : inc.scoreDelta}点 / {(inc.s / 1000).toFixed(2)}km地点
                      </span>
                    </div>
                    <div style={{ fontSize: '0.84rem', color: 'var(--text-primary)' }}>{inc.detail}</div>
                    <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                      AI教官アドバイス：{inc.advice}
                    </div>

                    <div className="incident-actions">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => onRetryFromS(retryS)}
                      >
                        <RotateCcw size={13} /> この地点の200m手前から再挑戦
                      </button>
                      {clip && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => setActiveClip(clip)}
                        >
                          <Film size={13} /> 3Dドラレコ再生
                        </button>
                      )}
                      <a
                        href={buildStreetViewUrl(inc.lat, inc.lng, inc.heading)}
                        target="_blank"
                        rel="noreferrer"
                        className="btn btn-secondary btn-sm"
                        style={{ textDecoration: 'none' }}
                      >
                        実景ストリートビュー <ExternalLink size={12} />
                      </a>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {activeClip && (
        <ReplayPlayerModal
          clip={activeClip}
          route={summary.route}
          spec={VEHICLE_SPECS[summary.config.vehicleClass]}
          onClose={() => setActiveClip(null)}
        />
      )}
    </div>
  );
};
