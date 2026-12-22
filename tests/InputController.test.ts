import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BRAKE_DEADZONE,
  BRAKE_GAMMA,
  conditionPedal,
  conditionSteering,
  InputController,
  InputPollContext,
  PEDAL_TOP_SAT,
  THROTTLE_DEADZONE,
  THROTTLE_GAMMA,
  WHEEL_STEER_DEADZONE,
  WHEEL_TUNING,
  WheelActionCallbacks,
  XINPUT_A,
  XINPUT_B,
  XINPUT_BACK,
  XINPUT_DPAD_RIGHT,
  XINPUT_LB,
  XINPUT_RB,
  XINPUT_START,
  XINPUT_X,
  XINPUT_Y,
} from '../src/game/InputController';

const NO_KEYS: ReadonlySet<string> = new Set();
const RACING: InputPollContext = { racePhase: 'racing', inPhotoMode: false };
const MENU: InputPollContext = { racePhase: 'menu', inPhotoMode: false };

const gas = (raw: number) => conditionPedal(raw, THROTTLE_DEADZONE, PEDAL_TOP_SAT, THROTTLE_GAMMA);
const brk = (raw: number) => conditionPedal(raw, BRAKE_DEADZONE, PEDAL_TOP_SAT, BRAKE_GAMMA);

describe('WHEEL_TUNING constants', () => {
  it('match the Thrustmaster 458 calibration', () => {
    expect(WHEEL_TUNING.WHEEL_STEER_DEADZONE).toBe(0.055);
    expect(WHEEL_TUNING.THROTTLE_DEADZONE).toBe(0.04);
    expect(WHEEL_TUNING.BRAKE_DEADZONE).toBe(0.06);
    expect(WHEEL_TUNING.PEDAL_TOP_SAT).toBe(0.9);
    expect(WHEEL_TUNING.THROTTLE_GAMMA).toBe(1.45);
    expect(WHEEL_TUNING.BRAKE_GAMMA).toBe(1.6);
  });
});

describe('conditionSteering', () => {
  it('ignores bungee play inside the 5.5% deadzone', () => {
    expect(conditionSteering(0, WHEEL_STEER_DEADZONE)).toBe(0);
    expect(conditionSteering(0.055, WHEEL_STEER_DEADZONE)).toBe(0);
    expect(conditionSteering(-0.05, WHEEL_STEER_DEADZONE)).toBe(0);
  });

  it('rescales linearly from deadzone edge to full lock', () => {
    expect(conditionSteering(1, WHEEL_STEER_DEADZONE)).toBe(1);
    expect(conditionSteering(-1, WHEEL_STEER_DEADZONE)).toBe(-1);
    const mid = (1 + WHEEL_STEER_DEADZONE) / 2;
    expect(conditionSteering(mid, WHEEL_STEER_DEADZONE)).toBeCloseTo(0.5, 10);
  });

  it('is odd-symmetric and monotonic', () => {
    let prev = -Infinity;
    for (let x = -1; x <= 1.0001; x += 0.01) {
      const y = conditionSteering(x, WHEEL_STEER_DEADZONE);
      expect(y).toBeGreaterThanOrEqual(prev);
      expect(conditionSteering(-x, WHEEL_STEER_DEADZONE)).toBeCloseTo(-y, 12);
      prev = y;
    }
  });
});

