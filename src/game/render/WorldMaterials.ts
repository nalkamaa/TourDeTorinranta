import * as THREE from 'three';
import { createFacadeMaterial, type FacadeUniforms } from './Facade';
import { STREET_GROUND_GLSL, bakeStreetField } from './StreetField';
import { applyRoadSurface, applySurface, createRoadUniforms, type RoadUniforms, type SurfaceLibrary, type SurfaceOptions } from './Surfaces';

/** Angle of Oulu's street grid from the world axes; paving is laid along the streets. */
const GRID = -0.585;

const BARRIER_GLSL = /* glsl */ `
  // uv: x = metres up the profile * 0.6, y = metres along * 0.22
  float bAlong = (1.0 - vSurfUv.y) / 0.22;
  float bUp = vSurfW.y;
  float bw = fwidth(bAlong) + 0.004;
  float jointD = abs(fract(bAlong / 4.0) - 0.5) * 4.0;
  float joint = smoothstep(2.0 - 0.018 - bw, 2.0 - 0.008, jointD);
  diffuseColor.rgb *= 1.0 - 0.72 * joint;
  diffuseColor.rgb *= 0.86 + 0.26 * sHash(vec2(floor(bAlong / 4.0 + 0.5), 7.0));
  // Tyre scuffs, rain marks and road dirt.
  float scuff = smoothstep(0.66, 0.92, sNoise(vec2(bAlong * 0.33, 1.0)) * 0.75 + 0.35 * sNoise(vec2(bAlong * 2.1, bUp * 9.0)));
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.03), scuff * 0.32 * (1.0 - joint));
  diffuseColor.rgb *= 1.0 - 0.30 * smoothstep(0.45, 0.9, sNoise(vec2(bAlong * 5.0, bUp * 0.6)));
`;

const KERB_GLSL = /* glsl */ `
  // uv.x = metres from the road-side edge
  float kIn = vSurfUv.x;
  float kn = sNoise(vSurfW.xz * 9.0) * 0.6 + sNoise(vSurfW.xz * 31.0) * 0.4;
  // Paint worn through to the concrete where the tyres climb on.
  float worn = smoothstep(0.62, 0.80, kn + 0.16 * smoothstep(0.35, 0.0, kIn));
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.20, 0.19, 0.175), worn * 0.7);
  // Rubber laid down along the inner half, dirt gathered against the granite.
  float rub = smoothstep(0.46, 0.08, kIn) * (0.35 + 0.65 * sNoise(vSurfW.xz * 1.3));
  diffuseColor.rgb *= 1.0 - 0.55 * rub;
  diffuseColor.rgb *= 1.0 - 0.45 * smoothstep(0.56, 0.66, kIn);
`;

export interface WorldMaterialHooks {
  windowGlow: (mat: THREE.MeshStandardMaterial, base: number) => void;
}

/** Gives the city's named materials their photographed surfaces. Returns false for names it does not know. */
export class WorldMaterials {
  readonly road: RoadUniforms;
  readonly arenaRoad: RoadUniforms;
  facade: FacadeUniforms | null = null;

  constructor(
    readonly lib: SurfaceLibrary,
    trackLength: number,
    private readonly anisotropy: number,
    private readonly streetField: ReturnType<typeof bakeStreetField>
  ) {
    this.road = createRoadUniforms(lib, trackLength);
    this.arenaRoad = createRoadUniforms(lib, trackLength);
  }

