import * as THREE from 'three';
import { CarInput } from './PorschePhysics';

export type ControllerType = 'keyboard' | 'thrustmaster_458';

export interface ControllerOptionMeta {
  type: ControllerType;
  name: string;
  shortLabel: string;
  subtitle: string;
}

export const CONTROLLER_OPTIONS: readonly ControllerOptionMeta[] = [
  {
    type: 'keyboard',
    name: 'Keyboard',
    shortLabel: 'Keyboard',
    subtitle: 'W/A/S/D or Arrows • Space Drift',
  },
  {
    type: 'thrustmaster_458',
    name: 'Thrustmaster Ferrari 458 Italia',
    shortLabel: '458 Wheel',
    subtitle: 'Xbox 360 / PC • 270° Wheel & Pedals',
  },
];

export interface ControllerStatus {
  type: ControllerType;
  label: string;
  shortLabel: string;
  wheelConnected: boolean;
  wheelName: string | null;
  rawSteer: number; // -1 (right) .. +1 (left), conditioned
  rawThrottle: number; // 0..1, conditioned
  rawBrake: number; // 0..1, conditioned
  handbrake: boolean;
}

export interface WheelActionCallbacks {
  onStartOrRestart: () => void;
  onCycleCamera: () => void;
  onToggleHandling: () => void;
  onCycleGhost: () => void;
  onResetCar: () => void;
  /** Back button: leave to the start menu (tap outside a race, hold while racing). */
  onExitToMenu: () => void;
  /** RB: sound the garage horn. */
  onHorn: () => void;
}

export interface InputPollContext {
  racePhase: 'menu' | 'countdown' | 'racing' | 'podium' | 'finished' | 'ceremony' | 'garage';
  inPhotoMode: boolean;
}

/** The horn works while driving (countdown, race or drift, podium drive), not in menus or photo mode. */
export function canHonk(ctx: InputPollContext): boolean {
  return !ctx.inPhotoMode && (ctx.racePhase === 'countdown' || ctx.racePhase === 'racing' || ctx.racePhase === 'podium');
}

interface NativeXInputSnapshot {
  connected: boolean;
  slot: number;
  subType: number;
  lx: number;
  lt: number;
  rt: number;
  buttons: number;
  ts: number;
}

// Standard XInput wButtons bitmask
export const XINPUT_DPAD_LEFT = 0x0004;
export const XINPUT_DPAD_RIGHT = 0x0008;
export const XINPUT_START = 0x0010;
export const XINPUT_BACK = 0x0020;
export const XINPUT_LB = 0x0100;
export const XINPUT_RB = 0x0200;
export const XINPUT_A = 0x1000;
export const XINPUT_B = 0x2000;
export const XINPUT_X = 0x4000;
export const XINPUT_Y = 0x8000;

const NATIVE_BRIDGE_STALE_MS = 2000;

const STORAGE_KEY = 'oulu_controller_type';

// Thrustmaster Ferrari 458 Italia (Xbox 360 / PC, VID 24C6 / PID 5B03) signal tuning:
// - 270 deg (+/-135 deg) bungee-centered potentiometer wheel: 5.5% center deadzone (~7.4 deg)
//   eliminates bungee center play & kid hand wiggle.
// - 2-pedal spring set (RT gas / LT brake): 4% gas deadzone & 6% brake deadzone (resting foot won't drag),
//   90% full-travel saturation (full pedal reached for smaller feet) with progressive gamma curves
//   (throttle 1.45 for smooth launch, brake 1.60 for progressive stopping).
// - Two-footed pedal protection: if throttle > 0.08 and brake > 0.08, throttle scaled by (1 - brake).
export const WHEEL_STEER_DEADZONE = 0.055;
export const THROTTLE_DEADZONE = 0.04;
export const BRAKE_DEADZONE = 0.06;
export const PEDAL_DEADZONE = BRAKE_DEADZONE;
export const PEDAL_TOP_SAT = 0.90;
export const THROTTLE_GAMMA = 1.45;
export const BRAKE_GAMMA = 1.60;

export const WHEEL_TUNING = {
  WHEEL_STEER_DEADZONE,
  THROTTLE_DEADZONE,
  BRAKE_DEADZONE,
  PEDAL_DEADZONE,
  PEDAL_TOP_SAT,
  THROTTLE_GAMMA,
  BRAKE_GAMMA,
  wheelSteerDeadzone: WHEEL_STEER_DEADZONE,
  throttleDeadzone: THROTTLE_DEADZONE,
  brakeDeadzone: BRAKE_DEADZONE,
  pedalTopSat: PEDAL_TOP_SAT,
  throttleGamma: THROTTLE_GAMMA,
  brakeGamma: BRAKE_GAMMA,
} as const;

