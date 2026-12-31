import {
  DEFAULT_TTS_SETTINGS,
  type TtsSettings,
} from '../types/sim';

export type SpeechRole = 'instructor' | 'navi';
export type SpeechTone = 'info' | 'warning' | 'good';

export interface SpeechRequest {
  text: string;
  role: SpeechRole;
  tone?: SpeechTone;
  rate?: number;
  pitch?: number;
  volume?: number;
  force?: boolean;
}

export interface IrodoriVoiceInfo {
  id: string;
  name: string;
  description?: string;
  voice_caption?: string;
  style_caption?: string;
  has_ref?: boolean;
}

export interface IrodoriServerCheckResult {
  ok: boolean;
  version?: string;
  state?: string;
  backend?: string;
  voices: IrodoriVoiceInfo[];
  error?: string;
}

interface CachedAudio {
  samples: Float32Array;
  sampleRate: number;
}

const TTS_STORAGE_KEY = 'real-drive-sim.tts-settings.v1';
const MAX_CACHE_ENTRIES = 64;
const MAX_PENDING_QUEUE = 3;
const WS_CONNECT_TIMEOUT_MS = 4000;
const REST_TIMEOUT_MS = 12000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizeIrodoriUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_TTS_SETTINGS.irodoriUrl;
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  return withScheme.replace(/\/+$/, '');
}

export function buildIrodoriWsUrl(baseUrl: string, token: string): string {
  const normalized = normalizeIrodoriUrl(baseUrl);
  const wsBase = normalized.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
  const cleanToken = token.trim();
  return cleanToken
    ? `${wsBase}/ws/speak?token=${encodeURIComponent(cleanToken)}`
    : `${wsBase}/ws/speak`;
}

export function buildIrodoriHeaders(token: string, jsonContent = false): Record<string, string> {
  const headers: Record<string, string> = {};
  if (jsonContent) {
    headers['Content-Type'] = 'application/json';
  }
  const cleanToken = token.trim();
  if (cleanToken) {
    headers.Authorization = `Bearer ${cleanToken}`;
  }
  return headers;
}

export function clampIrodoriSpeed(rate?: number): number {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return 1.0;
  return Math.max(0.5, Math.min(2.0, Number(rate.toFixed(2))));
}

export function resolveStyleCaption(
  role: SpeechRole,
  tone: SpeechTone | undefined,
  instructorStyleEnabled: boolean,
): string | undefined {
  if (role === 'navi') {
    return '明瞭で落ち着いたカーナビの案内口調';
  }
  if (!instructorStyleEnabled) return undefined;
  if (tone === 'warning') {
    return '少し緊迫感を持って、はっきり';
  }
  if (tone === 'good') {
    return '明るく、やさしく褒めるように';
  }
  return '落ち着いた教官のように、わかりやすく';
}

export function pcm16ToFloat32(buffer: ArrayBuffer): Float32Array {
  const usableBytes = buffer.byteLength - (buffer.byteLength % 2);
  const sampleCount = usableBytes / 2;
  const view = new DataView(buffer, 0, usableBytes);
  const out = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

export function concatFloat32Chunks(chunks: Float32Array[]): Float32Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const merged = new Float32Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.length;
  }
  return merged;
}

export function buildIrodoriLaunchCommands(origin: string): {
  localCommand: string;
  remoteCommand: string;
} {
  const safeOrigin = origin && /^https?:\/\//i.test(origin) ? origin : 'https://yofka.github.io';
  return {
    localCommand: `./irodori-server --host 127.0.0.1 --port 18889 --allow-origin ${safeOrigin}`,
    remoteCommand: `./irodori-server --host 0.0.0.0 --port 18889 --token YOUR_SECRET_TOKEN --allow-origin ${safeOrigin}`,
  };
}

