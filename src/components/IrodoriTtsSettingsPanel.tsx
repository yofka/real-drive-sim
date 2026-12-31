import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, RefreshCw, Volume2 } from 'lucide-react';
import {
  DEFAULT_TTS_SETTINGS,
  type IrodoriTransport,
  type TtsSettings,
} from '../types/sim';
import {
  SpeechService,
  buildIrodoriLaunchCommands,
  fetchIrodoriServerStatus,
  type IrodoriServerCheckResult,
  type IrodoriVoiceInfo,
} from '../sim/SpeechService';

interface IrodoriTtsSettingsPanelProps {
  settings: TtsSettings;
  onChange: (next: TtsSettings) => void;
}

export const IrodoriTtsSettingsPanel: React.FC<IrodoriTtsSettingsPanelProps> = ({
  settings,
  onChange,
}) => {
  const [checking, setChecking] = useState(false);
  const [checkResult, setCheckResult] = useState<IrodoriServerCheckResult | null>(null);
  const [voices, setVoices] = useState<IrodoriVoiceInfo[]>([]);
  const [copiedKey, setCopiedKey] = useState<'local' | 'remote' | null>(null);
  const previewServiceRef = useRef<SpeechService | null>(null);

  useEffect(() => {
    return () => {
      previewServiceRef.current?.dispose();
      previewServiceRef.current = null;
    };
  }, []);

  const currentOrigin = useMemo(() => {
    if (typeof window !== 'undefined' && window.location?.origin) {
      return window.location.origin;
    }
    return 'https://yofka.github.io';
  }, []);

  const launchCommands = useMemo(
    () => buildIrodoriLaunchCommands(currentOrigin),
    [currentOrigin],
  );

  const update = (patch: Partial<TtsSettings>) => {
    onChange({ ...settings, ...patch });
  };

  const handleCheckConnection = async () => {
    setChecking(true);
    setCheckResult(null);
    const res = await fetchIrodoriServerStatus(settings.irodoriUrl, settings.irodoriToken);
    setCheckResult(res);
    if (res.ok) {
      setVoices(res.voices);
      previewServiceRef.current?.setKnownVoices(res.voices);
    }
    setChecking(false);
  };

  const handlePreview = (role: 'instructor' | 'navi') => {
    if (!previewServiceRef.current) {
      previewServiceRef.current = new SpeechService(settings);
    } else {
      previewServiceRef.current.updateSettings(settings);
    }
    if (voices.length > 0) {
      previewServiceRef.current.setKnownVoices(voices);
    }

    if (role === 'instructor') {
      previewServiceRef.current.speak({
        text: 'この先、一時停止です。停止線の手前で完全に止まり、左右を確認しましょう。',
        role: 'instructor',
        tone: 'info',
        rate: 1.05,
        force: true,
      });
    } else {
      previewServiceRef.current.speak({
        text: 'およそ100メートル先、左方向です。',
        role: 'navi',
        rate: 1.04,
        force: true,
      });
    }
  };

  const handleCopyCommand = async (key: 'local' | 'remote', text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800);
    } catch {
      // Clipboard API may be unavailable in restricted contexts
    }
  };

  return (
    <div className="section-block">
      <h2 className="section-heading">
        <span>音声合成エンジン（AI教官・ナビ声）</span>
        {settings.engine === 'irodori' && (
          <span className="tts-badge">Irodori</span>
        )}
      </h2>
      <p className="section-hint">
        普段はブラウザ標準音声でそのまま動作します。ローカルPCや Colab / Google Cloud 上の
        Irodori TTS Server に繋ぐと、自然な日本語 AI 音声でリアルタイム再生できます。
      </p>

      <div className="choice-grid two-col">
        <button
          type="button"
          className={`choice-card ${settings.engine === 'browser' ? 'selected' : ''}`}
          onClick={() => update({ engine: 'browser' })}
        >
          <span className="choice-title">ブラウザ標準</span>
          <span className="choice-sub">設定不要・完全オフライン</span>
        </button>
        <button
          type="button"
          className={`choice-card ${settings.engine === 'irodori' ? 'selected' : ''}`}
          onClick={() => update({ engine: 'irodori' })}
        >
          <span className="choice-title">Irodori TTS Server</span>
          <span className="choice-sub">高品質AI音声・低遅延</span>
        </button>
      </div>

      {settings.engine === 'irodori' && (
        <div className="irodori-config-box">
          <div className="irodori-field">
            <div className="irodori-label-row">
              <label htmlFor="irodori-url-input" className="irodori-label">
                サーバ URL
              </label>
              <button
                type="button"
                className="btn-link-mini"
                onClick={() => update({ irodoriUrl: DEFAULT_TTS_SETTINGS.irodoriUrl })}
              >
                ローカルPC (127.0.0.1)
              </button>
            </div>
            <input
              id="irodori-url-input"
              type="url"
              className="text-input"
              placeholder="http://127.0.0.1:18889 または https://xxxx.trycloudflare.com"
              value={settings.irodoriUrl}
              onChange={(e) => update({ irodoriUrl: e.target.value })}
            />
          </div>

          <div className="irodori-field">
            <label htmlFor="irodori-token-input" className="irodori-label">
              API トークン（リモート接続時のみ・ブラウザ内のみ保存）
            </label>
            <input
              id="irodori-token-input"
              type="password"
              className="text-input"
              autoComplete="off"
              placeholder="ローカル127.0.0.1のみなら空欄でOK"
              value={settings.irodoriToken}
              onChange={(e) => update({ irodoriToken: e.target.value })}
            />
          </div>

          <div className="field-row">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              style={{ flex: 1 }}
              disabled={checking}
              onClick={handleCheckConnection}
            >
              <RefreshCw size={14} className={checking ? 'spin-icon' : ''} />
              {checking ? '接続確認中...' : '接続テスト ＆ ボイス一覧を取得'}
            </button>
          </div>

          {checkResult && (
            <div
              className={`irodori-status ${checkResult.ok ? 'ok' : 'error'}`}
              role="status"
            >
              {checkResult.ok ? (
                <>
                  <strong>接続OK</strong>
                  {checkResult.version ? ` v${checkResult.version}` : ''}
                  {checkResult.state ? ` / 状態: ${checkResult.state}` : ''}
                  {checkResult.backend ? ` / ${checkResult.backend.toUpperCase()}` : ''}
                  {` / 登録ボイス: ${checkResult.voices.length}件`}
                </>
              ) : (
                <span>{checkResult.error}</span>
              )}
            </div>
          )}

          <div className="irodori-voice-grid">
            <div className="irodori-field">
              <div className="irodori-label-row">
                <label htmlFor="irodori-instructor-voice" className="irodori-label">
                  AI教官ボイス
                </label>
                <button
                  type="button"
                  className="btn-link-mini"
                  onClick={() => handlePreview('instructor')}
                >
                  <Volume2 size={12} /> 試聴
                </button>
              </div>
              {voices.length > 0 ? (
                <select
                  id="irodori-instructor-voice"
                  className="text-input"
                  value={settings.instructorVoice}
                  onChange={(e) => update({ instructorVoice: e.target.value })}
                >
                  <option value="">サーバ既定の声</option>
                  {voices.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.name} ({v.id.slice(0, 8)})
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  id="irodori-instructor-voice"
                  type="text"
                  className="text-input"
                  placeholder="空欄 = サーバ既定の声（IDまたは名前）"
                  value={settings.instructorVoice}
                  onChange={(e) => update({ instructorVoice: e.target.value })}
                />
              )}
            </div>

            <div className="irodori-field">
              <div className="irodori-label-row">
                <label htmlFor="irodori-navi-voice" className="irodori-label">
                  カーナビボイス
                </label>
                <button
                  type="button"
                  className="btn-link-mini"
                  onClick={() => handlePreview('navi')}
                >
                  <Volume2 size={12} /> 試聴
                </button>
              </div>
              {voices.length > 0 ? (
                <select
                  id="irodori-navi-voice"
                  className="text-input"
                  value={settings.naviVoice}
                  onChange={(e) => update({ naviVoice: e.target.value })}
                >
                  <option value="">サーバ既定の声</option>
                  {voices.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.name} ({v.id.slice(0, 8)})
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  id="irodori-navi-voice"
                  type="text"
                  className="text-input"
                  placeholder="空欄 = サーバ既定の声（IDまたは名前）"
                  value={settings.naviVoice}
                  onChange={(e) => update({ naviVoice: e.target.value })}
                />
              )}
            </div>
          </div>

          <div className="irodori-field">
            <span className="irodori-label">通信方式</span>
            <div className="choice-grid two-col">
              {(
                [
                  ['ws', 'WebSocket (推奨)', 'チャンク逐次・超低遅延'],
                  ['rest', 'REST API', '/v1/audio/speech (PCM)'],
                ] as const
              ).map(([mode, title, sub]) => (
                <button
                  key={mode}
                  type="button"
                  className={`choice-card ${settings.irodoriTransport === mode ? 'selected' : ''}`}
                  onClick={() => update({ irodoriTransport: mode as IrodoriTransport })}
                >
                  <span className="choice-title">{title}</span>
                  <span className="choice-sub">{sub}</span>
                </button>
              ))}
            </div>
          </div>

          <label className="toggle-row">
            <span>教官のトーン（警告・褒め）で話し方を自動調整</span>
            <input
              type="checkbox"
              checked={settings.instructorStyleEnabled}
              onChange={(e) => update({ instructorStyleEnabled: e.target.checked })}
            />
          </label>
          <label className="toggle-row">
            <span>接続エラー時はブラウザ標準音声へ自動フォールバック</span>
            <input
              type="checkbox"
              checked={settings.fallbackToBrowser}
              onChange={(e) => update({ fallbackToBrowser: e.target.checked })}
            />
          </label>

          <details className="irodori-guide">
            <summary>GitHub Pages / 外部ページからの接続コマンド例</summary>
            <div className="irodori-guide-body">
              <p className="section-hint">
                別ドメインからの接続を許可するため、<code>--allow-origin</code> を付けて起動してください。
              </p>

              <div className="irodori-cmd-block">
                <div className="irodori-label-row">
                  <span className="irodori-label">ローカルPC（Chrome / Edge 向け）</span>
                  <button
                    type="button"
                    className="btn-link-mini"
                    onClick={() => handleCopyCommand('local', launchCommands.localCommand)}
                  >
                    {copiedKey === 'local' ? <Check size={12} /> : <Copy size={12} />}
                    {copiedKey === 'local' ? 'コピー済' : 'コピー'}
                  </button>
                </div>
                <pre className="irodori-code">{launchCommands.localCommand}</pre>
              </div>

              <div className="irodori-cmd-block">
                <div className="irodori-label-row">
                  <span className="irodori-label">Colab / Google Cloud（HTTPS トンネル経由・Safari / スマホ対応）</span>
                  <button
                    type="button"
                    className="btn-link-mini"
                    onClick={() => handleCopyCommand('remote', launchCommands.remoteCommand)}
                  >
                    {copiedKey === 'remote' ? <Check size={12} /> : <Copy size={12} />}
                    {copiedKey === 'remote' ? 'コピー済' : 'コピー'}
                  </button>
                </div>
                <pre className="irodori-code">{launchCommands.remoteCommand}</pre>
              </div>
            </div>
          </details>
        </div>
      )}
    </div>
  );
};