export function conditionSteering(rawAxis: number, deadzone: number): number {
  const absVal = Math.abs(rawAxis);
  if (absVal <= deadzone) return 0;
  const norm = THREE.MathUtils.clamp((absVal - deadzone) / (1 - deadzone), 0, 1);
  return Math.sign(rawAxis) * norm;
}

export function conditionPedal(raw: number, deadzone: number, topSat: number, gamma: number): number {
  const clamped = THREE.MathUtils.clamp(raw, 0, 1);
  if (clamped <= deadzone) return 0;
  const norm = THREE.MathUtils.clamp((clamped - deadzone) / Math.max(0.05, topSat - deadzone), 0, 1);
  return Math.pow(norm, gamma);
}

export class InputController {
  private controllerType: ControllerType = 'keyboard';
  private hasExplicitUserChoice = false;
  private wheelConnected = false;
  private wheelName: string | null = null;

  // Native Windows XInput bridge state (bypasses Chromium's WGI RacingWheel blind spot)
  private nativeBridgeState: NativeXInputSnapshot | null = null;
  private lastNativeRxPerfMs = 0;
  private nativeEventSource: EventSource | null = null;
  private nativeEverReceived = false;
  private nativeErrorCount = 0;

  private lastSteer = 0;
  private lastThrottle = 0;
  private lastBrake = 0;
  private lastHandbrake = false;

  // Edge-trigger latches for wheel face buttons & Manettino switch
  private prevStartBtn = false;
  private prevABtn = false;
  private prevCamBtn = false;
  private prevModeBtn = false;
  private prevGhostBtn = false;
  private prevResetBtn = false;
  private prevHornBtn = false;
  private backHeldSince = 0;
  private backHoldHandled = true;
  private suppressHandbrakeUntilARelease = false;

  private readonly onGamepadConnected = () => {
    this.refreshWheelConnection();
  };

  private readonly onGamepadDisconnected = () => {
    this.refreshWheelConnection();
  };

  constructor(private readonly callbacks: WheelActionCallbacks) {
    this.controllerType = this.loadSavedController();
    this.refreshWheelConnection();

    if (typeof window !== 'undefined') {
      window.addEventListener('gamepadconnected', this.onGamepadConnected);
      window.addEventListener('gamepaddisconnected', this.onGamepadDisconnected);
      this.connectNativeXInputBridge();
    }
  }

  private connectNativeXInputBridge(): void {
    if (typeof window === 'undefined' || typeof EventSource === 'undefined') return;
    if (window.location?.protocol === 'file:') return;

    try {
      const es = new EventSource('./__xinput_stream');
      this.nativeEventSource = es;

      es.onmessage = (ev: MessageEvent) => {
        try {
          const parsed = JSON.parse(String(ev.data)) as NativeXInputSnapshot;
          this.nativeEverReceived = true;
          this.nativeErrorCount = 0;
          this.nativeBridgeState = parsed;
          this.lastNativeRxPerfMs = performance.now();

          // Auto-select Thrustmaster 458 when a physical XInput racing wheel (subType 2) is detected
          // and the user has not explicitly saved a controller preference yet.
          if (parsed.connected && parsed.subType === 2 && !this.hasExplicitUserChoice) {
            this.controllerType = 'thrustmaster_458';
          }
          this.refreshWheelConnection();
        } catch {
          // Ignore malformed bridge packet
        }
      };

      es.onerror = () => {
        this.nativeErrorCount += 1;
        // On static hosting where /__xinput_stream doesn't exist, stop retrying quietly
        if (!this.nativeEverReceived && this.nativeErrorCount >= 2) {
          es.close();
          if (this.nativeEventSource === es) {
            this.nativeEventSource = null;
          }
        }
      };
    } catch {
      // Ignore EventSource init failure in non-browser/test environments
    }
  }

