import React, { useCallback, useEffect, useState } from 'react';
import { Gamepad2, Sliders } from 'lucide-react';
import {
  DEFAULT_SCENERY_SETTINGS,
  type DriveSessionSummary,
  type RouteData,
  type ScenerySettings,
  type SimulationConfig,
  type WheelCalibration,
} from './types/sim';
import { buildPresetCommuteRoute } from './services/presetRoutes';
import { loadWheelCalibration } from './sim/InputManager';
import { loadTtsSettings, saveTtsSettings } from './sim/SpeechService';
import { DebriefReport } from './components/DebriefReport';
import { DrivingView } from './components/DrivingView';
import { RouteSetupView } from './components/RouteSetupView';
import { WheelCalibrationModal } from './components/WheelCalibrationModal';

type AppScreen = 'setup' | 'driving' | 'debrief';

const SCENERY_SETTINGS_KEY = 'real_drive_sim_scenery_v1';

function loadScenerySettings(): ScenerySettings {
  try {
    const raw = localStorage.getItem(SCENERY_SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SCENERY_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<ScenerySettings>;
    return { ...DEFAULT_SCENERY_SETTINGS, ...parsed };
  } catch {
    return { ...DEFAULT_SCENERY_SETTINGS };
  }
}

export const App: React.FC = () => {
  const [route, setRoute] = useState<RouteData>(() => buildPresetCommuteRoute());
  const [config, setConfig] = useState<SimulationConfig>(() => {
    const initialRoute = buildPresetCommuteRoute();
    const firstChapter = initialRoute.chapters[0];
    return {
      vehicleClass: 'compact',
      timeOfDay: 'morning',
      weather: 'clear',
      coachingMode: 'assist',
      trafficDensity: 55,
      pedestrianCyclistDensity: 65,
      hazardFrequency: 55,
      requirePreDriveRoutine: true,
      voiceCoachEnabled: true,
      voiceRate: 1.05,
      naviDisplayMode: 'carnavi',
      naviVoiceEnabled: true,
      naviHeadingUp: true,
      ttsSettings: loadTtsSettings(),
      scenery: loadScenerySettings(),
      autoCameraLookOnSteer: false,
      segmentStartS: firstChapter?.startS ?? 0,
      segmentEndS: firstChapter?.endS ?? initialRoute.totalLengthMeters,
    };
  });
  const [screen, setScreen] = useState<AppScreen>('setup');
  const [driveKey, setDriveKey] = useState(1);
  const [wheelCalibration, setWheelCalibration] = useState<WheelCalibration>(() =>
    loadWheelCalibration(),
  );
  const [wheelModalOpen, setWheelModalOpen] = useState(false);
  const [connectedWheelName, setConnectedWheelName] = useState<string | null>(null);
  const [lastSummary, setLastSummary] = useState<DriveSessionSummary | null>(null);

  useEffect(() => {
    if (config.ttsSettings) {
      saveTtsSettings(config.ttsSettings);
    }
  }, [config.ttsSettings]);

  useEffect(() => {
    if (config.scenery) {
      try {
        localStorage.setItem(SCENERY_SETTINGS_KEY, JSON.stringify(config.scenery));
      } catch {
        // Ignore storage quota error
      }
    }
  }, [config.scenery]);

  // Monitor gamepad / steering wheel connection status for top nav badge
  useEffect(() => {
    const checkPads = () => {
      const pads = navigator.getGamepads ? navigator.getGamepads() : [];
      let found: string | null = null;
      for (const p of pads) {
        if (p && p.connected) {
          found = p.id;
          break;
        }
      }
      setConnectedWheelName(found);
    };
    const timer = window.setInterval(checkPads, 1000);
    window.addEventListener('gamepadconnected', checkPads);
    window.addEventListener('gamepaddisconnected', checkPads);
    checkPads();
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('gamepadconnected', checkPads);
      window.removeEventListener('gamepaddisconnected', checkPads);
    };
  }, []);

  const handleSelectRoute = useCallback((nextRoute: RouteData) => {
    setRoute(nextRoute);
    const first = nextRoute.chapters[0];
    setConfig((prev) => ({
      ...prev,
      segmentStartS: first?.startS ?? 0,
      segmentEndS: first?.endS ?? nextRoute.totalLengthMeters,
    }));
  }, []);

  const handleFinish = useCallback((summary: DriveSessionSummary) => {
    setLastSummary(summary);
    setScreen('debrief');
  }, []);

  const handleRetryFromS = useCallback(
    (startS: number) => {
      const clampedStart = Math.max(0, Math.min(route.totalLengthMeters - 120, startS));
      const nextEnd = Math.min(route.totalLengthMeters, Math.max(config.segmentEndS, clampedStart + 600));
      setConfig((prev) => ({
        ...prev,
        segmentStartS: clampedStart,
        segmentEndS: nextEnd,
        requirePreDriveRoutine: false, // jump straight into driving on pinpoint retry
      }));
      setDriveKey((k) => k + 1);
      setScreen('driving');
    },
    [route.totalLengthMeters, config.segmentEndS],
  );

  const handleRetrySameSegment = useCallback(() => {
    setDriveKey((k) => k + 1);
    setScreen('driving');
  }, []);

  return (
    <div className="app-shell">
      {screen !== 'driving' && (
        <header className="top-nav">
          <div className="brand-group">
            <div className="brand-mark" aria-hidden="true">
              道
            </div>
            <div>
              <h1 className="brand-title">リアル道シミュレーター</h1>
              <div className="brand-sub">
                実ルート対応・ペーパードライバーAI教習（完全無料・APIキー不要）
              </div>
            </div>
          </div>

          <div className="nav-actions">
            <div
              className={`wheel-status-chip ${connectedWheelName ? 'connected' : ''}`}
              title={connectedWheelName ?? 'ハンコン未接続（キーボードでも操作可能）'}
            >
              <span className="status-dot" />
              <Gamepad2 size={15} />
              <span>
                {connectedWheelName
                  ? `ハンコン接続済`
                  : 'ハンコン未接続（キーボード対応）'}
              </span>
            </div>
            <button
              id="open-wheel-settings-btn"
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setWheelModalOpen(true)}
            >
              <Sliders size={15} /> ハンコン設定
            </button>
          </div>
        </header>
      )}

      {screen === 'setup' && (
        <RouteSetupView
          route={route}
          config={config}
          onSelectRoute={handleSelectRoute}
          onChangeConfig={setConfig}
          onStartDrive={() => {
            setDriveKey((k) => k + 1);
            setScreen('driving');
          }}
        />
      )}

      {screen === 'driving' && (
        <DrivingView
          key={driveKey}
          route={route}
          config={config}
          wheelCalibration={wheelCalibration}
          onOpenWheelSettings={() => setWheelModalOpen(true)}
          onFinish={handleFinish}
          onAbortToSetup={() => setScreen('setup')}
        />
      )}

      {screen === 'debrief' && lastSummary && (
        <DebriefReport
          summary={lastSummary}
          onRetryFromS={handleRetryFromS}
          onRetrySameSegment={handleRetrySameSegment}
          onBackToSetup={() => setScreen('setup')}
        />
      )}

      {wheelModalOpen && (
        <WheelCalibrationModal
          calibration={wheelCalibration}
          onChange={setWheelCalibration}
          onClose={() => setWheelModalOpen(false)}
        />
      )}
    </div>
  );
};

export default App;