export function loadTtsSettings(): TtsSettings {
  try {
    if (typeof localStorage === 'undefined') return { ...DEFAULT_TTS_SETTINGS };
    const raw = localStorage.getItem(TTS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_TTS_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<TtsSettings>;
    return {
      engine: parsed.engine === 'irodori' ? 'irodori' : 'browser',
      irodoriUrl:
        typeof parsed.irodoriUrl === 'string' && parsed.irodoriUrl.trim()
          ? parsed.irodoriUrl.trim()
          : DEFAULT_TTS_SETTINGS.irodoriUrl,
      irodoriToken: typeof parsed.irodoriToken === 'string' ? parsed.irodoriToken : '',
      irodoriTransport: parsed.irodoriTransport === 'rest' ? 'rest' : 'ws',
      instructorVoice: typeof parsed.instructorVoice === 'string' ? parsed.instructorVoice : '',
      naviVoice: typeof parsed.naviVoice === 'string' ? parsed.naviVoice : '',
      instructorStyleEnabled: parsed.instructorStyleEnabled ?? true,
      fallbackToBrowser: parsed.fallbackToBrowser ?? true,
    };
  } catch {
    return { ...DEFAULT_TTS_SETTINGS };
  }
}

export function saveTtsSettings(settings: TtsSettings): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(TTS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // ignore storage quota errors
  }
}

export async function fetchIrodoriServerStatus(
  rawUrl: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<IrodoriServerCheckResult> {
  const baseUrl = normalizeIrodoriUrl(rawUrl);
  const headers = buildIrodoriHeaders(token);
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), 6000);

  try {
    const [infoRes, statusRes, voicesRes] = await Promise.all([
      fetchImpl(`${baseUrl}/api/v1/info`, { headers, signal: controller.signal }),
      fetchImpl(`${baseUrl}/api/v1/status`, { headers, signal: controller.signal }),
      fetchImpl(`${baseUrl}/api/v1/voices`, { headers, signal: controller.signal }),
    ]);

    if (infoRes.status === 401 || statusRes.status === 401 || voicesRes.status === 401) {
      return {
        ok: false,
        voices: [],
        error: '認証エラー (401): API トークンを確認してください。',
      };
    }
    if (infoRes.status === 403 || statusRes.status === 403 || voicesRes.status === 403) {
      return {
        ok: false,
        voices: [],
        error: 'Origin 拒否 (403): irodori-server を --allow-origin 付きで起動してください。',
      };
    }
    if (!infoRes.ok || !statusRes.ok || !voicesRes.ok) {
      return {
        ok: false,
        voices: [],
        error: `サーバ応答エラー (info:${infoRes.status}, status:${statusRes.status}, voices:${voicesRes.status})`,
      };
    }

    const infoJson = (await infoRes.json()) as { version?: string };
    const statusJson = (await statusRes.json()) as {
      state?: string;
      engine?: { backend?: string } | null;
    };
    const voicesJson = (await voicesRes.json()) as { voices?: IrodoriVoiceInfo[] };

    return {
      ok: true,
      version: infoJson.version,
      state: statusJson.state,
      backend: statusJson.engine?.backend,
      voices: Array.isArray(voicesJson.voices) ? voicesJson.voices : [],
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isHttpsPage =
      typeof window !== 'undefined' && window.location?.protocol === 'https:';
    const isHttpNonLocal =
      baseUrl.startsWith('http://') &&
      !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(baseUrl);
    const hint =
      isHttpsPage && isHttpNonLocal
        ? '（HTTPS ページからは HTTP リモート URL に接続できません。HTTPS トンネル等を使ってください）'
        : '（起動確認・--allow-origin 設定・ブラウザのローカルネットワーク許可を確認してください）';
    return {
      ok: false,
      voices: [],
      error: `接続できませんでした: ${msg} ${hint}`,
    };
  } finally {
    globalThis.clearTimeout(timer);
  }
}

/**
 * Unified speech synthesis service for AI Instructor and Car Navigation.
 * Supports:
 * - Browser Web Speech API (default, zero setup)
 * - Irodori TTS Server via low-latency WebSocket streaming (/ws/speak)
 * - Irodori TTS Server via OpenAI-compatible REST (/v1/audio/speech)
 * - Automatic fallback to Web Speech API if Irodori is unreachable
 */
export class SpeechService {
  private settings: TtsSettings;
  private audioCtx: AudioContext | null = null;
  private activeSources = new Set<AudioBufferSourceNode>();
  private nextPlayTime = 0;

  private ws: WebSocket | null = null;
  private wsUrl = '';
  private activeAbort: AbortController | null = null;
  private voiceNameToId = new Map<string, string>();
  private voicesResolvedForUrl = '';

