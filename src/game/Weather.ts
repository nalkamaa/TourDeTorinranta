import { WINTER_GRIP } from './PorschePhysics';

/** Road and scenery conditions: dry autumn asphalt or a snowy Oulu winter (packed snow, frozen estuary). */
export type Weather = 'dry' | 'winter';

export const WEATHER_STORAGE_KEY = 'oulu_weather';

export function parseWeather(value: string | null | undefined): Weather {
  return value === 'winter' ? 'winter' : 'dry';
}

/** Tyre grip scale for the weather (PorschePhysics.surfaceGrip). */
export function weatherGrip(weather: Weather): number {
  return weather === 'winter' ? WINTER_GRIP : 1.0;
}

export function weatherLabel(weather: Weather): string {
  return weather === 'winter' ? 'Winter' : 'Dry';
}