  apply(std: THREE.MeshStandardMaterial): boolean {
    const lib = this.lib;
    const set = (maps: Parameters<SurfaceLibrary['get']>[0], o: SurfaceOptions) => applySurface(std, lib.get(maps), o);
    // Landmark models are box-mapped at about four metres per unit.
    const box = (tile: number): [number, number] => [4 / tile, 4 / tile];
    switch (std.name) {
      case 'Mat_Asphalt':
        applyRoadSurface(std, lib, this.road);
        return true;
      case 'Mat_ArenaAsphalt':
        applyRoadSurface(std, lib, this.arenaRoad);
        return true;
      case 'Mat_Facade':
        this.facade = createFacadeMaterial(std, lib, this.anisotropy);
        return true;
      case 'Mat_Sidewalk':
        set('sidewalk', { world: 2.2, angle: GRID, tint: [1.25, 1.2, 1.14], normal: 0.9, macro: 0.28 });
        return true;
      case 'Mat_CobblePlaza':
        set('setts', { world: 2.4, angle: GRID, tint: [1.95, 1.62, 1.44], normal: 1.0, macro: 0.3 });
        return true;
      case 'Mat_CityGround':
        set('setts', { world: 3.1, angle: GRID, tint: [1.9, 1.78, 1.66], normal: 0.8, macro: 0.34, extra: STREET_GROUND_GLSL, extraUniforms: {
          uStreetDist: { value: this.streetField.map },
          uStreetArea: { value: this.streetField.area },
          uSlab: { value: lib.get('sidewalk').col },
          uTar: { value: lib.get('asphalt').col },
          uLawn: { value: lib.get('grass').col },
        } });
        return true;
      case 'Mat_ParkGrass':
        set('grass', { world: 2.6, tint: [1.05, 1.2, 0.7], normal: 0.9, macro: 0.36, envMapIntensity: 0.5, blend: { maps: lib.get('leaves'), amount: 0.4, tint: [1.15, 0.92, 0.6] } });
        return true;
      case 'Mat_Pikisaari':
        set('grass', { world: 3.4, tint: [0.95, 1.0, 0.6], normal: 0.8, macro: 0.4, envMapIntensity: 0.4, blend: { maps: lib.get('leaves'), amount: 0.55 } });
        return true;
      case 'Mat_WoodDeck':
        set('boards', { world: 1.8, angle: GRID, color: '#6d5c4c', normal: 1.2, macro: 0.3 });
        return true;
      case 'Mat_Seawall':
      case 'Mat_Granite':
        set('rubble', { repeat: box(2.6), tint: [0.95, 0.92, 0.9], normal: 1.0, macro: 0.25 });
        return true;
      case 'Mat_GraniteCurb':
        set('granite', { repeat: [1.6, 2.2], color: '#9a948c', normal: 0.8, macro: 0.25, extra: `
          float cAlong = (1.0 - vSurfUv.y) / 0.25;
          float cJoint = smoothstep(0.5 - 0.012 - fwidth(cAlong), 0.5 - 0.004, abs(fract(cAlong / 1.0) - 0.5));
          diffuseColor.rgb *= (1.0 - 0.6 * cJoint) * (0.8 + 0.35 * sHash(vec2(floor(cAlong + 0.5), 3.0)));` });
        return true;
      case 'Mat_KerbRed':
      case 'Mat_KerbWhite':
        set('concrete', { world: 1.3, color: std.name === 'Mat_KerbRed' ? '#b5281c' : '#d8d3c8', normal: 0.9, macro: 0.12, extra: KERB_GLSL });
        return true;
      case 'Mat_BarrierConcrete':
        set('concrete', { repeat: [0.9, 2.3], color: '#8d8982', normal: 0.7, macro: 0.2, extra: BARRIER_GLSL });
        return true;
      case 'Mat_MarketHallRed':
        set('brick', { repeat: box(1.7), tint: [1.05, 0.82, 0.74], normal: 1.0, macro: 0.2 });
        return true;
      case 'Mat_GranaryRed':
        set('boards', { repeat: box(1.7), color: '#7c2a1c', normal: 1.3, macro: 0.35 });
        return true;
      case 'Mat_TheatreConcrete':
        set('formwork', { repeat: box(3.6), color: '#a39d92', normal: 0.9, macro: 0.22 });
        return true;
      case 'Mat_CathedralWall':
        set('plaster', { repeat: box(3), color: '#d3b877', normal: 0.5, macro: 0.14 });
        return true;
      case 'Mat_CityHallOchre':
        set('plaster', { repeat: box(3), color: '#c08f4e', normal: 0.5, macro: 0.16 });
        return true;
      default:
        return false;
    }
  }
}