  private queue: SpeechRequest[] = [];
  private activeRole: SpeechRole | null = null;
  private processing = false;
  private runSeq = 0;
  private disposed = false;

  private audioCache = new Map<string, CachedAudio>();

  constructor(settings?: TtsSettings) {
    this.settings = settings ? { ...settings } : loadTtsSettings();
  }

  public updateSettings(next: TtsSettings): void {
    const urlChanged =
      normalizeIrodoriUrl(next.irodoriUrl) !== normalizeIrodoriUrl(this.settings.irodoriUrl) ||
      next.irodoriToken !== this.settings.irodoriToken;
    this.settings = { ...next };
    if (urlChanged) {
      this.closeWebSocket();
      this.voiceNameToId.clear();
      this.voicesResolvedForUrl = '';
    }
  }

  public setKnownVoices(voices: IrodoriVoiceInfo[]): void {
    this.voiceNameToId.clear();
    for (const v of voices) {
      if (v.name && v.id && !this.voiceNameToId.has(v.name)) {
        this.voiceNameToId.set(v.name, v.id);
      }
    }
    this.voicesResolvedForUrl = normalizeIrodoriUrl(this.settings.irodoriUrl);
  }

  public speak(req: SpeechRequest): void {
    if (this.disposed) return;
    const text = req.text.trim();
    if (!text) return;

    if (this.settings.engine === 'browser') {
      this.speakWithBrowser(req);
      return;
    }

    if (req.force) {
      this.cancelCurrentIrodoriPlayback();
      this.queue = [{ ...req, text }];
    } else {
      if (this.queue.length >= MAX_PENDING_QUEUE) {
        this.queue.shift();
      }
      this.queue.push({ ...req, text });
    }

    if (!this.processing) {
      void this.drainQueue();
    }
  }

  public stopRole(role: SpeechRole): void {
    this.queue = this.queue.filter((item) => item.role !== role);
    if (this.activeRole === role) {
      this.cancelCurrentIrodoriPlayback();
    }
    if (this.settings.engine === 'browser') {
      this.cancelBrowserSpeech();
    }
  }

  public stop(): void {
    this.runSeq++;
    this.queue = [];
    this.activeRole = null;
    this.cancelCurrentIrodoriPlayback();
    this.cancelBrowserSpeech();
  }

  public dispose(): void {
    this.disposed = true;
    this.stop();
    this.closeWebSocket();
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
  }

