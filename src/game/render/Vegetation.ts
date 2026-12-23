import * as THREE from 'three';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { PropInstanceMeta } from '../TrackSpline';
import type { SnowUniforms } from '../WinterScene';

/** Trees closer than this use the detailed model. */
const DETAIL_RANGE = 80;
const KIND_NAMES = ['Tree_birch0', 'Tree_birch1', 'Tree_linden0', 'Tree_linden1', 'Tree_spruce0'] as const;

interface TreeKind {
  /** [level of detail][bark, leaves] */
  lods: Array<{ bark: THREE.InstancedMesh; leaves: THREE.InstancedMesh }>;
}

function hash(n: number): number {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return s - Math.floor(s);
}

/** Leaf-card material: soft crown shading, sun glowing through the leaves, wind, and bare twigs in winter. */
function makeLeafMaterial(map: THREE.Texture, normalMap: THREE.Texture, snow: SnowUniforms, wind: { value: number }): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({
    name: 'Mat_LeafCard',
    map,
    normalMap,
    normalScale: new THREE.Vector2(0.55, 0.55),
    roughness: 0.62,
    metalness: 0,
    side: THREE.DoubleSide,
    alphaTest: 0.42,
    alphaToCoverage: true,
    vertexColors: true,
    envMapIntensity: 0.8,
  });
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uSnow = snow.uSnow;
    shader.uniforms.uWind = wind;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uWind;\nvarying float vDepthIn;\nvarying float vTone;')
      .replace(
        '#include <begin_vertex>',
        /* glsl */ `#include <begin_vertex>
        vDepthIn = color.r;
        vec3 root = vec3(instanceMatrix[3][0], 0.0, instanceMatrix[3][2]);
        vTone = fract(sin(dot(root.xz, vec2(12.9898, 78.233))) * 43758.5453);
        float ph = uWind * 1.1 + root.x * 0.13 + root.z * 0.17;
        float amp = color.g;
        transformed.x += (sin(ph + position.y * 0.25) * 0.10 + sin(ph * 3.7 + position.z * 2.3 + position.y * 1.7) * 0.025) * amp;
        transformed.z += (cos(ph * 0.83 + position.y * 0.21) * 0.08 + cos(ph * 4.1 + position.x * 2.1 + position.y * 1.3) * 0.025) * amp;`
      )
      // Vertex colour carries shading data here, not a tint.
      .replace('#include <color_vertex>', 'vColor *= 0.0;\nvColor += 1.0;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uSnow;\nvarying float vDepthIn;\nvarying float vTone;')
      .replace(
        '#include <map_fragment>',
        /* glsl */ `
        vec2 leafUv = vMapUv;
        if (uSnow > 0.5) leafUv.y -= 0.5; // lower half of the atlas: bare winter twigs
        vec4 leafTex = texture2D(map, leafUv);
        // Thin coverage survives in the distance instead of dissolving.
        vec2 leafDx = dFdx(vMapUv) * vec2(1536.0, 1024.0);
        vec2 leafDy = dFdy(vMapUv) * vec2(1536.0, 1024.0);
        float leafLod = max(0.0, 0.5 * log2(max(dot(leafDx, leafDx), dot(leafDy, leafDy))));
        bool spruce = vMapUv.x > 0.6667;
        if (uSnow < 0.5 || spruce) leafTex.a = min(1.0, leafTex.a * (1.0 + leafLod * 0.16));
        diffuseColor *= leafTex;
        if (uSnow < 0.5 || spruce) {
          // Each tree has turned a little more or less towards autumn.
          vec3 gold = spruce ? vec3(1.0) : mix(vec3(0.86, 1.02, 0.80), vec3(1.42, 1.0, 0.62), smoothstep(0.35, 1.0, vTone));
          diffuseColor.rgb *= gold * mix(0.92, 1.1, fract(vTone * 7.3));
        }`
      )
      .replace('#include <alphatest_fragment>', /* glsl */ `
        if (uSnow > 0.5 && !spruce) {
          // Bare shoots are thinner than a pixel: let the multisampling carry their true coverage.
          diffuseColor.a = min(1.0, leafTex.a * 1.25);
          if (diffuseColor.a < 0.06) discard;
        } else {
          #include <alphatest_fragment>
        }`)
      .replace(
        '#include <normal_fragment_begin>',
        // The crown normal is the same seen from either side of a card.
        '#include <normal_fragment_begin>\n        normal = normalize(vNormal);\n        nonPerturbedNormal = normal;\n        tbn[2] = normal;'
      )
      .replace(
        '#include <normal_fragment_maps>',
        /* glsl */ `
        vec3 leafN = texture2D(normalMap, leafUv).xyz * 2.0 - 1.0;
        leafN.xy *= normalScale;
        normal = normalize(tbn * leafN);
        if (uSnow > 0.5) {
          vec3 up = normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz);
          float lie = spruce ? smoothstep(-0.1, 0.6, dot(normal, up)) * 0.85 : 0.28 + 0.30 * smoothstep(-0.6, 0.9, dot(normal, up));
          diffuseColor.rgb = mix(diffuseColor.rgb * (spruce ? 0.8 : 1.1), vec3(0.78, 0.82, 0.88), lie);
        }`
      )
      .replace(
        '#include <lights_fragment_end>',
        /* glsl */ `#include <lights_fragment_end>
        #if NUM_DIR_LIGHTS > 0
          // Low sun shining through the leaves towards the viewer.
          float through = pow(max(dot(-geometryViewDir, directionalLights[0].direction), 0.0), 3.0) * 1.3
            + max(dot(-normal, directionalLights[0].direction), 0.0) * 0.35;
          float lit = 1.0;
          #if defined(USE_SHADOWMAP) && NUM_DIR_LIGHT_SHADOWS > 0
            lit = getShadow(directionalShadowMap[0], directionalLightShadows[0].shadowMapSize, directionalLightShadows[0].shadowIntensity, directionalLightShadows[0].shadowBias, directionalLightShadows[0].shadowRadius, vDirectionalShadowCoord[0]);
          #endif
          vec3 leafLight = diffuseColor.rgb * vec3(1.25, 1.15, 0.45) * (uSnow > 0.5 ? 0.15 : 1.0);
          reflectedLight.directDiffuse += directionalLights[0].color * leafLight * RECIPROCAL_PI * min(through, 0.85) * lit * mix(0.45, 1.0, vDepthIn);
        #endif
        reflectedLight.indirectDiffuse *= vDepthIn;
        reflectedLight.indirectSpecular *= vDepthIn * 0.5;
        reflectedLight.directDiffuse *= mix(0.55, 1.0, vDepthIn);`
      );
  };
  return mat;
}

