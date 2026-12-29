import { type Intersection, type Material, type Mesh, Object3D } from 'three'

// Only the viewer's dedicated finish materials participate. A shared paint can
// occur on both sides of the tie, so the source paint must never be marked.
const finishes = new WeakMap<Material, number>()

/** The callbacks bound here, each with the one it runs first. */
const bound = new WeakMap<Mesh['onBeforeRender'], Mesh['onBeforeRender']>()

export function markSurfaceFinish(material: Material, rank: number) {
  finishes.set(material, rank)
  material.polygonOffset = true
  material.polygonOffsetUnits = -2 * rank
}

type DepthRenderer = { reversedDepthBuffer?: boolean }

/** Sets the depth bias of a finish for the camera of a pass. It is part of the pipeline. */
export function applySurfaceDepth(material: Material, renderer: object, camera: object) {
  const rank = finishes.get(material)
  if (!rank) return
  // Reversed float depth needs more steps to overcome transform and interpolation
  // rounding. Keep fixed-depth and orthographic bias small to avoid bleed-through.
  const { reversedDepthBuffer } = renderer as DepthRenderer
  const steps = reversedDepthBuffer ? ('isPerspectiveCamera' in camera ? 48 : 8) : 2
  material.polygonOffsetUnits = -steps * rank
}

/** Apply just before each draw, including when the same page changes cameras. */
export function bindSurfaceDepth(mesh: Mesh, material: Material | Material[]) {
  if (![material].flat().some((entry) => finishes.has(entry))) return
  const prepare = mesh.onBeforeRender
  mesh.onBeforeRender = function (renderer, scene, camera, geometry, current, group) {
    prepare.call(this, renderer, scene, camera, geometry, current, group)
    // A shadow pass draws with a material of its own. It can run inside the draw that asked for
    // it, whose pipeline is only chosen once it returns.
    if (scene.overrideMaterial && current.allowOverride) return
    applySurfaceDepth(current, renderer, camera)
  }
  bound.set(mesh.onBeforeRender, prepare)
}

/** Whether `material` is a finish, whose depth bias follows the camera. */
export function isSurfaceFinish(material: Material): boolean {
  return finishes.has(material)
}

const { onBeforeRender: noCallback } = Object3D.prototype

/**
 * Whether `object` runs more before its draw than the depth bias bound here. Three's own callback
 * of a `BatchedMesh`, which has it culled and sorted for each camera, counts.
 */
export function runsForeignCallback(object: Object3D): boolean {
  let callback: Mesh['onBeforeRender'] | undefined = object.onBeforeRender
  while (callback !== noCallback) {
    callback = callback && bound.get(callback)
    if (!callback) return true
  }
  return false
}

function rankOf(hit: Intersection) {
  const material = (hit.object as Mesh).material
  return (
    finishes.get(Array.isArray(material) ? material[hit.face?.materialIndex ?? 0]! : material) ?? 0
  )
}

/** Prefer the visible finish within ten microns. Preserve exact distances for measurement. */
export function surfaceHitOrder(a: Intersection, b: Intersection) {
  const delta = a.distance - b.distance
  if (Math.abs(delta) > 1e-5) return delta
  return delta + (rankOf(b) - rankOf(a)) * 5e-6
}
