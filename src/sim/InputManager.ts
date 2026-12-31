import {
  DEFAULT_WHEEL_CALIBRATION,
  type ControlInputState,
  type WheelCalibration,
} from '../types/sim';

const CALIBRATION_STORAGE_KEY = 'real_drive_sim_wheel_calibration_v1';

export const WHEEL_PRESETS: Record<string, WheelCalibration> = {
  logitech_g29: {
    ...DEFAULT_WHEEL_CALIBRATION,
    presetName: 'Logicool G29 / G923（標準・反転ペダル）',
    steerAxis: 0,
    steerInvert: false,
    steerMaxDegrees: 900,
    throttleAxis: 2,
    throttleInvert: true,
    throttleRest: 1.0,
    throttleFull: -1.0,
    brakeAxis: 5,
    brakeInvert: true,
    brakeRest: 1.0,
    brakeFull: -1.0,
    combinedPedals: false,
    buttonLeftBlinker: 5,
    buttonRightBlinker: 4,
  },
  thrustmaster_t300: {
    ...DEFAULT_WHEEL_CALIBRATION,
    presetName: 'Thrustmaster T150 / T248 / T300',
    steerAxis: 0,
    steerInvert: false,
    steerMaxDegrees: 900,
    throttleAxis: 1,
    throttleInvert: true,
    throttleRest: 1.0,
    throttleFull: -1.0,
    brakeAxis: 2,
    brakeInvert: true,
    brakeRest: 1.0,
    brakeFull: -1.0,
    combinedPedals: false,
    buttonLeftBlinker: 0,
    buttonRightBlinker: 1,
  },
  combined_axis: {
    ...DEFAULT_WHEEL_CALIBRATION,
    presetName: '結合ペダル軸（HORI / 一部ハンコン）',
    steerAxis: 0,
    steerInvert: false,
    steerMaxDegrees: 270,
    throttleAxis: 1,
    throttleInvert: true,
    throttleRest: 0,
    throttleFull: -1.0,
    brakeAxis: 1,
    brakeInvert: false,
    brakeRest: 0,
    brakeFull: 1.0,
    combinedPedals: true,
    buttonLeftBlinker: 4,
    buttonRightBlinker: 5,
  },
  standard_gamepad: {
    ...DEFAULT_WHEEL_CALIBRATION,
    presetName: '汎用ゲームパッド（Xbox / DualSense）',
    steerAxis: 0,
    steerInvert: false,
    steerDeadzone: 0.08,
    steerSensitivity: 0.85,
    steerMaxDegrees: 360,
    throttleAxis: 5,
    throttleInvert: false,
    throttleRest: -1.0,
    throttleFull: 1.0,
    brakeAxis: 2,
    brakeInvert: false,
    brakeRest: -1.0,
    brakeFull: 1.0,
    combinedPedals: false,
    buttonLeftBlinker: 4,
    buttonRightBlinker: 5,
  },
};

export function loadWheelCalibration(): WheelCalibration {
  try {
    const raw = localStorage.getItem(CALIBRATION_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_WHEEL_CALIBRATION };
    return { ...DEFAULT_WHEEL_CALIBRATION, ...(JSON.parse(raw) as Partial<WheelCalibration>) };
  } catch {
    return { ...DEFAULT_WHEEL_CALIBRATION };
  }
}

export function saveWheelCalibration(cal: WheelCalibration): void {
  try {
    localStorage.setItem(CALIBRATION_STORAGE_KEY, JSON.stringify(cal));
  } catch {
    // Ignore storage error
  }
}

export type InputAction =
  | 'leftBlinker'
  | 'rightBlinker'
  | 'cancelBlinker'
  | 'hazard'
  | 'shiftToggle'
  | 'shiftP'
  | 'shiftR'
  | 'shiftN'
  | 'shiftD'
  | 'shiftUp'
  | 'shiftDown'
  | 'cameraToggle'
  | 'toggleSpatialGuide'
  | 'parkingBrake'
  | 'headlights'
  | 'wipers'
  | 'seatbelt'
  | 'engine'
  | 'zoomIn'
  | 'zoomOut'
  | 'mirrorGlanceLeft'
  | 'peekSignal'
  | 'jump'
  | 'toggleHelp';

export function normalizePedalAxis(raw: number, rest: number, full: number): number {
  const span = full - rest;
  if (Math.abs(span) < 0.05) return 0;
  const v = (raw - rest) / span;
  return Math.max(0, Math.min(1, v));
}

