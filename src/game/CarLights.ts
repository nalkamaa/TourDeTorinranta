/**
 * Tail-light emissive levels shared by the player car and AI opponents. At night the running lights
 * glow a little brighter so they read clearly through bloom, and the brake lights stay well above them.
 */
export function taillightIntensity(braking: boolean, night: boolean): number {
  if (night) return braking ? 5.2 : 2.1;
  return braking ? 4.4 : 1.55;
}