/** Birch bark is white only on the trunk and the main limbs; the thin branches are nearly black. */
function darkenBranches(mat: THREE.MeshStandardMaterial, thin: string): void {
  const c = new THREE.Color(thin);
  const prev = mat.onBeforeCompile;
  const prevKey = mat.customProgramCacheKey.bind(mat);
  mat.vertexColors = true;
  mat.onBeforeCompile = (shader, renderer) => {
    prev?.call(mat, shader, renderer);
    shader.vertexShader = shader.vertexShader.replace(
      '#include <color_vertex>',
      `vColor *= 0.0;
      vColor += 1.0;
      // Green holds how freely the wood sways: the thinner, the more.
      vColor.rgb = mix(vec3(1.0), vec3(${c.r.toFixed(4)}, ${c.g.toFixed(4)}, ${c.b.toFixed(4)}), smoothstep(0.34, 0.52, color.g));
      vColor.rgb *= mix(0.45, 1.0, smoothstep(0.1, 1.5, position.y));`
    );
  };
  mat.customProgramCacheKey = () => `${prevKey()}|branches`;
}

/** All the street and park trees, instanced, with a lighter model beyond DETAIL_RANGE. */
export class Vegetation {
  readonly group = new THREE.Group();
  readonly barkMaterials: THREE.MeshStandardMaterial[] = [];
  private readonly kinds: TreeKind[] = [];
  private readonly matrices: THREE.Matrix4[];
  private readonly kindOf: number[];
  private readonly wind = { value: 0 };
  private readonly lastFocus = new THREE.Vector3(1e9, 0, 0);