  private ensureAudioContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    if (!this.audioCtx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return null;
      this.audioCtx = new AudioCtx();
    }
    if (this.audioCtx.state === 'suspended') {
      void this.audioCtx.resume().catch(() => {});
    }
    return this.audioCtx;
  }

  private cancelCurrentIrodoriPlayback(): void {
    this.runSeq++;
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'cancel' }));
      } catch {
        // ignore
      }
    }
    for (const src of this.activeSources) {
      try {
        src.stop();
        src.disconnect();
      } catch {
        // ignore already stopped
      }
    }
    this.activeSources.clear();
    this.nextPlayTime = 0;
  }

  private cancelBrowserSpeech(): void {
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // ignore
      }
    }
  }

  private speakWithBrowser(req: SpeechRequest): void {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    try {
      if (req.force) {
        window.speechSynthesis.cancel();
      }
      const utter = new SpeechSynthesisUtterance(req.text);
      utter.lang = 'ja-JP';
      utter.rate = req.rate ?? (req.role === 'navi' ? 1.04 : 1.05);
      utter.pitch = req.pitch ?? (req.role === 'navi' ? 1.12 : 1.0);
      utter.volume = req.volume ?? (req.role === 'navi' ? 0.95 : 0.9);
      window.speechSynthesis.speak(utter);
    } catch {
      // Ignore Web Speech API restrictions before user gesture
    }
  }

  private async drainQueue(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      while (this.queue.length > 0 && !this.disposed) {
        const next = this.queue.shift()!;
        const currentRun = ++this.runSeq;
        this.activeRole = next.role;
        await this.playOneIrodori(next, currentRun);
        if (this.runSeq === currentRun) {
          this.activeRole = null;
        }
      }
    } finally {
      this.activeRole = null;
      this.processing = false;
      if (this.queue.length > 0 && !this.disposed) {
        void this.drainQueue();
      }
    }
  }

  private getVoiceSpec(role: SpeechRole): string {
    return (role === 'navi' ? this.settings.naviVoice : this.settings.instructorVoice).trim();
  }

  private buildCacheKey(
    req: SpeechRequest,
    voiceSpec: string,
    styleCaption: string | undefined,
    speed: number,
  ): string {
    return [
      normalizeIrodoriUrl(this.settings.irodoriUrl),
      req.role,
      voiceSpec,
      styleCaption ?? '',
      speed.toFixed(2),
      req.text,
    ].join('|');
  }

  private putCache(key: string, audio: CachedAudio): void {
    if (this.audioCache.has(key)) {
      this.audioCache.delete(key);
    } else if (this.audioCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.audioCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.audioCache.delete(oldestKey);
      }
    }
    this.audioCache.set(key, audio);
  }

  private async resolveVoiceIdForWs(voiceSpec: string): Promise<string | null | 'use-rest'> {
    if (!voiceSpec) return null;
    if (UUID_PATTERN.test(voiceSpec)) return voiceSpec;

    const cached = this.voiceNameToId.get(voiceSpec);
    if (cached) return cached;

    const baseUrl = normalizeIrodoriUrl(this.settings.irodoriUrl);
    if (this.voicesResolvedForUrl !== baseUrl) {
      try {
        const res = await fetch(`${baseUrl}/api/v1/voices`, {
          headers: buildIrodoriHeaders(this.settings.irodoriToken),
        });
        if (res.ok) {
          const json = (await res.json()) as { voices?: IrodoriVoiceInfo[] };
          if (Array.isArray(json.voices)) {
            this.setKnownVoices(json.voices);
          }
        }
      } catch {
        // ignore lookup failure, fallback below
      }
    }

    const resolved = this.voiceNameToId.get(voiceSpec);
    return resolved ?? 'use-rest';
  }

  private async playOneIrodori(req: SpeechRequest, runId: number): Promise<void> {
    const voiceSpec = this.getVoiceSpec(req.role);
    const styleCaption = resolveStyleCaption(
      req.role,
      req.tone,
      this.settings.instructorStyleEnabled,
    );
    const speed = clampIrodoriSpeed(req.rate ?? (req.role === 'navi' ? 1.04 : 1.05));
    const volume = req.volume ?? (req.role === 'navi' ? 0.95 : 0.9);
    const cacheKey = this.buildCacheKey(req, voiceSpec, styleCaption, speed);

    // 1. Play immediately from memory cache if already synthesized
    const cached = this.audioCache.get(cacheKey);
    if (cached) {
      this.audioCache.delete(cacheKey);
      this.audioCache.set(cacheKey, cached);
      await this.playFloat32Buffer(cached.samples, cached.sampleRate, volume, runId);
      return;
    }

    // 2. Try configured transport (WebSocket streaming by default, with REST fallback)
    let played = false;
    if (this.settings.irodoriTransport === 'ws' && typeof WebSocket !== 'undefined') {
      const wsVoice = await this.resolveVoiceIdForWs(voiceSpec);
      if (this.runSeq !== runId || this.disposed) return;

      if (wsVoice !== 'use-rest') {
        const wsResult = await this.speakViaWebSocket(
          req.text,
          wsVoice,
          styleCaption,
          speed,
          volume,
          cacheKey,
          runId,
        );
        if (wsResult === 'ok' || wsResult === 'cancelled') {
          played = true;
        }
      }
    }

    if (!played && this.runSeq === runId && !this.disposed) {
      const restResult = await this.speakViaRest(
        req.text,
        voiceSpec,
        styleCaption,
        speed,
        volume,
        cacheKey,
        runId,
      );
      if (restResult === 'ok' || restResult === 'cancelled') {
        played = true;
      }
    }

    // 3. Automatic fallback to browser Web Speech API
    if (!played && this.runSeq === runId && !this.disposed && this.settings.fallbackToBrowser) {
      this.speakWithBrowser(req);
    }
  }

  private schedulePcmChunk(
    ctx: AudioContext,
    samples: Float32Array,
    sampleRate: number,
    volume: number,
  ): AudioBufferSourceNode | null {
    if (samples.length === 0) return null;
    const buffer = ctx.createBuffer(1, samples.length, sampleRate);
    buffer.copyToChannel(new Float32Array(samples), 0);

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    const gain = ctx.createGain();
    gain.gain.value = volume;
    src.connect(gain);
    gain.connect(ctx.destination);

    const now = ctx.currentTime;
    const startAt = Math.max(now + 0.015, this.nextPlayTime);
    this.nextPlayTime = startAt + buffer.duration;

    this.activeSources.add(src);
    src.onended = () => {
      this.activeSources.delete(src);
      src.disconnect();
      gain.disconnect();
    };
    src.start(startAt);
    return src;
  }

  private async playFloat32Buffer(
    samples: Float32Array,
    sampleRate: number,
    volume: number,
    runId: number,
  ): Promise<void> {
    const ctx = this.ensureAudioContext();
    if (!ctx || this.runSeq !== runId || this.disposed) return;

    this.nextPlayTime = ctx.currentTime;
    const src = this.schedulePcmChunk(ctx, samples, sampleRate, volume);
    if (!src) return;

    await new Promise<void>((resolve) => {
      const origEnded = src.onended;
      src.onended = (ev) => {
        if (origEnded) origEnded.call(src, ev);
        resolve();
      };
    });
  }

  private closeWebSocket(): void {
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
      this.wsUrl = '';
    }
  }

  private ensureWebSocket(): Promise<WebSocket> {
    const url = buildIrodoriWsUrl(this.settings.irodoriUrl, this.settings.irodoriToken);
    if (this.ws && this.wsUrl === url && this.ws.readyState === WebSocket.OPEN) {
      return Promise.resolve(this.ws);
    }

    this.closeWebSocket();

    return new Promise<WebSocket>((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';

      const timer = globalThis.setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error('WebSocket connection timeout'));
      }, WS_CONNECT_TIMEOUT_MS);

      ws.onopen = () => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timer);
        this.ws = ws;
        this.wsUrl = url;
        resolve(ws);
      };

      ws.onerror = () => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timer);
        reject(new Error('WebSocket connection failed'));
      };

      ws.onclose = () => {
        if (this.ws === ws) {
          this.ws = null;
          this.wsUrl = '';
        }
        if (!settled) {
          settled = true;
          globalThis.clearTimeout(timer);
          reject(new Error('WebSocket closed before open'));
        }
      };
    });
  }

  private async speakViaWebSocket(
    text: string,
    voiceId: string | null,
    styleCaption: string | undefined,
    speed: number,
    volume: number,
    cacheKey: string,
    runId: number,
  ): Promise<'ok' | 'cancelled' | 'failed'> {
    let ws: WebSocket;
    try {
      ws = await this.ensureWebSocket();
    } catch {
      return 'failed';
    }

    if (this.runSeq !== runId || this.disposed) return 'cancelled';

    const ctx = this.ensureAudioContext();
    if (!ctx) return 'failed';

    this.nextPlayTime = ctx.currentTime;
    let sampleRate = 24000;
    let receivedAudio = false;
    const chunks: Float32Array[] = [];
    let lastSource: AudioBufferSourceNode | null = null;

    const payload: Record<string, unknown> = {
      text,
      speed,
    };
    if (voiceId) {
      payload.voice_id = voiceId;
    }
    if (styleCaption) {
      payload.style_caption = styleCaption;
    }

    const streamOutcome = await new Promise<'ok' | 'cancelled' | 'failed'>((resolve) => {
      let finished = false;
      const done = (status: 'ok' | 'cancelled' | 'failed') => {
        if (finished) return;
        finished = true;
        ws.removeEventListener('message', onMessage);
        ws.removeEventListener('error', onError);
        ws.removeEventListener('close', onClose);
        globalThis.clearTimeout(safetyTimer);
        resolve(status);
      };

      const safetyTimer = globalThis.setTimeout(() => {
        done(receivedAudio ? 'ok' : 'failed');
      }, 20000);

      const onError = () => done(receivedAudio ? 'ok' : 'failed');
      const onClose = () => done(receivedAudio ? 'ok' : 'failed');

      const onMessage = (event: MessageEvent) => {
        if (this.runSeq !== runId || this.disposed) {
          done('cancelled');
          return;
        }

        if (typeof event.data === 'string') {
          try {
            const msg = JSON.parse(event.data) as {
              type?: string;
              sample_rate?: number;
            };
            if (msg.type === 'accepted' && typeof msg.sample_rate === 'number') {
              sampleRate = msg.sample_rate;
            } else if (msg.type === 'done') {
              done('ok');
            } else if (msg.type === 'cancelled') {
              done('cancelled');
            } else if (msg.type === 'failed') {
              done(receivedAudio ? 'ok' : 'failed');
            }
          } catch {
            // ignore malformed JSON frame
          }
          return;
        }

        if (event.data instanceof ArrayBuffer) {
          const usableBytes = event.data.byteLength - (event.data.byteLength % 4);
          if (usableBytes <= 0) return;
          const samples = new Float32Array(event.data.slice(0, usableBytes));
          receivedAudio = true;
          chunks.push(samples);
          const src = this.schedulePcmChunk(ctx, samples, sampleRate, volume);
          if (src) lastSource = src;
        }
      };

      ws.addEventListener('message', onMessage);
      ws.addEventListener('error', onError);
      ws.addEventListener('close', onClose);

      try {
        ws.send(JSON.stringify(payload));
      } catch {
        done('failed');
      }
    });

    if (streamOutcome === 'ok' && chunks.length > 0) {
      this.putCache(cacheKey, {
        samples: concatFloat32Chunks(chunks),
        sampleRate,
      });
    }

    // Wait for scheduled audio tail to finish playing before advancing queue
    if (streamOutcome === 'ok' && lastSource && this.runSeq === runId) {
      const remainingMs = Math.max(0, (this.nextPlayTime - ctx.currentTime) * 1000);
      if (remainingMs > 10) {
        await new Promise<void>((resolve) => {
          const t = globalThis.setTimeout(resolve, remainingMs + 20);
          const node = lastSource!;
          const prevEnded = node.onended;
          node.onended = (ev) => {
            if (prevEnded) prevEnded.call(node, ev);
            globalThis.clearTimeout(t);
            resolve();
          };
        });
      }
    }

    return streamOutcome;
  }

  private async speakViaRest(
    text: string,
    voiceSpec: string,
    styleCaption: string | undefined,
    speed: number,
    volume: number,
    cacheKey: string,
    runId: number,
  ): Promise<'ok' | 'cancelled' | 'failed'> {
    const baseUrl = normalizeIrodoriUrl(this.settings.irodoriUrl);
    const controller = new AbortController();
    this.activeAbort = controller;
    const timer = globalThis.setTimeout(() => controller.abort(), REST_TIMEOUT_MS);

    try {
      const body: Record<string, unknown> = {
        model: 'irodori',
        input: text,
        response_format: 'pcm',
        speed,
      };
      if (voiceSpec) {
        body.voice = voiceSpec;
      }
      if (styleCaption) {
        body.instructions = styleCaption;
      }

      const res = await fetch(`${baseUrl}/v1/audio/speech`, {
        method: 'POST',
        headers: buildIrodoriHeaders(this.settings.irodoriToken, true),
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!res.ok) return 'failed';
      const pcmBuf = await res.arrayBuffer();
      if (this.runSeq !== runId || this.disposed) return 'cancelled';

      const srHeader = Number(res.headers.get('X-Sample-Rate'));
      const sampleRate = Number.isFinite(srHeader) && srHeader > 0 ? srHeader : 24000;
      const samples = pcm16ToFloat32(pcmBuf);
      if (samples.length === 0) return 'failed';

      this.putCache(cacheKey, { samples, sampleRate });
      await this.playFloat32Buffer(samples, sampleRate, volume, runId);
      return this.runSeq === runId ? 'ok' : 'cancelled';
    } catch {
      return this.runSeq !== runId ? 'cancelled' : 'failed';
    } finally {
      globalThis.clearTimeout(timer);
      if (this.activeAbort === controller) {
        this.activeAbort = null;
      }
    }
  }
}