  private getActiveNativeBridge(): NativeXInputSnapshot | null {
    if (!this.nativeBridgeState || !this.nativeBridgeState.connected) return null;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now - this.lastNativeRxPerfMs > NATIVE_BRIDGE_STALE_MS) {
      return null;
    }
    return this.nativeBridgeState;
  }

  private loadSavedController(): ControllerType {
    try {
      const saved = window.localStorage.getItem(STORAGE_KEY);
      if (saved === 'keyboard' || saved === 'thrustmaster_458') {
        this.hasExplicitUserChoice = true;
        return saved;
      }
    } catch {
      // Ignore storage access errors in restricted environments
    }
    return 'keyboard';
  }

  getControllerType(): ControllerType {
    return this.controllerType;
  }

  setControllerType(type: ControllerType): ControllerType {
    this.controllerType = type;
    this.hasExplicitUserChoice = true;
    this.resetEdgeLatches();
    this.lastSteer = 0;
    this.lastThrottle = 0;
    this.lastBrake = 0;
    this.lastHandbrake = false;
    try {
      window.localStorage.setItem(STORAGE_KEY, type);
    } catch {
      // Ignore storage errors
    }
    this.refreshWheelConnection();
    return this.controllerType;
  }

  toggleControllerType(): ControllerType {
    return this.setControllerType(this.controllerType === 'keyboard' ? 'thrustmaster_458' : 'keyboard');
  }

  private resetEdgeLatches(): void {
    this.prevStartBtn = false;
    this.prevABtn = false;
    this.prevCamBtn = false;
    this.prevModeBtn = false;
    this.prevGhostBtn = false;
    this.prevResetBtn = false;
    this.prevHornBtn = false;
    this.suppressHandbrakeUntilARelease = false;
  }

  private findWheelGamepad(): Gamepad | null {
    if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') {
      return null;
    }
    let pads: (Gamepad | null)[];
    try {
      pads = navigator.getGamepads();
    } catch {
      return null;
    }

    let exactMatch: Gamepad | null = null;
    let xinputMatch: Gamepad | null = null;
    let genericMatch: Gamepad | null = null;

    for (let i = 0; i < pads.length; i++) {
      const gp = pads[i];
      if (!gp || !gp.connected) continue;
      const idLower = (gp.id ?? '').toLowerCase();

      // Skip virtual / dummy emulation devices (e.g. AMD Link Controller Emulation)
      if (/amd\s*link|virtual/.test(idLower)) {
        continue;
      }

      // Priority 1: Direct Thrustmaster / Ferrari 458 / VID 24C6 / PID 5B03 identifier
      if (/24c6|5b03|thrustmaster|ferrari|458/.test(idLower)) {
        exactMatch = gp;
        break;
      }
      // Priority 2: Native Windows XInput standard gamepad (how Windows exposes VID_24C6&PID_5B03)
      if (!xinputMatch && (gp.mapping === 'standard' || idLower.includes('xbox') || idLower.includes('xinput'))) {
        xinputMatch = gp;
      }
      // Priority 3: Any connected controller with steering axis & buttons
      if (!genericMatch && gp.axes.length >= 1 && gp.buttons.length >= 8) {
        genericMatch = gp;
      }
    }

    return exactMatch ?? xinputMatch ?? genericMatch;
  }

  refreshWheelConnection(): boolean {
    const native = this.getActiveNativeBridge();
    if (native) {
      this.wheelConnected = true;
      this.wheelName =
        native.subType === 2
          ? 'Thrustmaster Ferrari 458 Italia (Native XInput Wheel)'
          : `Xbox 360 Controller (Native XInput #${native.slot})`;
      return true;
    }
    const gp = this.findWheelGamepad();
    this.wheelConnected = gp !== null;
    this.wheelName = gp ? gp.id || 'Thrustmaster Ferrari 458 Italia (XInput)' : null;
    return this.wheelConnected;
  }

  getStatus(): ControllerStatus {
    const meta = CONTROLLER_OPTIONS.find((opt) => opt.type === this.controllerType) ?? CONTROLLER_OPTIONS[0];
    return {
      type: this.controllerType,
      label: meta.name,
      shortLabel: meta.shortLabel,
      wheelConnected: this.wheelConnected,
      wheelName: this.wheelName,
      rawSteer: this.lastSteer,
      rawThrottle: this.lastThrottle,
      rawBrake: this.lastBrake,
      handbrake: this.lastHandbrake,
    };
  }

  private applyWheelFrame(
    ctx: InputPollContext,
    rawAxisX: number,
    rawGas: number,
    rawBrk: number,
    btns: {
      start: boolean;
      a: boolean;
      b: boolean;
      x: boolean;
      y: boolean;
      lb: boolean;
      rb: boolean;
      back: boolean;
      dpadLeft: boolean;
      dpadRight: boolean;
    }
  ): CarInput {
    const inModal = ctx.racePhase === 'menu' || ctx.racePhase === 'finished' || ctx.racePhase === 'ceremony';

    // Edge-triggered Start or A (on modal) to launch / restart race
    if (inModal && ((btns.start && !this.prevStartBtn) || (btns.a && !this.prevABtn))) {
      if (btns.a) {
        this.suppressHandbrakeUntilARelease = true;
      }
      this.callbacks.onStartOrRestart();
    }
    // Kids Cup champion's drive to the podium: Start or A skips the drive to the ceremony.
    if (ctx.racePhase === 'podium' && ((btns.start && !this.prevStartBtn) || (btns.a && !this.prevABtn))) {
      this.callbacks.onStartOrRestart();
    }
    if (!btns.a) {
      this.suppressHandbrakeUntilARelease = false;
    }
    this.prevStartBtn = btns.start;
    this.prevABtn = btns.a;

    // Y: Cycle Camera (the garage has its own view: only Back works there)
    const inGarage = ctx.racePhase === 'garage';
    if (btns.y && !inGarage && !this.prevCamBtn && !ctx.inPhotoMode) {
      this.callbacks.onCycleCamera();
    }
    this.prevCamBtn = btns.y;

    // X or Manettino dial (D-Pad Left / Right): Cycle Handling Mode
    const modePressed = Boolean(btns.x || btns.dpadLeft || btns.dpadRight);
    if (modePressed && !inGarage && !this.prevModeBtn && !ctx.inPhotoMode) {
      this.callbacks.onToggleHandling();
    }
    this.prevModeBtn = modePressed;

    // LB: Cycle Ghost Mode
    if (btns.lb && !inGarage && !this.prevGhostBtn) {
      this.callbacks.onCycleGhost();
    }
    this.prevGhostBtn = btns.lb;

    // RB: Horn (only while out driving)
    if (btns.rb && !this.prevHornBtn && canHonk(ctx)) {
      this.callbacks.onHorn();
    }
    this.prevHornBtn = btns.rb;

    // Back: Reset Car to Track
    if (btns.back && !this.prevResetBtn) {
      this.backHeldSince = performance.now();
      this.backHoldHandled = false;
      if (ctx.racePhase === 'racing' && !ctx.inPhotoMode) {
        this.callbacks.onResetCar();
      } else if (ctx.racePhase !== 'menu' || ctx.inPhotoMode) {
        this.backHoldHandled = true;
        this.callbacks.onExitToMenu();
      }
    }
    // Holding Back for a second during a race leaves to the menu.
    if (btns.back && !this.backHoldHandled && performance.now() - this.backHeldSince > 1000) {
      this.backHoldHandled = true;
      this.callbacks.onExitToMenu();
    }
    this.prevResetBtn = btns.back;

    const steer = conditionSteering(rawAxisX, WHEEL_STEER_DEADZONE);
    let throttle = conditionPedal(rawGas, THROTTLE_DEADZONE, PEDAL_TOP_SAT, THROTTLE_GAMMA);
    const brake = conditionPedal(rawBrk, BRAKE_DEADZONE, PEDAL_TOP_SAT, BRAKE_GAMMA);

    // Two-footed pedal protection: if both conditioned throttle > 0.08 and brake > 0.08,
    // scale throttle by (1 - brake) so braking wins cleanly instead of fighting gas.
    if (throttle > 0.08 && brake > 0.08) {
      throttle *= 1 - brake;
    }

    // Handbrake / Drift: A (after release from menu) or B
    const handbrake = Boolean((!this.suppressHandbrakeUntilARelease && btns.a) || btns.b);

    this.lastSteer = steer;
    this.lastThrottle = throttle;
    this.lastBrake = brake;
    this.lastHandbrake = handbrake;

    return {
      throttle,
      brake,
      steer,
      handbrake,
      isAnalog: true,
      inputSource: 'wheel',
    };
  }

  poll(keys: ReadonlySet<string>, ctx: InputPollContext): CarInput {
    const native = this.getActiveNativeBridge();
    const gp = native ? null : this.findWheelGamepad();
    this.wheelConnected = native !== null || gp !== null;
    this.wheelName = native
      ? native.subType === 2
        ? 'Thrustmaster Ferrari 458 Italia (Native XInput Wheel)'
        : `Xbox 360 Controller (Native XInput #${native.slot})`
      : gp
        ? gp.id || 'Thrustmaster Ferrari 458 Italia (XInput)'
        : null;

    if (this.controllerType === 'keyboard') {
      const kbThrottle = keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0;
      const kbBrake = keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0;
      const kbSteer =
        (keys.has('KeyA') || keys.has('ArrowLeft') ? 1 : 0) -
        (keys.has('KeyD') || keys.has('ArrowRight') ? 1 : 0);
      const kbHandbrake = keys.has('Space');

      this.lastSteer = kbSteer;
      this.lastThrottle = kbThrottle;
      this.lastBrake = kbBrake;
      this.lastHandbrake = kbHandbrake;

      return {
        throttle: kbThrottle,
        brake: kbBrake,
        steer: kbSteer,
        handbrake: kbHandbrake,
        isAnalog: false,
        inputSource: 'keyboard',
      };
    }

    // Active Controller: Thrustmaster Ferrari 458 Italia (Xbox 360 / PC)
    // Priority 1: Native Windows XInput Bridge (direct xinput1_4.dll, immune to Chromium WGI blind spot)
    if (native) {
      // Verified on hardware: LX = -32768 (full left) .. +32767 (full right) -> CarInput (+1 left .. -1 right)
      const rawAxisX = -THREE.MathUtils.clamp(native.lx / 32768, -1, 1);
      const rawGas = THREE.MathUtils.clamp(native.rt / 255, 0, 1);
      const rawBrk = THREE.MathUtils.clamp(native.lt / 255, 0, 1);
      const b = native.buttons;

      return this.applyWheelFrame(ctx, rawAxisX, rawGas, rawBrk, {
        start: Boolean(b & XINPUT_START),
        a: Boolean(b & XINPUT_A),
        b: Boolean(b & XINPUT_B),
        x: Boolean(b & XINPUT_X),
        y: Boolean(b & XINPUT_Y),
        lb: Boolean(b & XINPUT_LB),
        rb: Boolean(b & XINPUT_RB),
        back: Boolean(b & XINPUT_BACK),
        dpadLeft: Boolean(b & XINPUT_DPAD_LEFT),
        dpadRight: Boolean(b & XINPUT_DPAD_RIGHT),
      });
    }

    // Priority 2: Standard Web Gamepad API fallback
    if (!gp) {
      this.lastSteer = 0;
      this.lastThrottle = 0;
      this.lastBrake = 0;
      this.lastHandbrake = false;
      this.resetEdgeLatches();
      return {
        throttle: 0,
        brake: 0,
        steer: 0,
        handbrake: false,
        isAnalog: true,
        inputSource: 'wheel',
      };
    }

    // Steering wheel: XInput Left Stick X (axes[0], -1 left .. +1 right) -> CarInput (+1 left .. -1 right)
    const rawAxisX = -(gp.axes[0] ?? 0);

    // Pedals: Standard XInput RT (buttons[7].value) = Accelerator, LT (buttons[6].value) = Brake
    let rawGas = gp.buttons[7]?.value ?? 0;
    let rawBrk = gp.buttons[6]?.value ?? 0;

    // Non-standard raw HID fallback (if browser does not map triggers to buttons[6]/[7])
    if (gp.mapping !== 'standard' && rawGas === 0 && rawBrk === 0) {
      if (gp.axes.length >= 6) {
        rawBrk = THREE.MathUtils.clamp((gp.axes[2] + 1) * 0.5, 0, 1);
        rawGas = THREE.MathUtils.clamp((gp.axes[5] + 1) * 0.5, 0, 1);
      } else if (gp.axes.length >= 3) {
        // 3-axis raw wheel report (axis 0 = steer, axis 1/2 = pedals)
        rawGas = THREE.MathUtils.clamp((1 - (gp.axes[1] ?? 1)) * 0.5, 0, 1);
        rawBrk = THREE.MathUtils.clamp((1 - (gp.axes[2] ?? 1)) * 0.5, 0, 1);
      }
    }

    return this.applyWheelFrame(ctx, rawAxisX, rawGas, rawBrk, {
      start: Boolean(gp.buttons[9]?.pressed),
      a: Boolean(gp.buttons[0]?.pressed),
      b: Boolean(gp.buttons[1]?.pressed),
      x: Boolean(gp.buttons[2]?.pressed),
      y: Boolean(gp.buttons[3]?.pressed),
      lb: Boolean(gp.buttons[4]?.pressed),
      rb: Boolean(gp.buttons[5]?.pressed),
      back: Boolean(gp.buttons[8]?.pressed),
      dpadLeft: Boolean(gp.buttons[14]?.pressed),
      dpadRight: Boolean(gp.buttons[15]?.pressed),
    });
  }
}
