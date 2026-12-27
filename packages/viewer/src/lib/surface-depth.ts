import type { Intersection, Material, Mesh } from 'three'

// Only the viewer's dedicated finish materials participate. A shared paint can
// occur on both sides of the tie, so the source paint must never be marked.
const finishes = new WeakMap<Material, number>()

export function markSurfaceFinish(material: Material, rank: number) {
  finishes.set(material, rank)
  material.polygonOffset = true
  material.polygonOffsetUnits = -2 * rank
}

/** Apply just before each draw, including when the same page changes cameras. */
export function bindSurfaceDepth(mesh: Mesh, material: Material) {
  if (!finishes.has(material)) return
  const prepare = mesh.onBeforeRender
  mesh.onBeforeRender = function (renderer, scene, camera, geometry, current, group) {
    prepare.call(this, renderer, scene, camera, geometry, current, group)
    const rank = finishes.get(current)
    if (!rank) return
    // Reversed float depth needs more steps to overcome transform and interpolation
    // rounding. Keep fixed-depth and orthographic bias small to avoid bleed-through.
    const reversed = 'reversedDepthBuffer' in renderer && renderer.reversedDepthBuffer
    const steps = reversed ? ('isPerspectiveCamera' in camera ? 48 : 8) : 2
    current.polygonOffsetUnits = -steps * rank
  }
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