  constructor(
    gltf: GLTF,
    trees: PropInstanceMeta[],
    leafMap: THREE.Texture,
    leafNormal: THREE.Texture,
    birchBark: THREE.MeshStandardMaterial,
    brownBark: THREE.MeshStandardMaterial,
    snow: SnowUniforms
  ) {
    this.group.name = 'Vegetation';
    this.barkMaterials.push(birchBark, brownBark);
    darkenBranches(birchBark, '#5a463c');
    darkenBranches(brownBark, '#b0a49a');
    const leaf = makeLeafMaterial(leafMap, leafNormal, snow, this.wind);

    // Birches rule Oulu's streets; lindens fill the parks; spruces stand on the islands.
    this.kindOf = trees.map((t, i) => t.kind ?? (hash(i) < 0.62 ? 0 : 2) + (hash(i + 500) < 0.5 ? 0 : 1));
    const dummy = new THREE.Object3D();
    this.matrices = trees.map((t) => {
      dummy.position.set(t.pos[0], t.pos[1], t.pos[2]);
      dummy.rotation.set(0, t.yaw, 0);
      dummy.scale.setScalar(t.scale);
      dummy.updateMatrix();
      return dummy.matrix.clone();
    });

    KIND_NAMES.forEach((name, k) => {
      const count = this.kindOf.filter((v) => v === k).length;
      const lods = [0, 1].map((lod) => {
        const src = gltf.scene.getObjectByName(`${name}_LOD${lod}`)!;
        const parts: THREE.Mesh[] = [];
        src.traverse((o) => {
          if ((o as THREE.Mesh).isMesh) parts.push(o as THREE.Mesh);
        });
        const make = (matName: string, mat: THREE.Material) => {
          const geo = parts.find((p) => (p.material as THREE.Material).name === matName)!.geometry;
          const inst = new THREE.InstancedMesh(geo, mat, Math.max(1, count));
          inst.name = `${name}_LOD${lod}_${matName}`;
          inst.castShadow = true;
          inst.receiveShadow = true;
          inst.frustumCulled = false;
          inst.count = 0;
          this.group.add(inst);
          return inst;
        };
        return { bark: make('Mat_Bark', k < 2 ? birchBark : brownBark), leaves: make('Mat_LeafCard', leaf) };
      });
      this.kinds.push({ lods });
    });
  }

  update(timeSec: number, camera: THREE.Vector3): void {
    this.wind.value = timeSec;
    if (camera.distanceToSquared(this.lastFocus) < 16) return;
    this.lastFocus.copy(camera);
    const counts = this.kinds.map(() => [0, 0]);
    for (let i = 0; i < this.matrices.length; i++) {
      const m = this.matrices[i];
      const e = m.elements;
      const lod = Math.hypot(e[12] - camera.x, e[14] - camera.z) < DETAIL_RANGE ? 0 : 1;
      const k = this.kindOf[i];
      const slot = counts[k][lod]++;
      this.kinds[k].lods[lod].bark.setMatrixAt(slot, m);
      this.kinds[k].lods[lod].leaves.setMatrixAt(slot, m);
    }
    this.kinds.forEach((kind, k) =>
      kind.lods.forEach((l, lod) => {
        l.bark.count = l.leaves.count = counts[k][lod];
        l.bark.instanceMatrix.needsUpdate = l.leaves.instanceMatrix.needsUpdate = true;
        l.bark.visible = l.leaves.visible = counts[k][lod] > 0;
      })
    );
  }
}
