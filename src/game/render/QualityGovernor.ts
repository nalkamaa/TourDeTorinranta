/** What each step down gives up, mildest loss first. */
export interface QualityLevel {
  maxPixelRatio: number;
  ambientOcclusion: boolean;
  motionBlur: boolean;
  waterMirror: boolean;
}

export const QUALITY_LEVELS: readonly QualityLevel[] = [
  { maxPixelRatio: 1.5, ambientOcclusion: true, motionBlur: true, waterMirror: true },
  { maxPixelRatio: 1.2, ambientOcclusion: true, motionBlur: true, waterMirror: true },
  { maxPixelRatio: 1.0, ambientOcclusion: true, motionBlur: false, waterMirror: false },
  { maxPixelRatio: 0.8, ambientOcclusion: false, motionBlur: false, waterMirror: false },
  { maxPixelRatio: 0.65, ambientOcclusion: false, motionBlur: false, waterMirror: false },
];

const WINDOW_SEC = 2;
/** Slower than this for two windows in a row and the picture gets lighter. */
const MIN_FPS = 45;

/**
 * Keeps the drive smooth on slower computers. It only ever steps down, so the picture settles instead of
 * hunting between two levels, and it ignores hitches such as loading or a hidden tab.
 */
export class QualityGovernor {
  level = 0;
  private time = 0;
  private frames = 0;
  private slowWindows = 0;

  /** Feed the real time between two frames. Returns true when the level has just changed. */
  sample(dtSec: number): boolean {
    if (!(dtSec > 0) || dtSec > 0.25) {
      this.time = this.frames = 0;
      return false;
    }
    this.time += dtSec;
    this.frames++;
    if (this.time < WINDOW_SEC) return false;
    const fps = this.frames / this.time;
    this.time = this.frames = 0;
    this.slowWindows = fps < MIN_FPS ? this.slowWindows + 1 : 0;
    if (this.slowWindows < 2 || this.level >= QUALITY_LEVELS.length - 1) return false;
    this.slowWindows = 0;
    this.level++;
    return true;
  }
}
