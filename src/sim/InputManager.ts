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
  | 'hazard'
  | 'shiftToggle'
  | 'cameraToggle'
  | 'parkingBrake'
  | 'headlights'
  | 'wipers'
  | 'seatbelt'
  | 'engine';

export function normalizePedalAxis(raw: number, rest: number, full: number): number {
  const span = full - rest;
  if (Math.abs(span) < 0.05) return 0;
  const v = (raw - rest) / span;
  return Math.max(0, Math.min(1, v));
}

export class InputManager {
  private calibration: WheelCalibration;
  private keys = new Set<string>();
  private prevWheelButtons = new Map<number, boolean>();
  private smoothKbSteer = 0;
  private smoothKbThrottle = 0;
  private smoothKbBrake = 0;
  private onAction: (action: InputAction) => void;
  private keyDownHandler: (e: KeyboardEvent) => void;
  private keyUpHandler: (e: KeyboardEvent) => void;

  constructor(calibration: WheelCalibration, onAction: (action: InputAction) => void) {
    this.calibration = { ...calibration };
    this.onAction = onAction;

    this.keyDownHandler = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      const code = e.code;
      const wasDown = this.keys.has(code);
      this.keys.add(code);

      if (wasDown) return;
      if (code === 'KeyQ') this.onAction('leftBlinker');
      else if (code === 'KeyE') this.onAction('rightBlinker');
      else if (code === 'KeyH') this.onAction('hazard');
      else if (code === 'KeyG') this.onAction('shiftToggle');
      else if (code === 'KeyV') this.onAction('cameraToggle');
      else if (code === 'KeyP') this.onAction('parkingBrake');
      else if (code === 'KeyL') this.onAction('headlights');
      else if (code === 'KeyR') this.onAction('wipers');
      else if (code === 'KeyB') this.onAction('seatbelt');
      else if (code === 'KeyI') this.onAction('engine');
    };

    this.keyUpHandler = (e: KeyboardEvent) => {
      this.keys.delete(e.code);
    };
  }

  attach(): void {
    window.addEventListener('keydown', this.keyDownHandler);
    window.addEventListener('keyup', this.keyUpHandler);
  }

  detach(): void {
    window.removeEventListener('keydown', this.keyDownHandler);
    window.removeEventListener('keyup', this.keyUpHandler);
    this.keys.clear();
  }

  setCalibration(calibration: WheelCalibration): void {
    this.calibration = { ...calibration };
  }

  private getActiveGamepad(): Gamepad | null {
    if (typeof navigator === 'undefined' || !navigator.getGamepads) return null;
    const pads = navigator.getGamepads();
    for (const pad of pads) {
      if (pad && pad.connected) return pad;
    }
    return null;
  }

  poll(dt: number): ControlInputState {
    const pad = this.getActiveGamepad();

    // Keyboard steering / pedals
    const kbLeft = this.keys.has('KeyA') || this.keys.has('ArrowLeft');
    const kbRight = this.keys.has('KeyD') || this.keys.has('ArrowRight');
    const kbAccel = this.keys.has('KeyW') || this.keys.has('ArrowUp');
    const kbBrake = this.keys.has('KeyS') || this.keys.has('ArrowDown') || this.keys.has('Space');
    const kbLookLeft = this.keys.has('KeyZ');
    const kbLookRight = this.keys.has('KeyC');
    const kbHorn = this.keys.has('KeyF');

    const targetKbSteer = (kbRight ? 1 : 0) - (kbLeft ? 1 : 0);
    const steerRate = targetKbSteer !== 0 ? 3.2 : 5.2;
    this.smoothKbSteer += (targetKbSteer - this.smoothKbSteer) * Math.min(1, dt * steerRate);
    if (Math.abs(this.smoothKbSteer) < 0.005 && targetKbSteer === 0) this.smoothKbSteer = 0;

    const targetKbThrottle = kbAccel ? 0.65 : 0;
    this.smoothKbThrottle += (targetKbThrottle - this.smoothKbThrottle) * Math.min(1, dt * 6);
    const targetKbBrake = kbBrake ? 0.85 : 0;
    this.smoothKbBrake += (targetKbBrake - this.smoothKbBrake) * Math.min(1, dt * 9);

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

      // Allow keyboard override while wheel is plugged in (convenient for testing)
      const kbActive = kbLeft || kbRight || kbAccel || kbBrake;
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

    return {
      steer: this.smoothKbSteer,
      throttle: this.smoothKbThrottle,
      brake: this.smoothKbBrake,
      lookOffset,
      horn,
      source: 'keyboard',
      connectedWheelName: pad ? pad.id : null,
    };
  }
}
