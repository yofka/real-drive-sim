import React, { useEffect, useState } from 'react';
import { CheckCircle2, Gauge, RotateCcw, Sliders, X } from 'lucide-react';
import type { WheelCalibration } from '../types/sim';
import {
  WHEEL_PRESETS,
  normalizePedalAxis,
  saveWheelCalibration,
} from '../sim/InputManager';

interface WheelCalibrationModalProps {
  calibration: WheelCalibration;
  onChange: (cal: WheelCalibration) => void;
  onClose: () => void;
}

interface RawGamepadSnapshot {
  id: string;
  axes: number[];
  pressedButtons: number[];
}

export const WheelCalibrationModal: React.FC<WheelCalibrationModalProps> = ({
  calibration,
  onChange,
  onClose,
}) => {
  const [draft, setDraft] = useState<WheelCalibration>({ ...calibration });
  const [rawPad, setRawPad] = useState<RawGamepadSnapshot | null>(null);
  const [wizardStep, setWizardStep] = useState<'idle' | 'steer' | 'throttle' | 'brake'>('idle');
  const [baselineAxes, setBaselineAxes] = useState<number[]>([]);

  useEffect(() => {
    let raf = 0;
    const poll = () => {
      raf = requestAnimationFrame(poll);
      const pads = navigator.getGamepads ? navigator.getGamepads() : [];
      let found: Gamepad | null = null;
      for (const p of pads) {
        if (p && p.connected) {
          found = p;
          break;
        }
      }
      if (found) {
        const pressed: number[] = [];
        found.buttons.forEach((b, idx) => {
          if (b.pressed) pressed.push(idx);
        });
        setRawPad({
          id: found.id,
          axes: Array.from(found.axes),
          pressedButtons: pressed,
        });
      } else {
        setRawPad(null);
      }
    };
    raf = requestAnimationFrame(poll);
    return () => cancelAnimationFrame(raf);
  }, []);

  const beginAxisCapture = (target: 'steer' | 'throttle' | 'brake') => {
    if (!rawPad) return;
    setBaselineAxes([...rawPad.axes]);
    setWizardStep(target);
  };

  const confirmAxisCapture = () => {
    if (!rawPad || baselineAxes.length === 0 || wizardStep === 'idle') return;
    let bestAxis = 0;
    let bestDelta = 0;
    rawPad.axes.forEach((val, idx) => {
      const delta = Math.abs(val - (baselineAxes[idx] ?? 0));
      if (delta > bestDelta) {
        bestDelta = delta;
        bestAxis = idx;
      }
    });

    if (bestDelta < 0.15) {
      setWizardStep('idle');
      return;
    }

    const rest = baselineAxes[bestAxis] ?? 0;
    const full = rawPad.axes[bestAxis] ?? 0;

    if (wizardStep === 'steer') {
      setDraft((d) => ({
        ...d,
        steerAxis: bestAxis,
        steerInvert: full < rest,
      }));
    } else if (wizardStep === 'throttle') {
      setDraft((d) => ({
        ...d,
        throttleAxis: bestAxis,
        throttleRest: Number(rest.toFixed(2)),
        throttleFull: Number(full.toFixed(2)),
        throttleInvert: full < rest,
        combinedPedals: bestAxis === d.brakeAxis,
      }));
    } else if (wizardStep === 'brake') {
      setDraft((d) => ({
        ...d,
        brakeAxis: bestAxis,
        brakeRest: Number(rest.toFixed(2)),
        brakeFull: Number(full.toFixed(2)),
        brakeInvert: full < rest,
        combinedPedals: bestAxis === d.throttleAxis,
      }));
    }
    setWizardStep('idle');
  };

  const liveSteer = rawPad
    ? (draft.steerInvert ? -1 : 1) * (rawPad.axes[draft.steerAxis] ?? 0)
    : 0;
  const liveThrottle = rawPad
    ? normalizePedalAxis(rawPad.axes[draft.throttleAxis] ?? draft.throttleRest, draft.throttleRest, draft.throttleFull)
    : 0;
  const liveBrake = rawPad
    ? normalizePedalAxis(rawPad.axes[draft.brakeAxis] ?? draft.brakeRest, draft.brakeRest, draft.brakeFull)
    : 0;

  const handleSave = () => {
    saveWheelCalibration(draft);
    onChange(draft);
    onClose();
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="ハンドルコントローラー設定">
      <div className="modal-card">
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Sliders size={20} color="#0e5bb5" />
            <h2>ハンドルコントローラー設定・キャリブレーション</h2>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onClose} aria-label="閉じる">
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          <div
            style={{
              padding: '12px 14px',
              borderRadius: 10,
              background: rawPad ? 'var(--signal-green-soft)' : 'var(--bg-surface-subtle)',
              border: `1px solid ${rawPad ? '#a6dfc0' : 'var(--border-subtle)'}`,
              fontSize: '0.86rem',
            }}
          >
            {rawPad ? (
              <div>
                <div style={{ fontWeight: 700, color: 'var(--signal-green)', display: 'flex', alignItems: 'center', gap: 6 }}>
                  <CheckCircle2 size={16} /> 接続を検出しました：{rawPad.id}
                </div>
                <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', marginTop: 4 }}>
                  軸数: {rawPad.axes.length} ／ 押下中ボタン:{' '}
                  {rawPad.pressedButtons.length > 0 ? rawPad.pressedButtons.join(', ') : 'なし'}
                </div>
              </div>
            ) : (
              <div>
                <div style={{ fontWeight: 700 }}>ハンドルコントローラー未検出（キーボード操作はそのまま利用可能）</div>
                <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', marginTop: 4 }}>
                  USB接続後にハンドルを少し回すかボタンを押すとブラウザ（Web Gamepad API）が自動認識します。
                </div>
              </div>
            )}
          </div>

          <div className="section-block">
            <h3 className="section-heading">1. 機種別ワンクリックプリセット</h3>
            <div className="choice-grid two-col">
              {Object.entries(WHEEL_PRESETS).map(([key, preset]) => (
                <button
                  key={key}
                  type="button"
                  className={`choice-card ${draft.presetName === preset.presetName ? 'selected' : ''}`}
                  onClick={() => setDraft({ ...preset })}
                >
                  <span className="choice-title">{preset.presetName}</span>
                  <span className="choice-sub">
                    ステア軸 {preset.steerAxis} / アクセル軸 {preset.throttleAxis} / ブレーキ軸 {preset.brakeAxis}
                  </span>
                </button>
              ))}
            </div>
          </div>

          <div className="section-block">
            <h3 className="section-heading">
              <span>2. 対話式キャリブレーション（反転ペダルを自動補正）</span>
              <Gauge size={16} color="#4a5968" />
            </h3>
            <p className="section-hint">
              Logicool G29/G923等は「離した状態が +1.0、踏み込むと -1.0」になることがあります。下のボタンで簡単に自動校正できます。
            </p>

            {wizardStep === 'idle' ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={!rawPad}
                  onClick={() => beginAxisCapture('steer')}
                >
                  ステアリング軸を自動検出
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={!rawPad}
                  onClick={() => beginAxisCapture('throttle')}
                >
                  アクセルペダルを校正
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={!rawPad}
                  onClick={() => beginAxisCapture('brake')}
                >
                  ブレーキペダルを校正
                </button>
              </div>
            ) : (
              <div
                style={{
                  padding: 12,
                  borderRadius: 8,
                  background: 'var(--sign-blue-soft)',
                  border: '1px solid var(--sign-blue)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                }}
              >
                <div style={{ fontSize: '0.86rem', fontWeight: 600 }}>
                  {wizardStep === 'steer' && 'ハンドルを右方向へ大きく回した状態で「確定」を押してください'}
                  {wizardStep === 'throttle' && 'アクセルペダルを奥まで踏み込んだ状態で「確定」を押してください'}
                  {wizardStep === 'brake' && 'ブレーキペダルを奥まで踏み込んだ状態で「確定」を押してください'}
                </div>
                <button type="button" className="btn btn-primary btn-sm" onClick={confirmAxisCapture}>
                  確定
                </button>
              </div>
            )}

            {/* Live Calibrated Preview */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: '1fr 1fr 1fr',
                gap: 12,
                padding: 12,
                borderRadius: 8,
                background: 'var(--bg-surface-subtle)',
              }}
            >
              <div>
                <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                  ステア確認 ({Math.round(liveSteer * 100)}%)
                </div>
                <div style={{ height: 10, background: '#cbd5e1', borderRadius: 99, position: 'relative', marginTop: 6 }}>
                  <div
                    style={{
                      position: 'absolute',
                      top: -2,
                      left: `${50 + Math.max(-1, Math.min(1, liveSteer)) * 46}%`,
                      width: 14,
                      height: 14,
                      borderRadius: '50%',
                      background: 'var(--sign-blue)',
                      transform: 'translateX(-50%)',
                    }}
                  />
                </div>
              </div>
              <div>
                <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                  アクセル ({Math.round(liveThrottle * 100)}%)
                </div>
                <div style={{ height: 10, background: '#cbd5e1', borderRadius: 99, overflow: 'hidden', marginTop: 6 }}>
                  <div style={{ height: '100%', width: `${liveThrottle * 100}%`, background: 'var(--signal-green)' }} />
                </div>
              </div>
              <div>
                <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                  ブレーキ ({Math.round(liveBrake * 100)}%)
                </div>
                <div style={{ height: 10, background: '#cbd5e1', borderRadius: 99, overflow: 'hidden', marginTop: 6 }}>
                  <div style={{ height: '100%', width: `${liveBrake * 100}%`, background: 'var(--signal-red)' }} />
                </div>
              </div>
            </div>
          </div>

          <div className="section-block">
            <h3 className="section-heading">3. 舵角感度・デッドゾーン＆ボタン割り当て</h3>
            <div className="slider-group">
              <div className="slider-row">
                <div className="slider-label-row">
                  <span>ステアリング感度</span>
                  <span className="slider-value">{draft.steerSensitivity.toFixed(2)}x</span>
                </div>
                <input
                  type="range"
                  min={0.5}
                  max={2.0}
                  step={0.05}
                  value={draft.steerSensitivity}
                  onChange={(e) => setDraft({ ...draft, steerSensitivity: parseFloat(e.target.value) })}
                />
              </div>
              <div className="slider-row">
                <div className="slider-label-row">
                  <span>デッドゾーン（中央の遊び）</span>
                  <span className="slider-value">{Math.round(draft.steerDeadzone * 100)}%</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={0.15}
                  step={0.01}
                  value={draft.steerDeadzone}
                  onChange={(e) => setDraft({ ...draft, steerDeadzone: parseFloat(e.target.value) })}
                />
              </div>
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(3, 1fr)',
                gap: 8,
                fontSize: '0.78rem',
                color: 'var(--text-secondary)',
              }}
            >
              <div>左ウインカー: パドル / Q</div>
              <div>右ウインカー: パドル / E</div>
              <div>ハザード: Btn {draft.buttonHazard} / H</div>
              <div>左右確認: 十字キー / Z・C</div>
              <div>シフト切替: Btn {draft.buttonShiftToggle} / G</div>
              <div>視点切替: Btn {draft.buttonCameraToggle} / V</div>
            </div>

            <p className="section-hint">
              ※ ブラウザ（Web Gamepad API）の仕様により、Forzaのような強いDirectInputフォースフィードバック反力は再現されませんが、舵角・ペダル・パドル入力は高精度に動作します。
            </p>
          </div>
        </div>

        <div className="modal-footer">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setDraft({ ...WHEEL_PRESETS.logitech_g29 })}
          >
            <RotateCcw size={15} /> 初期値に戻す
          </button>
          <button type="button" className="btn btn-primary" onClick={handleSave}>
            設定を保存
          </button>
        </div>
      </div>
    </div>
  );
};