export class InputManager {
  private calibration: WheelCalibration;
  private keys = new Set<string>();
  // Physical key codes currently producing the "strong accel" (\\) and "full throttle" (]) pedals.
  // Detected by the produced character so both JIS (\\ = IntlRo next to the up arrow, ] = Backslash code)
  // and US layouts (\\ = Backslash, ] = BracketRight) work.
  private strongAccelCodes = new Set<string>();
  private fullAccelCodes = new Set<string>();
  private prevWheelButtons = new Map<number, boolean>();
  private smoothKbSteer = 0;
  private kbSteerHoldSec = 0;
  private trackpadSteer = 0;
  private trackpadDragging = false;
  private trackpadActive = false;
  private smoothKbThrottle = 0;
  private smoothKbBrake = 0;
  private onAction: (action: InputAction) => void;
  private keyDownHandler: (e: KeyboardEvent) => void;
  private keyUpHandler: (e: KeyboardEvent) => void;
  private wheelHandler: (e: WheelEvent) => void;
  private wheelTarget: HTMLElement | null = null;

  constructor(calibration: WheelCalibration, onAction: (action: InputAction) => void) {
    this.calibration = { ...calibration };
    this.onAction = onAction;

    this.keyDownHandler = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      const code = e.code;
      const wasDown = this.keys.has(code);
      this.keys.add(code);

      // Pedal keys: "\\" = deep accelerator (hill climbing), "]" = flat-out (べた踏み)
      if (e.key === ']') {
        this.fullAccelCodes.add(code);
        e.preventDefault();
        return;
      }
      if (e.key === '\\' || e.key === '¥' || code === 'IntlRo' || code === 'IntlYen') {
        this.strongAccelCodes.add(code);
        e.preventDefault();
        return;
      }

      if (wasDown) return;
      if (e.key === '?') {
        e.preventDefault();
        this.onAction('toggleHelp');
        return;
      }
      if (e.key === '/' && !e.shiftKey) {
        e.preventDefault();
        this.onAction('peekSignal');
        return;
      }
      // Cockpit viewpoint zoom: Shift+"-" = zoom in (closer), Shift+"+" = zoom out (pull back)
      // JIS: "+" is Shift+";" (Semicolon) / US: "+" is Shift+"=" (Equal); numpad +/- also work
      if (code === 'NumpadAdd' || e.key === '+' || (e.shiftKey && (code === 'Semicolon' || code === 'Equal'))) {
        e.preventDefault();
        this.onAction('zoomOut');
        return;
      }
      if (code === 'NumpadSubtract' || (e.shiftKey && code === 'Minus')) {
        e.preventDefault();
        this.onAction('zoomIn');
        return;
      }
      if (code === 'KeyM') {
        this.onAction('mirrorGlanceLeft');
        return;
      }
      // Blinkers (Q/E or ,/. + H hazard + O cancel)
      if (code === 'KeyQ' || code === 'Comma') this.onAction('leftBlinker');
      else if (code === 'KeyE' || code === 'Period') this.onAction('rightBlinker');
      else if (code === 'KeyO') this.onAction('cancelBlinker');
      else if (code === 'KeyH') this.onAction('hazard');
      // Direct AT gears (1:P, 2:R, 3:N, 4:D) + G cycle (numpad also supported)
      else if (code === 'Digit1' || code === 'Numpad1') this.onAction('shiftP');
      else if (code === 'Digit2' || code === 'Numpad2') this.onAction('shiftR');
      else if (code === 'Digit3' || code === 'Numpad3') this.onAction('shiftN');
      else if (code === 'Digit4' || code === 'Numpad4') this.onAction('shiftD');
      else if (code === 'KeyG') this.onAction('shiftToggle');
      // Center trackpad steering instantly
      else if (code === 'KeyX') {
        this.trackpadSteer = 0;
        this.trackpadActive = false;
        this.smoothKbSteer = 0;
      }
      // Vehicle controls
      else if (code === 'KeyV') this.onAction('cameraToggle');
      else if (code === 'KeyT') this.onAction('toggleSpatialGuide');
      else if (code === 'KeyP') this.onAction('parkingBrake');
      else if (code === 'KeyL') this.onAction('headlights');
      else if (code === 'KeyR') this.onAction('wipers');
      else if (code === 'KeyB') this.onAction('seatbelt');
      else if (code === 'KeyI') this.onAction('engine');
      else if (code === 'KeyJ') this.onAction('jump');
    };

    this.keyUpHandler = (e: KeyboardEvent) => {
      this.keys.delete(e.code);
      this.strongAccelCodes.delete(e.code);
      this.fullAccelCodes.delete(e.code);
    };

