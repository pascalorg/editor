import { LAWN_TINT, type LawnNode } from '@pascal-app/core'
import { DoubleSide, type Material } from 'three'
import {
  attribute,
  cameraPosition,
  color,
  cos,
  Fn,
  float,
  instanceIndex,
  mix,
  modelWorldMatrix,
  positionGeometry,
  positionPrevious,
  sin,
  smoothstep,
  step,
  texture,
  time,
  transformNormalToView,
  uniform,
  varying,
  vec2,
  vec3,
  vec4,
} from 'three/tsl'
import { MeshStandardNodeMaterial, type Node } from 'three/webgpu'
import { tuftTexture } from './turf-textures'

// Metres from the eye. The CPU bounds each draw by the closest root in its box.
// The vertex stage evaluates the same curve at the individual tuft.
export const LAWN_RING = {
  full: 16,
  flat: 21,
  mid: 34,
  skirt: 42,
  end: 52,
  midDensity: 0.4,
  skirtDensity: 0.15,
} as const

type LawnBladeControls = {
  population: { value: number }
  nearBudget: { value: number }
  midBudget: { value: number }
  rings: { value: number }
}
const controls = new WeakMap<Material, LawnBladeControls>()

export function setLawnBladeDraw(material: Material, population: number) {
  const values = controls.get(material)
  if (values) values.population.value = population
}

export function setLawnBladeView(
  material: Material,
  rings: boolean,
  nearBudget: number,
  midBudget: number,
) {
  const values = controls.get(material)
  if (!values) return
  values.rings.value = rings ? 1 : 0
  values.nearBudget.value = nearBudget
  values.midBudget.value = midBudget
}

function bladeDetail(root: Node<'vec4'>, material: Material) {
  const population = uniform(1),
    nearBudget = uniform(1),
    midBudget = uniform(1),
    rings = uniform(0)
  controls.set(material, { population, nearBudget, midBudget, rings })
  const { full, flat, mid, skirt, end, midDensity, skirtDensity } = LAWN_RING
  const world = modelWorldMatrix.mul(vec4(root.xyz, 1)).xyz
  const distance = world.sub(cameraPosition).length().mul(rings)
  const flatten = smoothstep(full, flat, distance)
  const taper = smoothstep(full, mid, distance)
  const outer = smoothstep(mid, skirt, distance)
  const density = mix(mix(1, midDensity, taper), skirtDensity, outer)
  const budget = mix(nearBudget, midBudget, flatten)
  // Core stores each 8 m chunk in deterministic hash order. Fade a narrow band
  // *inside* the prefix, so an instance is already degenerate when it leaves.
  const rank = float(instanceIndex).div(population)
  const fraction = density.mul(budget)
  const fringe = smoothstep(0, rank.oneMinus().min(fraction.mul(0.12)), fraction.sub(rank))
  const height = fringe.mul(smoothstep(skirt, end, distance).oneMinus())
  return { flatten, height, widen: taper.mul(0.32).add(outer.mul(0.13)).add(1) }
}

export function lawnBladeMaterial(
  node: LawnNode,
  tuftWidthScale: number,
): MeshStandardNodeMaterial {
  const material = new MeshStandardNodeMaterial({ roughness: 0.9, metalness: 0, side: DoubleSide })
  material.name = 'lawn-curved-blades'
  const root = attribute('lawnRootHeight', 'vec4')
  const traits = attribute('lawnTraits', 'vec4')
  const { flatten, height, widen } = bladeDetail(root, material)
  const progress = positionGeometry.y
  const plane = positionGeometry.z
  const yaw = traits.x.add(plane.mul(1.83))
  const pick = traits.x.mul(2.37).add(plane.mul(0.47))
  const column = step(0.5, pick.fract())
  const row = step(pick.mul(1.71).fract(), float(node.roughness * node.roughness))
  const uv = varying(vec2(positionGeometry.x.add(0.5).add(column), progress.add(row)).mul(0.5))
  const leaf = texture(tuftTexture(material), uv)
  material.opacityNode = leaf.g
  material.maskShadowNode = leaf.g.greaterThan(0.32)
  material.alphaTest = 0.32
  const gust = sin(root.x.mul(0.19).add(root.z.mul(0.13)).add(time.mul(1.7)))
    .mul(0.65)
    .add(sin(root.x.mul(0.43).sub(root.z.mul(0.27)).add(time.mul(2.3))).mul(0.35))
  const wind = uniform(node.wind)
  const bendX = sin(yaw).mul(traits.y).mul(1.6).add(gust.mul(wind).mul(0.42))
  const bendZ = cos(yaw).mul(traits.y).mul(1.6).add(gust.mul(wind).mul(0.22))
  // By the mesh handoff the crossed card has vanished and the middle row lies
  // exactly on the straight card used by the two-triangle mesh.
  const detail = height.mul(plane.mul(flatten).oneMinus())
  const bend = progress
    .mul(mix(progress, 1, flatten))
    .mul(root.w)
    .mul(detail)
  const width = positionGeometry.x.mul(traits.w).mul(tuftWidthScale).mul(detail).mul(widen)
  const placed = root.xyz.add(
    vec3(
      cos(yaw).mul(width).add(bendX.mul(bend)),
      progress
        .mul(root.w)
        .mul(detail)
        .mul(float(1).sub(plane.mul(0.11))),
      sin(yaw).negate().mul(width).add(bendZ.mul(bend)),
    ),
  )
  // A pass with a velocity attachment (the viewer's temporal anti-aliasing) reprojects each pixel
  // from `positionPrevious`, which three does not derive from `positionNode`: a blade reported the
  // lawn's origin, not its own place, as where it stood a frame ago. Every blade pixel then read
  // its history from somewhere else on screen and the lawn flickered with the camera still.
  material.positionNode = Fn((builder) => {
    const position = placed.toVar()
    // three's own test for a velocity attachment; @types/three 0.187 does not declare it.
    const temporal = (
      builder as typeof builder & { needsPreviousData(): boolean }
    ).needsPreviousData()
    if (temporal) positionPrevious.assign(position)
    return position
  })()
  // Each plane contains leaves facing both ways. A mostly upward canopy normal
  // avoids lighting the whole silhouette as one vertical sheet. It is no relief on the mesh, whose
  // own normal is that of the unplaced card: the viewer must not fade one into the other.
  material.userData.completeNormal = true
  material.normalNode = transformNormalToView(
    vec3(sin(yaw).mul(0.26), 1, cos(yaw).mul(0.26)).normalize(),
  )
  const ripe = row.mul(smoothstep(0.36, 1, progress)).mul(smoothstep(0.88, 1.14, traits.z))
  material.colorNode = color(node.color)
    .rgb.mul(mix(vec3(...LAWN_TINT.blade), vec3(...LAWN_TINT.ripe), ripe))
    .mul(traits.z)
    .mul(leaf.r.mul(1.48).add(0.22))
  return material
}
