import type { HedgeWeather } from '@pascal-app/core'
import {
  cameraPosition,
  float,
  luminance,
  materialColor,
  mix,
  mx_noise_float,
  normalLocal,
  positionLocal,
  positionWorld,
  smoothstep,
  vec3,
  vec4,
  vertexColor,
} from 'three/tsl'
import type { MeshStandardNodeMaterial } from 'three/webgpu'

/** Settled snow, a little blue so it reads white once lit, as on the planting bed and the trees. */
const SNOW_TINT = vec3(0.74, 0.79, 0.87)

/**
 * Puts a hedge material out in the rain or under snow. Weather is drawn, not grown: the hedge's
 * meshes are the dry ones, so its shape never changes with the weather. Its colour is still the
 * vertex colour times the material's own (and the leaf picture, on a plant with cards).
 */
export function weatherHedgeMaterial(
  material: MeshStandardNodeMaterial,
  weather: HedgeWeather,
): MeshStandardNodeMaterial {
  if (weather === 'none') return material
  const roughness = material.roughness
  // The colour node below already holds the vertex colour: the material must not multiply it in again.
  material.vertexColors = false
  const bare = materialColor.mul(vec4(vertexColor().rgb, 1))
  // The shade deep inside the hedge is drawn dark; neither rain nor snow reaches it much.
  const open = smoothstep(0.01, 0.06, luminance(bare.rgb))
  if (weather === 'rain') {
    // Water deepens the colour and lies in streaks: gloss all over turns a whole face white.
    const deep = mix(vec3(luminance(bare.rgb)), bare.rgb, 1.2)
      .max(0)
      .mul(0.66)
    material.colorNode = vec4(deep, bare.a)
    const film = smoothstep(0.05, 0.4, mx_noise_float(positionLocal.mul(vec3(9, 3, 9))))
    material.roughnessNode = mix(float(roughness), float(0.22), film.mul(open))
    return material
  }
  // Snow on what faces the sky: the clipped top carries it, the sides only a dusting where a leaf
  // turns up. A leaf is lit mostly by the body's normal, which says where on the hedge it sits;
  // its own face, seen side, says a little of which way it looks.
  const face = positionWorld.dFdx().cross(positionWorld.dFdy()).normalize()
  const seen = face.mul(face.dot(cameraPosition.sub(positionWorld)).sign())
  const up = normalLocal.y.mul(0.8).add(seen.y.max(0).mul(0.2))
  const broad = mx_noise_float(positionLocal.mul(1.6))
  const fine = mx_noise_float(positionLocal.mul(7.5))
  // A side's leaves look about a third up, the clipped top nearly straight up: snow lies on the top
  // and only dusts the sides where the noise lifts them.
  const cover = smoothstep(0.45, 0.75, up.add(broad.mul(0.15)).add(fine.mul(0.12))).mul(open)
  material.colorNode = vec4(mix(bare.rgb, SNOW_TINT, cover), bare.a)
  material.roughnessNode = mix(float(roughness), float(0.8), cover)
  return material
}
