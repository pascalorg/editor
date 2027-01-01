import type { Camera, LightShadow, Object3D } from 'three'

type ShadowOwner = { castShadow?: boolean; shadow?: LightShadow }

/** A `shadow.shadowNode` that draws several maps for its light, such as `UltraCsmShadowNode`. */
export type ShadowCascades = {
  /** r187's cascade lights are plain objects: no `isLight`, and no place in the scene walk. */
  readonly lights: readonly (Object3D & ShadowOwner)[]
  /** Whether the next beauty render redraws a map. `sceneChanged` makes all of them stale. */
  needsRender(sceneChanged?: boolean): boolean
}

/** The light's own map is never drawn while it has cascades. */
export function cascadesOf(shadow: LightShadow | undefined) {
  const node = (shadow as { shadowNode?: Partial<ShadowCascades> } | undefined)?.shadowNode
  return node?.lights && node.needsRender ? (node as ShadowCascades) : undefined
}

export function isShadowCamera(lights: readonly ShadowOwner[], camera: Camera | undefined) {
  if (!camera) return false
  return lights.some(
    ({ shadow }) =>
      shadow?.camera === camera ||
      cascadesOf(shadow)?.lights.some((cascade) => cascade.shadow?.camera === camera),
  )
}
