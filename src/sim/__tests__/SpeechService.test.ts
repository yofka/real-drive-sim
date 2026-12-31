import { describe, expect, it, vi } from 'vitest';
import { buildPresetCommuteRoute } from '../../services/presetRoutes';
import { AIInstructor } from '../AIInstructor';
import { CarNavVoice } from '../CarNavVoice';
import {
  SpeechService,
  buildIrodoriHeaders,
  buildIrodoriLaunchCommands,
  buildIrodoriWsUrl,
  clampIrodoriSpeed,
  concatFloat32Chunks,
  fetchIrodoriServerStatus,
  normalizeIrodoriUrl,
  pcm16ToFloat32,
  resolveStyleCaption,
} from '../SpeechService';

describe('SpeechService helpers', () => {
  it('normalizes Irodori server URLs and derives WebSocket URLs', () => {
    expect(normalizeIrodoriUrl('  127.0.0.1:18889/  ')).toBe('http://127.0.0.1:18889');
    expect(normalizeIrodoriUrl('https://demo.trycloudflare.com///')).toBe(
      'https://demo.trycloudflare.com',
    );
    expect(buildIrodoriWsUrl('http://127.0.0.1:18889/', '')).toBe('ws://127.0.0.1:18889/ws/speak');
    expect(buildIrodoriWsUrl('https://demo.trycloudflare.com', 'my+secret/token')).toBe(
      'wss://demo.trycloudflare.com/ws/speak?token=my%2Bsecret%2Ftoken',
    );
  });

  it('builds auth headers and clamps speed into Irodori range', () => {
    expect(buildIrodoriHeaders('')).toEqual({});
    expect(buildIrodoriHeaders('tok-123', true)).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer tok-123',
    });
    expect(clampIrodoriSpeed(0.2)).toBe(0.5);
    expect(clampIrodoriSpeed(3.0)).toBe(2.0);
    expect(clampIrodoriSpeed(1.05)).toBe(1.05);
  });

  it('resolves style captions per role and tone', () => {
    expect(resolveStyleCaption('instructor', 'warning', true)).toContain('緊迫');
    expect(resolveStyleCaption('instructor', 'good', true)).toContain('明るく');
    expect(resolveStyleCaption('instructor', 'info', true)).toContain('落ち着いた');
    expect(resolveStyleCaption('instructor', 'warning', false)).toBeUndefined();
    expect(resolveStyleCaption('navi', undefined, false)).toContain('カーナビ');
  });

  it('converts 16-bit little-endian PCM to Float32 and merges chunks', () => {
    const buf = new ArrayBuffer(7); // 3 samples + 1 trailing stray byte
    const view = new DataView(buf);
    view.setInt16(0, 0, true);
    view.setInt16(2, 16384, true);
    view.setInt16(4, -32768, true);

    const f32 = pcm16ToFloat32(buf);
    expect(f32.length).toBe(3);
    expect(f32[0]).toBeCloseTo(0, 5);
    expect(f32[1]).toBeCloseTo(0.5, 5);
    expect(f32[2]).toBeCloseTo(-1.0, 5);

    const merged = concatFloat32Chunks([new Float32Array([0.1, 0.2]), new Float32Array([0.3])]);
    expect(Array.from(merged).map((v) => Number(v.toFixed(2)))).toEqual([0.1, 0.2, 0.3]);
  });

  it('generates --allow-origin launch commands for GitHub Pages and custom origins', () => {
    const cmds = buildIrodoriLaunchCommands('https://yofka.github.io');
    expect(cmds.localCommand).toContain('--allow-origin https://yofka.github.io');
    expect(cmds.remoteCommand).toContain('--token');
    expect(cmds.remoteCommand).toContain('--allow-origin https://yofka.github.io');
  });
});

describe('fetchIrodoriServerStatus', () => {
  it('parses info, status, and voices from a healthy server', async () => {
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/v1/info')) {
        return new Response(JSON.stringify({ version: '0.1.0' }), { status: 200 });
      }
      if (url.endsWith('/api/v1/status')) {
        return new Response(
          JSON.stringify({ state: 'ready', engine: { backend: 'cuda' } }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          voices: [
            { id: '11111111-1111-1111-1111-111111111111', name: '教官' },
            { id: '22222222-2222-2222-2222-222222222222', name: 'ナビ' },
          ],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const result = await fetchIrodoriServerStatus('http://127.0.0.1:18889', 'abc', mockFetch);
    expect(result.ok).toBe(true);
    expect(result.version).toBe('0.1.0');
    expect(result.state).toBe('ready');
    expect(result.backend).toBe('cuda');
    expect(result.voices).toHaveLength(2);
  });

  it('reports 401 and 403 errors with actionable messages', async () => {
    const mock401 = vi.fn(async () => new Response('', { status: 401 })) as unknown as typeof fetch;
    const res401 = await fetchIrodoriServerStatus('http://127.0.0.1:18889', 'bad', mock401);
    expect(res401.ok).toBe(false);
    expect(res401.error).toContain('401');

    const mock403 = vi.fn(async () => new Response('', { status: 403 })) as unknown as typeof fetch;
    const res403 = await fetchIrodoriServerStatus('http://127.0.0.1:18889', '', mock403);
    expect(res403.ok).toBe(false);
    expect(res403.error).toContain('--allow-origin');
  });
});

describe('AIInstructor and CarNavVoice integration with SpeechService', () => {
  it('routes instructor and car navigation utterances with distinct roles', () => {
    const speech = new SpeechService();
    const speakSpy = vi.spyOn(speech, 'speak').mockImplementation(() => {});
    const stopRoleSpy = vi.spyOn(speech, 'stopRole').mockImplementation(() => {});

    const messages: string[] = [];
    const instructor = new AIInstructor('assist', true, 1.05, (m) => messages.push(m.text), speech);
    instructor.speak('一時停止です。', 'warning', true);

    expect(messages).toEqual(['一時停止です。']);
    expect(speakSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        text: '一時停止です。',
        role: 'instructor',
        tone: 'warning',
        force: true,
      }),
    );

    instructor.setVoiceEnabled(false);
    expect(stopRoleSpy).toHaveBeenCalledWith('instructor');

    const route = buildPresetCommuteRoute();
    const nav = new CarNavVoice(route, 0, route.totalLengthMeters, true, undefined, speech);
    nav.announceStart();
    expect(speakSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        role: 'navi',
        force: false,
      }),
    );

    nav.setEnabled(false);
    expect(stopRoleSpy).toHaveBeenCalledWith('navi');
    speech.dispose();
  });
});
