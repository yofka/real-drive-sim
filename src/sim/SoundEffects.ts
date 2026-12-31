/**
 * Lightweight Web Audio API sound synthesizer for realistic in-cabin audio feedback:
 * - Authentic Japanese blinker relay click-clack ("カチ / コッ") synced to blinker flash phase
 * - Dual-tone passenger car horn (400Hz + 500Hz) while horn key/button is held
 * Zero external audio files required; safely no-ops in headless/test environments.
 */
export class SoundEffects {
  private ctx: AudioContext | null = null;
  private prevBlinkOn = false;
  private prevBlinkerActive = false;
  private hornActive = false;
  private hornGain: GainNode | null = null;
  private hornOscA: OscillatorNode | null = null;
  private hornOscB: OscillatorNode | null = null;

  private ensureContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    if (!this.ctx) {
      try {
        this.ctx = new AudioCtx();
      } catch {
        return null;
      }
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  /**
   * Play a short authentic relay tick (on) or tock (off) synchronized with blinker state.
   */
  public updateBlinker(active: boolean, blinkOn: boolean): void {
    if (!active) {
      this.prevBlinkerActive = false;
      this.prevBlinkOn = false;
      return;
    }

    if (!this.prevBlinkerActive || blinkOn !== this.prevBlinkOn) {
      this.playBlinkerClick(blinkOn);
    }
    this.prevBlinkerActive = true;
    this.prevBlinkOn = blinkOn;
  }

  private playBlinkerClick(isOn: boolean): void {
    const ctx = this.ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    // Classic Japanese relay "カチ" (high) / "コッ" (low)
    osc.frequency.setValueAtTime(isOn ? 1120 : 820, now);
    osc.frequency.exponentialRampToValueAtTime(isOn ? 520 : 380, now + 0.028);

    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(0.14, now + 0.003);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.036);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.042);
  }

  /**
   * Play a realistic dual-tone passenger car horn while pressed.
   */
  public updateHorn(pressed: boolean): void {
    if (pressed === this.hornActive) return;
    this.hornActive = pressed;

    if (pressed) {
      const ctx = this.ensureContext();
      if (!ctx) return;
      const now = ctx.currentTime;

      const oscA = ctx.createOscillator();
      const oscB = ctx.createOscillator();
      const filter = ctx.createBiquadFilter();
      const gain = ctx.createGain();

      // Classic dual-tone Japanese car horn (approx. G#4 + B4 / 400Hz + 500Hz)
      oscA.type = 'sawtooth';
      oscB.type = 'sawtooth';
      oscA.frequency.setValueAtTime(400, now);
      oscB.frequency.setValueAtTime(500, now);

      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(1450, now);
      filter.Q.setValueAtTime(1.2, now);

      gain.gain.setValueAtTime(0.001, now);
      gain.gain.linearRampToValueAtTime(0.12, now + 0.02);

      oscA.connect(filter);
      oscB.connect(filter);
      filter.connect(gain);
      gain.connect(ctx.destination);

      oscA.start(now);
      oscB.start(now);

      this.hornOscA = oscA;
      this.hornOscB = oscB;
      this.hornGain = gain;
    } else {
      this.stopHorn();
    }
  }

  private stopHorn(): void {
    if (!this.ctx || !this.hornGain || !this.hornOscA || !this.hornOscB) {
      this.hornOscA = null;
      this.hornOscB = null;
      this.hornGain = null;
      return;
    }
    const now = this.ctx.currentTime;
    try {
      this.hornGain.gain.cancelScheduledValues(now);
      this.hornGain.gain.setValueAtTime(Math.max(0.001, this.hornGain.gain.value), now);
      this.hornGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.045);
      this.hornOscA.stop(now + 0.055);
      this.hornOscB.stop(now + 0.055);
    } catch {
      // ignore already-stopped oscillators
    }
    this.hornOscA = null;
    this.hornOscB = null;
    this.hornGain = null;
  }

  /**
   * Playful stress-relief bonk/boing sound when bumping into objects in invincible Free Run mode.
   */
  public playBonk(intensity = 0.7): void {
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    const clamped = Math.max(0.25, Math.min(1, intensity));
    osc.frequency.setValueAtTime(190 + clamped * 110, now);
    osc.frequency.exponentialRampToValueAtTime(520 + clamped * 140, now + 0.08);
    osc.frequency.exponentialRampToValueAtTime(120, now + 0.2);

    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(0.16 * clamped, now + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.24);
  }

  /**
   * Crisp springy hop sound when jumping in Free Run mode.
   */
  public playJump(): void {
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(220, now);
    osc.frequency.exponentialRampToValueAtTime(660, now + 0.16);

    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(0.12, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.19);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.21);
  }

  public dispose(): void {
    this.stopHorn();
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }
}