    // Two-finger horizontal trackpad swipe for smooth fine steering
    this.wheelHandler = (e: WheelEvent) => {
      // Only capture horizontal trackpad swipes over the 3D driving surface
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY) * 0.4 && Math.abs(e.deltaX) > 0.5) {
        e.preventDefault();
        const fineScale = e.shiftKey ? 0.0009 : 0.0022;
        // Swipe right -> steer right (two-finger swipes report deltaX < 0 when fingers move right)
        this.nudgeTrackpadSteer(-e.deltaX * fineScale);
      }
    };
  }

  attach(wheelTarget?: HTMLElement): void {
    window.addEventListener('keydown', this.keyDownHandler);
    window.addEventListener('keyup', this.keyUpHandler);
    if (wheelTarget) {
      this.wheelTarget = wheelTarget;
      wheelTarget.addEventListener('wheel', this.wheelHandler, { passive: false });
    }
  }

  detach(): void {
    window.removeEventListener('keydown', this.keyDownHandler);
    window.removeEventListener('keyup', this.keyUpHandler);
    if (this.wheelTarget) {
      this.wheelTarget.removeEventListener('wheel', this.wheelHandler);
      this.wheelTarget = null;
    }
    this.keys.clear();
    this.strongAccelCodes.clear();
    this.fullAccelCodes.clear();
  }

  setCalibration(calibration: WheelCalibration): void {
    this.calibration = { ...calibration };
  }

  /**
   * Set exact analog steering value (-1..+1) from HUD steering slider or trackpad drag.
   */
  setTrackpadSteer(value: number, dragging = false): void {
    this.trackpadSteer = Math.max(-1, Math.min(1, value));
    this.trackpadDragging = dragging;
    this.trackpadActive = true;
  }

  nudgeTrackpadSteer(delta: number): void {
    this.trackpadSteer = Math.max(-1, Math.min(1, this.trackpadSteer + delta));
    this.trackpadActive = true;
  }

  centerTrackpadSteer(): void {
    this.trackpadSteer = 0;
    this.trackpadDragging = false;
    this.trackpadActive = false;
    this.smoothKbSteer = 0;
  }

  private getActiveGamepad(): Gamepad | null {
    if (typeof navigator === 'undefined' || !navigator.getGamepads) return null;
    const pads = navigator.getGamepads();
    for (const pad of pads) {
      if (pad && pad.connected) return pad;
    }
    return null;
  }

  poll(dt: number, vehicleSpeedMs = 0): ControlInputState {
    const pad = this.getActiveGamepad();

    // Keyboard steering / pedals
    const kbLeft = this.keys.has('KeyA') || this.keys.has('ArrowLeft');
    const kbRight = this.keys.has('KeyD') || this.keys.has('ArrowRight');
    const kbFull = this.fullAccelCodes.size > 0;
    const kbStrong = this.strongAccelCodes.size > 0;
    const kbAccel = this.keys.has('KeyW') || this.keys.has('ArrowUp') || kbStrong || kbFull;
    const kbBrake = this.keys.has('KeyS') || this.keys.has('ArrowDown') || this.keys.has('Space');
    const kbFine = this.keys.has('ShiftLeft') || this.keys.has('ShiftRight');
    const kbLookLeft = this.keys.has('KeyZ');
    const kbLookRight = this.keys.has('KeyC');
    const kbHorn = this.keys.has('KeyF');

    const kbDir = (kbRight ? 1 : 0) - (kbLeft ? 1 : 0);
    if (kbDir !== 0) {
      // Progressive precision steering: slow initial movement for micro lane adjustments,
      // ramping smoothly for full 90-degree turns; Shift holds ultra-fine 35% speed!
      this.kbSteerHoldSec = Math.min(1.2, this.kbSteerHoldSec + dt);
      const baseRate = kbFine ? 0.34 : 0.78 + this.kbSteerHoldSec * 1.45;
      if (this.trackpadActive) {
        this.smoothKbSteer = this.trackpadSteer;
        this.trackpadActive = false;
        this.trackpadSteer = 0;
      }
      this.smoothKbSteer = Math.max(-1, Math.min(1, this.smoothKbSteer + kbDir * baseRate * dt));
    } else {
      this.kbSteerHoldSec = 0;
      // Smooth self-centering return when keyboard steer released
      const returnRate = kbFine ? 1.8 : 4.2;
      this.smoothKbSteer += (0 - this.smoothKbSteer) * Math.min(1, dt * returnRate);
      if (Math.abs(this.smoothKbSteer) < 0.004) this.smoothKbSteer = 0;
    }

    // Trackpad steering gentle realistic caster self-centering when moving & not dragging
    if (this.trackpadActive && !this.trackpadDragging) {
      const speedAbs = Math.abs(vehicleSpeedMs);
      if (speedAbs > 1.2) {
        const casterDecay = Math.min(0.65, speedAbs * 0.055);
        this.trackpadSteer += (0 - this.trackpadSteer) * Math.min(1, dt * casterDecay);
        if (Math.abs(this.trackpadSteer) < 0.005) this.trackpadSteer = 0;
      }
    }

    // Progressive gentle throttle/brake (Shift+W = slow crawl for narrow streets & parking)
    const targetKbThrottle = kbFull ? 1.0 : kbStrong ? 0.88 : kbAccel ? (kbFine ? 0.28 : 0.65) : 0;
    this.smoothKbThrottle += (targetKbThrottle - this.smoothKbThrottle) * Math.min(1, dt * 5.2);
    const targetKbBrake = kbBrake ? (kbFine ? 0.42 : 0.85) : 0;
    this.smoothKbBrake += (targetKbBrake - this.smoothKbBrake) * Math.min(1, dt * 8.5);

    let lookOffset = (kbLookRight ? 1 : 0) - (kbLookLeft ? 1 : 0);
    let horn = kbHorn;

    if (pad) {
      const cal = this.calibration;
      // Handle rising-edge button actions
      const triggerIfPressed = (btnIdx: number, action: InputAction) => {
        if (btnIdx < 0 || btnIdx >= pad.buttons.length) return;
        const pressed = Boolean(pad.buttons[btnIdx]?.pressed);
        const prev = this.prevWheelButtons.get(btnIdx) ?? false;
        this.prevWheelButtons.set(btnIdx, pressed);
        if (pressed && !prev) this.onAction(action);
      };

      triggerIfPressed(cal.buttonLeftBlinker, 'leftBlinker');
      triggerIfPressed(cal.buttonRightBlinker, 'rightBlinker');
      triggerIfPressed(cal.buttonHazard, 'hazard');
      triggerIfPressed(cal.buttonShiftToggle, 'shiftToggle');
      triggerIfPressed(cal.buttonCameraToggle, 'cameraToggle');
      triggerIfPressed(cal.buttonParkingBrake, 'parkingBrake');
      triggerIfPressed(cal.buttonHeadlights, 'headlights');

      if (cal.buttonLookLeft >= 0 && pad.buttons[cal.buttonLookLeft]?.pressed) lookOffset = -1;
      if (cal.buttonLookRight >= 0 && pad.buttons[cal.buttonLookRight]?.pressed) lookOffset = 1;
      if (cal.buttonHorn >= 0 && pad.buttons[cal.buttonHorn]?.pressed) horn = true;

      // Read steering axis
      const rawSteer = pad.axes[cal.steerAxis] ?? 0;
      let steer = cal.steerInvert ? -rawSteer : rawSteer;
      if (Math.abs(steer) < cal.steerDeadzone) {
        steer = 0;
      } else {
        const sign = Math.sign(steer);
        const mag = (Math.abs(steer) - cal.steerDeadzone) / (1 - cal.steerDeadzone);
        steer = sign * Math.min(1, mag * cal.steerSensitivity);
      }

      // Read throttle & brake axes (support both separate and combined pedals + analog triggers)
      let throttle = 0;
      let brake = 0;
      if (cal.combinedPedals) {
        const raw = pad.axes[cal.throttleAxis] ?? 0;
        throttle = normalizePedalAxis(raw, cal.throttleRest, cal.throttleFull);
        brake = normalizePedalAxis(raw, cal.brakeRest, cal.brakeFull);
      } else {
        const rawT = pad.axes[cal.throttleAxis];
        const rawB = pad.axes[cal.brakeAxis];
        if (rawT !== undefined) {
          throttle = normalizePedalAxis(rawT, cal.throttleRest, cal.throttleFull);
        } else if (pad.buttons[7]) {
          throttle = pad.buttons[7].value;
        }
        if (rawB !== undefined) {
          brake = normalizePedalAxis(rawB, cal.brakeRest, cal.brakeFull);
        } else if (pad.buttons[6]) {
          brake = pad.buttons[6].value;
        }
      }

      // Allow keyboard/trackpad override while wheel is plugged in
      const kbActive = kbLeft || kbRight || kbAccel || kbBrake || this.trackpadActive;
      if (!kbActive) {
        return {
          steer,
          throttle,
          brake,
          lookOffset,
          horn,
          source: 'wheel',
          connectedWheelName: pad.id,
        };
      }
    }

    const finalSteer = this.trackpadActive ? this.trackpadSteer : this.smoothKbSteer;

    return {
      steer: finalSteer,
      throttle: this.smoothKbThrottle,
      brake: this.smoothKbBrake,
      lookOffset,
      horn,
      source: 'keyboard',
      connectedWheelName: pad ? pad.id : null,
    };
  }
}