describe('conditionPedal', () => {
  it('gas: 4% deadzone, brake: 6% deadzone (resting foot does not drag)', () => {
    expect(gas(0.04)).toBe(0);
    expect(gas(0.045)).toBeGreaterThan(0);
    expect(brk(0.06)).toBe(0);
    expect(brk(0.05)).toBe(0);
    expect(brk(0.065)).toBeGreaterThan(0);
  });

  it('reaches 100% at 90% pedal travel', () => {
    expect(gas(0.9)).toBe(1);
    expect(brk(0.9)).toBe(1);
    expect(gas(1)).toBe(1);
    expect(brk(0.95)).toBe(1);
  });

  it('applies ^1.45 throttle and ^1.60 brake curves', () => {
    const rawGas = THROTTLE_DEADZONE + 0.5 * (PEDAL_TOP_SAT - THROTTLE_DEADZONE);
    const rawBrk = BRAKE_DEADZONE + 0.5 * (PEDAL_TOP_SAT - BRAKE_DEADZONE);
    expect(gas(rawGas)).toBeCloseTo(Math.pow(0.5, 1.45), 10);
    expect(brk(rawBrk)).toBeCloseTo(Math.pow(0.5, 1.6), 10);
    // Progressive: half travel gives less than half output
    expect(gas(rawGas)).toBeLessThan(0.5);
    expect(brk(rawBrk)).toBeLessThan(gas(rawGas));
  });

  it('clamps out-of-range input', () => {
    expect(gas(-0.5)).toBe(0);
    expect(gas(2)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// InputController with a mocked native XInput bridge (EventSource) and Gamepad API
// ---------------------------------------------------------------------------

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeEventSource.last = this;
  }
  close(): void {}
  emit(snapshot: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(snapshot) });
  }
}

function xinput(partial: Partial<{ lx: number; lt: number; rt: number; buttons: number; subType: number }> = {}) {
  return { connected: true, slot: 0, subType: 2, lx: 0, lt: 0, rt: 0, buttons: 0, ts: 0, ...partial };
}

function makeCallbacks(): WheelActionCallbacks & Record<string, ReturnType<typeof vi.fn>> {
  return {
    onStartOrRestart: vi.fn(),
    onCycleCamera: vi.fn(),
    onToggleHandling: vi.fn(),
    onCycleGhost: vi.fn(),
    onResetCar: vi.fn(),
    onExitToMenu: vi.fn(),
    onHorn: vi.fn(),
  };
}

let storage: Map<string, string>;
let gamepads: (Gamepad | null)[];

beforeEach(() => {
  storage = new Map();
  gamepads = [];
  FakeEventSource.last = null;
  vi.stubGlobal('window', {
    location: { protocol: 'http:' },
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
    },
    addEventListener: () => {},
  });
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('navigator', { getGamepads: () => gamepads });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function wheelWithBridge(cb = makeCallbacks()) {
  const ic = new InputController(cb);
  const es = FakeEventSource.last!;
  expect(es).not.toBeNull();
  return { ic, es, cb };
}

describe('InputController: keyboard', () => {
  it('defaults to keyboard and maps WASD / arrows / Space', () => {
    const ic = new InputController(makeCallbacks());
    expect(ic.getControllerType()).toBe('keyboard');
    const out = ic.poll(new Set(['KeyW', 'ArrowLeft', 'Space']), RACING);
    expect(out).toMatchObject({ throttle: 1, brake: 0, steer: 1, handbrake: true, inputSource: 'keyboard' });
    expect(ic.poll(new Set(['KeyD', 'KeyS']), RACING)).toMatchObject({ steer: -1, brake: 1, throttle: 0 });
  });

  it('remembers the chosen controller in localStorage', () => {
    const ic = new InputController(makeCallbacks());
    ic.setControllerType('thrustmaster_458');
    expect(storage.get('oulu_controller_type')).toBe('thrustmaster_458');
    expect(new InputController(makeCallbacks()).getControllerType()).toBe('thrustmaster_458');
  });
});

describe('InputController: native XInput mapping', () => {
  it('auto-selects the 458 wheel when an XInput wheel (subType 2) appears', () => {
    const { ic, es } = wheelWithBridge();
    es.emit(xinput());
    expect(ic.getControllerType()).toBe('thrustmaster_458');
    expect(ic.getStatus().wheelConnected).toBe(true);
  });

  it('does not override an explicit keyboard choice', () => {
    storage.set('oulu_controller_type', 'keyboard');
    const { ic, es } = wheelWithBridge();
    es.emit(xinput());
    expect(ic.getControllerType()).toBe('keyboard');
  });

  it('maps LX full left to +1 steer and full right to -1', () => {
    const { ic, es } = wheelWithBridge();
    es.emit(xinput({ lx: -32768 }));
    expect(ic.poll(NO_KEYS, RACING).steer).toBe(1);
    es.emit(xinput({ lx: 32767 }));
    expect(ic.poll(NO_KEYS, RACING).steer).toBeCloseTo(-1, 3);
    es.emit(xinput({ lx: 1000 })); // ~3% -> inside deadzone
    expect(ic.poll(NO_KEYS, RACING).steer).toBe(0);
  });

  it('maps RT to throttle and LT to brake with conditioning', () => {
    const { ic, es } = wheelWithBridge();
    es.emit(xinput({ rt: 255 }));
    expect(ic.poll(NO_KEYS, RACING)).toMatchObject({ throttle: 1, brake: 0, isAnalog: true, inputSource: 'wheel' });
    es.emit(xinput({ lt: 255 }));
    expect(ic.poll(NO_KEYS, RACING)).toMatchObject({ throttle: 0, brake: 1 });
    es.emit(xinput({ rt: 128 }));
    expect(ic.poll(NO_KEYS, RACING).throttle).toBeCloseTo(gas(128 / 255), 10);
  });

  it('maps B to handbrake', () => {
    const { ic, es } = wheelWithBridge();
    es.emit(xinput({ buttons: XINPUT_B }));
    expect(ic.poll(NO_KEYS, RACING).handbrake).toBe(true);
    es.emit(xinput({ buttons: 0 }));
    expect(ic.poll(NO_KEYS, RACING).handbrake).toBe(false);
  });

  it('RB sounds the horn once per press and is not a handbrake', () => {
    const { ic, es, cb } = wheelWithBridge();
    es.emit(xinput({ buttons: XINPUT_RB }));
    expect(ic.poll(NO_KEYS, RACING).handbrake).toBe(false);
    ic.poll(NO_KEYS, RACING);
    expect(cb.onHorn).toHaveBeenCalledTimes(1);
    es.emit(xinput({ buttons: 0 }));
    ic.poll(NO_KEYS, RACING);
    es.emit(xinput({ buttons: XINPUT_RB }));
    ic.poll(NO_KEYS, RACING);
    expect(cb.onHorn).toHaveBeenCalledTimes(2);
  });

  it('the horn stays quiet on the start menu and in photo mode', () => {
    const { ic, es, cb } = wheelWithBridge();
    es.emit(xinput({ buttons: XINPUT_RB }));
    ic.poll(NO_KEYS, { racePhase: 'menu', inPhotoMode: false });
    es.emit(xinput({ buttons: 0 }));
    ic.poll(NO_KEYS, RACING);
    es.emit(xinput({ buttons: XINPUT_RB }));
    ic.poll(NO_KEYS, { ...RACING, inPhotoMode: true });
    expect(cb.onHorn).not.toHaveBeenCalled();
  });

  it('in the garage only Back does anything', () => {
    const { ic, es, cb } = wheelWithBridge();
    const GARAGE: InputPollContext = { racePhase: 'garage', inPhotoMode: false };
    for (const buttons of [XINPUT_START, XINPUT_A, XINPUT_X, XINPUT_Y, XINPUT_LB, XINPUT_RB, XINPUT_DPAD_RIGHT]) {
      es.emit(xinput({ buttons }));
      ic.poll(NO_KEYS, GARAGE);
      es.emit(xinput({ buttons: 0 }));
      ic.poll(NO_KEYS, GARAGE);
    }
    for (const fn of Object.values(cb)) expect(fn).not.toHaveBeenCalled();
    es.emit(xinput({ buttons: XINPUT_BACK }));
    ic.poll(NO_KEYS, GARAGE);
    ic.poll(NO_KEYS, GARAGE);
    expect(cb.onExitToMenu).toHaveBeenCalledTimes(1);
  });

  it('fires button actions once per press (edge-triggered)', () => {
    const { ic, es, cb } = wheelWithBridge();
    const press = (buttons: number, ctx = RACING) => {
      es.emit(xinput({ buttons }));
      ic.poll(NO_KEYS, ctx);
    };
    press(XINPUT_Y);
    press(XINPUT_Y);
    press(0);
    press(XINPUT_Y);
    expect(cb.onCycleCamera).toHaveBeenCalledTimes(2);

    press(XINPUT_X);
    press(0);
    press(XINPUT_DPAD_RIGHT);
    expect(cb.onToggleHandling).toHaveBeenCalledTimes(2);

    press(XINPUT_LB);
    expect(cb.onCycleGhost).toHaveBeenCalledTimes(1);

    press(XINPUT_BACK);
    expect(cb.onResetCar).toHaveBeenCalledTimes(1);
  });

  it('Back leaves to the menu outside a race, and only after a hold while racing', () => {
    const { ic, es, cb } = wheelWithBridge();
    const press = (buttons: number, ctx: InputPollContext) => {
      es.emit(xinput({ buttons }));
      ic.poll(NO_KEYS, ctx);
    };
    press(XINPUT_BACK, RACING);
    expect(cb.onResetCar).toHaveBeenCalledTimes(1);
    expect(cb.onExitToMenu).not.toHaveBeenCalled();
    press(0, RACING);

    press(XINPUT_BACK, { racePhase: 'finished', inPhotoMode: false });
    press(0, MENU);
    press(XINPUT_BACK, { racePhase: 'ceremony', inPhotoMode: false });
    press(0, MENU);
    expect(cb.onExitToMenu).toHaveBeenCalledTimes(2);

    // Already on the menu: nothing to leave.
    press(XINPUT_BACK, MENU);
    expect(cb.onExitToMenu).toHaveBeenCalledTimes(2);
    press(0, MENU);

    // Hold Back while racing for over a second.
    const now = vi.spyOn(performance, 'now');
    now.mockReturnValue(1000);
    press(XINPUT_BACK, RACING);
    now.mockReturnValue(2200);
    press(XINPUT_BACK, RACING);
    press(XINPUT_BACK, RACING);
    expect(cb.onExitToMenu).toHaveBeenCalledTimes(3);
    now.mockRestore();
  });

  it('Start / A launches the race only from the menu, and A does not drift until released', () => {
    const { ic, es, cb } = wheelWithBridge();
    es.emit(xinput({ buttons: XINPUT_START }));
    ic.poll(NO_KEYS, RACING);
    expect(cb.onStartOrRestart).not.toHaveBeenCalled();

    es.emit(xinput({ buttons: 0 }));
    ic.poll(NO_KEYS, MENU);
    es.emit(xinput({ buttons: XINPUT_A }));
    const out = ic.poll(NO_KEYS, MENU);
    expect(cb.onStartOrRestart).toHaveBeenCalledTimes(1);
    // Still holding A after the race started: no handbrake
    expect(ic.poll(NO_KEYS, RACING).handbrake).toBe(false);
    expect(out.handbrake).toBe(false);
    // Release and press again: now it is the handbrake
    es.emit(xinput({ buttons: 0 }));
    ic.poll(NO_KEYS, RACING);
    es.emit(xinput({ buttons: XINPUT_A }));
    expect(ic.poll(NO_KEYS, RACING).handbrake).toBe(true);
  });

  it('Start / A skips the champion\'s drive to the podium (once per press)', () => {
    const PODIUM = { racePhase: 'podium', inPhotoMode: false } as const;
    const { ic, es, cb } = wheelWithBridge();
    es.emit(xinput({ buttons: XINPUT_START }));
    ic.poll(NO_KEYS, PODIUM);
    expect(cb.onStartOrRestart).toHaveBeenCalledTimes(1);
    es.emit(xinput({ buttons: XINPUT_START }));
    ic.poll(NO_KEYS, PODIUM);
    expect(cb.onStartOrRestart).toHaveBeenCalledTimes(1);
    es.emit(xinput({ buttons: 0 }));
    ic.poll(NO_KEYS, PODIUM);
    es.emit(xinput({ buttons: XINPUT_A }));
    ic.poll(NO_KEYS, PODIUM);
    expect(cb.onStartOrRestart).toHaveBeenCalledTimes(2);
  });

  it('ignores a stale bridge (> 2 s without packets)', () => {
    const now = vi.spyOn(performance, 'now');
    now.mockReturnValue(1000);
    const { ic, es } = wheelWithBridge();
    es.emit(xinput({ rt: 255 }));
    expect(ic.poll(NO_KEYS, RACING).throttle).toBe(1);
    now.mockReturnValue(3500);
    expect(ic.poll(NO_KEYS, RACING).throttle).toBe(0);
    expect(ic.getStatus().wheelConnected).toBe(false);
    now.mockRestore();
  });
});

describe('InputController: two-footed pedal protection', () => {
  it('scales throttle by (1 - brake) when both pedals are pressed', () => {
    const { ic, es } = wheelWithBridge();
    es.emit(xinput({ rt: 255, lt: 128 }));
    const out = ic.poll(NO_KEYS, RACING);
    const expectedBrake = brk(128 / 255);
    expect(out.brake).toBeCloseTo(expectedBrake, 10);
    expect(out.throttle).toBeCloseTo(1 - expectedBrake, 10);
  });

  it('full brake cancels throttle completely', () => {
    const { ic, es } = wheelWithBridge();
    es.emit(xinput({ rt: 255, lt: 255 }));
    expect(ic.poll(NO_KEYS, RACING)).toMatchObject({ throttle: 0, brake: 1 });
  });

  it('a lightly resting brake foot (<= 8% conditioned) does not cut throttle', () => {
    const { ic, es } = wheelWithBridge();
    // Raw brake just past its deadzone -> conditioned brake well under 0.08
    const lt = Math.round(0.12 * 255);
    expect(brk(lt / 255)).toBeLessThan(0.08);
    es.emit(xinput({ rt: 255, lt }));
    expect(ic.poll(NO_KEYS, RACING).throttle).toBe(1);
  });
});

describe('InputController: Web Gamepad API fallback', () => {
  function pad(axes0: number, gasVal: number, brakeVal: number, pressed: number[] = []): Gamepad {
    const buttons = Array.from({ length: 16 }, (_, i) => ({
      pressed: pressed.includes(i),
      touched: false,
      value: i === 7 ? gasVal : i === 6 ? brakeVal : pressed.includes(i) ? 1 : 0,
    }));
    return {
      id: 'Thrustmaster Ferrari 458 Italia (Vendor: 24c6 Product: 5b03)',
      index: 0,
      connected: true,
      mapping: 'standard',
      axes: [axes0, 0, 0, 0],
      buttons,
      timestamp: 0,
    } as unknown as Gamepad;
  }

  it('maps axes[0] (inverted), buttons[7] gas and buttons[6] brake', () => {
    const ic = new InputController(makeCallbacks());
    ic.setControllerType('thrustmaster_458');
    gamepads = [pad(-1, 1, 0)];
    expect(ic.poll(NO_KEYS, RACING)).toMatchObject({ steer: 1, throttle: 1, brake: 0 });
    gamepads = [pad(1, 0, 1)];
    expect(ic.poll(NO_KEYS, RACING)).toMatchObject({ steer: -1, throttle: 0, brake: 1 });
  });

  it('skips virtual emulation devices', () => {
    const ic = new InputController(makeCallbacks());
    ic.setControllerType('thrustmaster_458');
    gamepads = [{ ...pad(-1, 1, 0), id: 'AMD Link Controller Emulation' } as Gamepad];
    expect(ic.poll(NO_KEYS, RACING)).toMatchObject({ steer: 0, throttle: 0 });
    expect(ic.getStatus().wheelConnected).toBe(false);
  });

  it('returns neutral input when the wheel is selected but missing', () => {
    const ic = new InputController(makeCallbacks());
    ic.setControllerType('thrustmaster_458');
    expect(ic.poll(new Set(['KeyW']), RACING)).toMatchObject({ throttle: 0, brake: 0, steer: 0, handbrake: false });
  });
});
