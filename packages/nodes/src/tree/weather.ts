import type { TreeWeather } from '@pascal-app/core'
import { DoubleSide, type MeshStandardMaterial, type Texture } from 'three'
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
import { MeshStandardNodeMaterial } from 'three/webgpu'

/** A tree's material: the plain look when dry, a node material under rain or snow. */
export type TreeMaterial = MeshStandardMaterial | MeshStandardNodeMaterial

/** Settled snow, a little blue so it reads white once lit, as on the planting bed. */
const SNOW_TINT = vec3(0.74, 0.79, 0.87)

/**
 * The same atlas and vertex colours as the dry tree, wet or under snow. Weather is drawn, not
 * grown: it never changes the geometry, so a tree keeps its shape and shares it in any weather.
 */
export function weatheredTreeMaterial(
  atlas: Texture,
  weather: Exclude<TreeWeather, 'none'>,
): MeshStandardNodeMaterial {
  const material = new MeshStandardNodeMaterial({
    map: atlas,
    alphaTest: 0.29,
    roughness: 0.88,
    metalness: 0,
    side: DoubleSide,
  })
  material.name = `tree-foliage-and-wood-${weather}`
  const bare = materialColor.mul(vec4(vertexColor().rgb, 1))
  // Cards deep in the crown are drawn dark; neither rain nor snow reaches them much.
  const light = luminance(bare.rgb)
  if (weather === 'rain') {
    const open = smoothstep(0.015, 0.08, light)
    // Water deepens the colour and lies in streaks: gloss all over turns a whole card white.
    const deep = mix(vec3(light), bare.rgb, 1.2).max(0).mul(0.66)
    material.colorNode = vec4(deep, bare.a)
    const film = smoothstep(0.05, 0.4, mx_noise_float(positionLocal.mul(vec3(9, 3, 9))))
    material.roughnessNode = mix(float(0.88), float(0.22), film.mul(open))
    return material
  }
  // Winter needles are dark all over, so only the very darkest cards count as deep.
  const open = smoothstep(0.003, 0.02, light)
  // Snow on what faces the sky, broken up so wood and needles show at its edge. A card's
  // own face says whether the seen side looks up: the crown normal it is lit by points out.
  const face = positionWorld.dFdx().cross(positionWorld.dFdy()).normalize()
  const seen = face.mul(face.dot(cameraPosition.sub(positionWorld)).sign())
  const up = seen.y.max(normalLocal.y.mul(0.6))
  const broad = mx_noise_float(positionLocal.mul(1.6))
  const fine = mx_noise_float(positionLocal.mul(7.5))
  const cover = smoothstep(0.22, 0.6, up.add(broad.mul(0.25)).add(fine.mul(0.2))).mul(open)
  material.colorNode = vec4(mix(bare.rgb, SNOW_TINT, cover), bare.a)
  material.roughnessNode = mix(float(0.88), float(0.8), cover)
  return material
}
